import { basename } from 'node:path';
import { fetchRemoteImageBinary } from './remote-fetch.js';
import { sleep } from '../../shared/utils/timing.js';
import { normalizeJsonRecordForSerialization } from '../../shared/utils/json-serialization.js';
import { isRecord } from '../../shared/utils/types.js';
import {
  assertImageProviderResultAssetCount,
  fetchImageProviderJson,
  IMAGE_PROVIDER_METADATA_RESPONSE_MAX_BYTES,
} from './provider-response.js';
import { validateImageResultAssets } from './asset-validation.js';
import {
  cloneImageWorkflowSettings,
  type ComfyWorkflowTemplate,
  type ImageCreateParams,
  type ImageEditParams,
  type ImageGenerationResult,
  type ImageMode,
  type ImageResultAsset,
  type ImageRuntimeConfig,
  type ImageWorkflowSettings,
} from './types.js';

const DEFAULT_COMFY_POLL_INTERVAL_MS = 1_500;
const DEFAULT_COMFY_TIMEOUT_MS = 180_000;
const PLACEHOLDER_PATTERN = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

interface UploadedComfyImage {
  name: string;
  filename?: string;
  subfolder?: string;
  type?: string;
}

interface ComfyHistoryResponse {
  outputs?: Record<string, { images?: UploadedComfyImage[] }>;
  status?: {
    status_str?: string;
    completed?: boolean;
    messages?: unknown[];
  };
}

function inferExtension(contentType: string | null | undefined): string {
  const normalized = (contentType ?? '').toLowerCase();
  if (normalized.includes('png')) return '.png';
  if (normalized.includes('jpeg') || normalized.includes('jpg')) return '.jpg';
  if (normalized.includes('webp')) return '.webp';
  if (normalized.includes('gif')) return '.gif';
  return '.bin';
}

function sanitizeUploadName(value: string, fallbackBase: string): string {
  const trimmed = value.trim();
  if (!trimmed) return fallbackBase;
  return trimmed.replace(/[^A-Za-z0-9._-]+/g, '-');
}

function buildViewUrl(baseUrl: string, image: UploadedComfyImage): string {
  const fileName = image.filename ?? image.name;
  if (!fileName) {
    throw new Error('ComfyUI output image is missing a file name');
  }
  const url = new URL('/view', baseUrl);
  url.searchParams.set('filename', fileName);
  url.searchParams.set('subfolder', image.subfolder ?? '');
  url.searchParams.set('type', image.type ?? 'output');
  return url.toString();
}

function collectOutputImages(
  baseUrl: string,
  history: ComfyHistoryResponse,
): ImageResultAsset[] {
  const outputs = Object.values(history.outputs ?? {});
  let imageCount = 0;
  for (const output of outputs) {
    if (!Array.isArray(output.images)) continue;
    imageCount += output.images.length;
    assertImageProviderResultAssetCount(imageCount);
  }

  const assets: ImageResultAsset[] = [];
  for (const output of outputs) {
    for (const image of output.images ?? []) {
      const fileName = image.filename ?? image.name;
      if (!fileName) continue;
      assets.push({
        url: buildViewUrl(baseUrl, image),
        fileName,
      });
    }
  }
  return validateImageResultAssets(assets);
}

function normalizeComfyBaseUrl(baseUrl: string): URL {
  try {
    if (baseUrl !== baseUrl.trim() || baseUrl.includes('\\') || baseUrl.includes('%')) {
      throw new Error('invalid');
    }
    const parsedBaseUrl = new URL(baseUrl);
    if (
      (parsedBaseUrl.protocol !== 'https:' && parsedBaseUrl.protocol !== 'http:')
      || parsedBaseUrl.username !== ''
      || parsedBaseUrl.password !== ''
      || parsedBaseUrl.hash !== ''
      || parsedBaseUrl.search !== ''
    ) {
      throw new Error('invalid');
    }
    return parsedBaseUrl;
  } catch {
    throw new Error('ComfyUI base URL is invalid');
  }
}

function exactPlaceholderMatch(value: string): string | null {
  const match = value.match(/^\{\{\s*([A-Za-z0-9_]+)\s*\}\}$/);
  return match?.[1] ?? null;
}

function renderTemplateValue(
  value: unknown,
  context: Record<string, unknown>,
): unknown {
  if (typeof value === 'string') {
    const exactKey = exactPlaceholderMatch(value);
    if (exactKey) {
      if (!(exactKey in context)) {
        throw new Error(`Missing image workflow placeholder "${exactKey}"`);
      }
      return context[exactKey];
    }

    return value.replace(PLACEHOLDER_PATTERN, (_match, key: string) => {
      if (!(key in context)) {
        throw new Error(`Missing image workflow placeholder "${key}"`);
      }
      const replacement = context[key];
      if (
        replacement !== null
        && replacement !== undefined
        && typeof replacement === 'object'
      ) {
        throw new Error(`Placeholder "${key}" cannot be interpolated into a string field`);
      }
      return String(replacement ?? '');
    });
  }

  if (Array.isArray(value)) {
    return value.map((entry) => renderTemplateValue(entry, context));
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, renderTemplateValue(entry, context)]),
    );
  }

  return value;
}

function cloneWorkflowForProviderRequest(template: ComfyWorkflowTemplate): Record<string, unknown> {
  return normalizeJsonRecordForSerialization(template.workflow, 'ComfyUI workflow');
}

export class ComfyUiImageClient {
  /** Resolved overall wait cap for workflow completion (owner-file backed, zet.7). */
  readonly timeoutMs: number;
  /** Resolved poll cadence for workflow history (owner-file backed, zet.7). */
  readonly pollIntervalMs: number;
  private readonly baseUrl: string;
  private readonly providerOrigin: string;

  constructor(
    baseUrl: string,
    private readonly workflows: ImageWorkflowSettings,
    private readonly config: ImageRuntimeConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    const parsedBaseUrl = normalizeComfyBaseUrl(baseUrl);
    this.baseUrl = parsedBaseUrl.toString();
    this.providerOrigin = parsedBaseUrl.origin;
    this.timeoutMs = config.imageComfyTimeoutMs ?? DEFAULT_COMFY_TIMEOUT_MS;
    this.pollIntervalMs = config.imageComfyPollIntervalMs ?? DEFAULT_COMFY_POLL_INTERVAL_MS;
  }

  async create(params: ImageCreateParams): Promise<ImageGenerationResult> {
    return await this.execute('create', params, []);
  }

  async edit(params: ImageEditParams): Promise<ImageGenerationResult> {
    return await this.execute('edit', params, params.imageUrls, params.maskImageUrl);
  }

  private resolveTemplate(mode: ImageMode): ComfyWorkflowTemplate {
    const workflows = cloneImageWorkflowSettings(this.workflows);
    const template = workflows.comfyUi?.[mode];
    if (!template?.workflow) {
      throw new Error(
        `No ComfyUI ${mode} workflow configured. Add imageWorkflows.comfyUi.${mode}.workflow from Garden.`,
      );
    }
    return template;
  }

  private async execute(
    mode: ImageMode,
    params: ImageCreateParams | ImageEditParams,
    imageUrls: string[],
    maskImageUrl?: string,
  ): Promise<ImageGenerationResult> {
    const template = this.resolveTemplate(mode);
    const uploadedImages = await Promise.all(
      imageUrls.map((url, index) => this.uploadImage(url, `input-image-${index + 1}`)),
    );
    const uploadedMask = maskImageUrl
      ? await this.uploadImage(maskImageUrl, 'mask-image')
      : undefined;

    const context: Record<string, unknown> = {
      prompt: params.prompt,
      seed: params.seed ?? Date.now(),
      num_images: params.numImages ?? 1,
      batch_size: params.numImages ?? 1,
      width: params.width ?? 2048,
      height: params.height ?? 2048,
      aspect_ratio: params.aspectRatio ?? '',
      resolution: params.resolution ?? '2K',
      image_size: params.imageSize ?? '',
      background: params.background ?? '',
      output_format: params.outputFormat ?? '',
      mask_image: uploadedMask?.name ?? '',
      mask_image_name: uploadedMask?.name ?? '',
    };

    uploadedImages.forEach((image, index) => {
      const ordinal = index + 1;
      context[`input_image_${ordinal}`] = image.name;
      context[`image_${ordinal}`] = image.name;
    });

    const renderedPrompt = renderTemplateValue(
      cloneWorkflowForProviderRequest(template),
      context,
    ) as Record<string, unknown>;

    const submitResponse = await fetchImageProviderJson({
      fetchImpl: this.fetchImpl,
      input: new URL('/prompt', this.baseUrl),
      approvedOrigin: this.providerOrigin,
      init: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ prompt: renderedPrompt }),
      },
      maxBytes: IMAGE_PROVIDER_METADATA_RESPONSE_MAX_BYTES,
    });
    if (!submitResponse.ok) {
      throw new Error(`ComfyUI ${mode} submit failed with HTTP ${submitResponse.status}`);
    }

    const submitPayload = submitResponse.payload;
    const promptId = isRecord(submitPayload) && typeof submitPayload.prompt_id === 'string'
      ? submitPayload.prompt_id.trim()
      : '';
    if (!promptId) {
      throw new Error(`ComfyUI ${mode} submit did not return a prompt_id`);
    }

    const history = await this.waitForHistory(promptId, mode);
    const images = collectOutputImages(this.baseUrl, history);
    if (images.length === 0) {
      throw new Error(`ComfyUI ${mode} workflow completed without output images`);
    }

    return {
      provider: 'comfyui',
      mode,
      model: `configured:${mode}`,
      fallbackUsed: false,
      requestId: promptId,
      images,
    };
  }

  private async waitForHistory(
    promptId: string,
    mode: ImageMode,
  ): Promise<ComfyHistoryResponse> {
    const startedAt = Date.now();
    const url = new URL(`/history/${promptId}`, this.baseUrl);
    while (Date.now() - startedAt < this.timeoutMs) {
      await sleep(this.pollIntervalMs);
      const response = await fetchImageProviderJson({
        fetchImpl: this.fetchImpl,
        input: url,
        approvedOrigin: this.providerOrigin,
        init: { headers: { Accept: 'application/json' } },
        maxBytes: IMAGE_PROVIDER_METADATA_RESPONSE_MAX_BYTES,
      });
      if (!response.ok) continue;

      const payload = response.payload;
      if (!isRecord(payload)) continue;
      if (!Object.hasOwn(payload, promptId)) continue;
      const history = payload[promptId];
      if (!isRecord(history)) continue;

      const typedHistory = history as ComfyHistoryResponse;
      const status = typedHistory.status?.status_str;
      if (status === 'success') {
        return typedHistory;
      }
      if (status === 'error') {
        throw new Error(`ComfyUI ${mode} workflow failed`);
      }
    }

    throw new Error(`ComfyUI ${mode} workflow timed out after ${this.timeoutMs}ms`);
  }

  private async uploadImage(
    url: string,
    fallbackBaseName: string,
  ): Promise<UploadedComfyImage> {
    const asset = await this.downloadImage(url, fallbackBaseName);
    const formData = new FormData();
    const uploadBytes = new Uint8Array(asset.bytes);
    formData.append(
      'image',
      new Blob([uploadBytes], { type: asset.contentType }),
      asset.fileName,
    );
    formData.append('type', 'input');
    formData.append('overwrite', 'true');

    const response = await fetchImageProviderJson({
      fetchImpl: this.fetchImpl,
      input: new URL('/upload/image', this.baseUrl),
      approvedOrigin: this.providerOrigin,
      init: {
        method: 'POST',
        body: formData,
      },
      maxBytes: IMAGE_PROVIDER_METADATA_RESPONSE_MAX_BYTES,
    });
    if (!response.ok) {
      throw new Error(`ComfyUI image upload failed with HTTP ${response.status}`);
    }

    const payload = response.payload;
    if (!isRecord(payload) || typeof payload.name !== 'string' || !payload.name.trim()) {
      throw new Error('ComfyUI image upload did not return a file name');
    }
    return {
      name: payload.name,
      ...(typeof payload.filename === 'string' ? { filename: payload.filename } : {}),
      ...(typeof payload.subfolder === 'string' ? { subfolder: payload.subfolder } : {}),
      ...(typeof payload.type === 'string' ? { type: payload.type } : {}),
    };
  }

  private async downloadImage(
    url: string,
    fallbackBaseName: string,
  ): Promise<{ bytes: Uint8Array; contentType: string; fileName: string }> {
    const remoteImage = await fetchRemoteImageBinary(url, this.config, this.fetchImpl);
    const pathname = new URL(remoteImage.finalUrl).pathname;
    const fromUrl = basename(pathname);
    const fileName = sanitizeUploadName(
      fromUrl || `${fallbackBaseName}${inferExtension(remoteImage.contentType)}`,
      `${fallbackBaseName}${inferExtension(remoteImage.contentType)}`,
    );

    return {
      bytes: remoteImage.bytes,
      contentType: remoteImage.contentType,
      fileName,
    };
  }
}
