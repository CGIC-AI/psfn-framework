import {
  FAL_CREATE_MODELS,
  FAL_EDIT_MODELS,
  type FalCreateModel,
  type FalEditModel,
  type ImageCreateParams,
  type ImageEditParams,
  type ImageGenerationResult,
  type ImageMode,
  type ImageResultAsset,
  type ImageRuntimeConfig,
} from './types.js';
import { sleep } from '../../shared/utils/timing.js';
import { isRecord } from '../../shared/utils/types.js';
import {
  assertImageProviderResultAssetCount,
  fetchImageProviderJson,
  IMAGE_PROVIDER_INLINE_RESPONSE_MAX_BYTES,
  IMAGE_PROVIDER_METADATA_RESPONSE_MAX_BYTES,
  ImageProviderResponseError,
} from './provider-response.js';
import { validateImageResultAssets } from './asset-validation.js';

const FAL_QUEUE_BASE_URL = 'https://queue.fal.run';
const DEFAULT_FAL_POLL_INTERVAL_MS = 1_500;
// gpt-image edit jobs routinely take well over two minutes on the FAL queue.
const DEFAULT_FAL_TIMEOUT_MS = 300_000;

interface QueueStatusResponse {
  status?: 'IN_QUEUE' | 'IN_PROGRESS' | 'COMPLETED';
  request_id?: string;
  response_url?: string;
  status_url?: string;
  cancel_url?: string;
}

interface ImageSizeCapableParams {
  width?: number;
  height?: number;
  aspectRatio?: string;
  imageSize?: string;
}

const IMAGE_SIZE_FROM_ASPECT_RATIO: Readonly<Record<string, string>> = {
  '1:1': 'square_hd',
  '4:3': 'landscape_4_3',
  '3:4': 'portrait_4_3',
  '16:9': 'landscape_16_9',
  '9:16': 'portrait_16_9',
};

function isNanoBananaModel(model: string): boolean {
  return model.startsWith('fal-ai/nano-banana-');
}

function isGptImageModel(model: string): boolean {
  return model.startsWith('fal-ai/gpt-image-1.5');
}

function isGrokImagineModel(model: string): boolean {
  return model === 'xai/grok-imagine-image';
}

function isGrokImagineEditModel(model: string): boolean {
  return model === 'xai/grok-imagine-image/edit'
    || model === 'xai/grok-imagine-image/quality/edit';
}

// Grok Imagine edit accepts only lowercase "1k" / "2k" resolutions.
function resolveGrokImagineEditResolution(resolution: string | undefined): string {
  const normalized = resolution?.trim().toLowerCase();
  return normalized === '1k' || normalized === '2k' ? normalized : '2k';
}

// Grok Imagine edit rejects aspect ratios outside its own enum with a schema 422,
// which must not be mistaken for a content-policy block.
const GROK_IMAGINE_EDIT_ASPECT_RATIOS = new Set([
  'auto', '2:1', '20:9', '19.5:9', '16:9', '4:3', '3:2', '1:1',
  '2:3', '3:4', '9:16', '9:19.5', '9:20', '1:2',
]);

function resolveGrokImagineEditAspectRatio(aspectRatio: string | undefined): string | undefined {
  return aspectRatio && GROK_IMAGINE_EDIT_ASPECT_RATIOS.has(aspectRatio) ? aspectRatio : undefined;
}

function isFlux2DevModel(model: string): boolean {
  return model === 'fal-ai/flux-2';
}

function isFlux2ProModel(model: string): boolean {
  return model === 'fal-ai/flux-2-pro';
}

function isFlux2FlexModel(model: string): boolean {
  return model === 'fal-ai/flux-2-flex';
}

function isFluxKreaModel(model: string): boolean {
  return model === 'fal-ai/flux/krea';
}

function isFlux2KleinModel(model: string): boolean {
  return model === 'fal-ai/flux-2/klein/4b' || model === 'fal-ai/flux-2/klein/9b';
}

function isZImageBaseModel(model: string): boolean {
  return model === 'fal-ai/z-image/base';
}

function isZImageTurboModel(model: string): boolean {
  return model === 'fal-ai/z-image/turbo';
}

function isQwenImageModel(model: string): boolean {
  return model === 'fal-ai/qwen-image';
}

function isQwenImage2Model(model: string): boolean {
  return model === 'fal-ai/qwen-image-2/text-to-image';
}

function resolveImageSizeInput(params: ImageSizeCapableParams): string | Record<string, number> | undefined {
  if (
    typeof params.width === 'number'
    && Number.isFinite(params.width)
    && typeof params.height === 'number'
    && Number.isFinite(params.height)
  ) {
    return {
      width: params.width,
      height: params.height,
    };
  }

  const explicitImageSize = params.imageSize?.trim();
  if (explicitImageSize) {
    return explicitImageSize;
  }

  const mappedImageSize = params.aspectRatio ? IMAGE_SIZE_FROM_ASPECT_RATIO[params.aspectRatio] : undefined;
  return mappedImageSize;
}

function resolveEnableSafetyChecker(value: boolean | undefined): boolean {
  return value ?? false;
}

function assignImageSizeInput(
  input: Record<string, unknown>,
  params: ImageSizeCapableParams,
): void {
  const imageSize = resolveImageSizeInput(params);
  if (imageSize !== undefined) {
    input.image_size = imageSize;
  }
}

function toAbsoluteFalUrl(pathOrUrl: string): string {
  if (
    pathOrUrl !== pathOrUrl.trim()
    || pathOrUrl.includes('\\')
    || pathOrUrl.startsWith('//')
  ) {
    throw new ImageProviderResponseError(
      'IMAGE_PROVIDER_RESPONSE_INVALID',
      'Image provider returned an invalid response',
    );
  }
  try {
    const url = new URL(pathOrUrl, FAL_QUEUE_BASE_URL);
    const absoluteReference = /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(pathOrUrl);
    if (
      url.protocol !== 'https:'
      || url.origin !== FAL_QUEUE_BASE_URL
      || url.username !== ''
      || url.password !== ''
      || url.hash !== ''
      || (absoluteReference && !pathOrUrl.startsWith(`${FAL_QUEUE_BASE_URL}/`))
    ) {
      throw new Error('rejected');
    }
    return url.toString();
  } catch {
    throw new ImageProviderResponseError(
      'IMAGE_PROVIDER_RESPONSE_INVALID',
      'Image provider returned an invalid response',
    );
  }
}

function isFalContentPolicyPayload(payload: unknown): boolean {
  if (payload === null || payload === undefined) return false;
  let text: string;
  if (typeof payload === 'string') {
    text = payload;
  } else {
    try {
      text = JSON.stringify(payload);
    } catch {
      return false;
    }
  }
  const normalized = text.toLowerCase();
  return normalized.includes('content policy')
    || normalized.includes('content_policy')
    || normalized.includes('content checker')
    || normalized.includes('flagged by a content checker')
    || normalized.includes('safety')
    || normalized.includes('moderation')
    || normalized.includes('nsfw');
}

function normalizeFalImages(payload: unknown): ImageResultAsset[] {
  const images = isRecord(payload) && Array.isArray(payload.images) ? payload.images : [];
  assertImageProviderResultAssetCount(images.length);
  return validateImageResultAssets(images
    .filter((image): image is { url: string; content_type?: string; file_name?: string } => (
      typeof image.url === 'string' && image.url.length > 0
    ))
    .map((image) => ({
      url: image.url,
      ...(image.content_type ? { contentType: image.content_type } : {}),
      ...(image.file_name ? { fileName: image.file_name } : {}),
    })));
}

function normalizeCreateModel(model: string | undefined): FalCreateModel {
  return (FAL_CREATE_MODELS as readonly string[]).includes(model ?? '')
    ? model as FalCreateModel
    : FAL_CREATE_MODELS[0]!;
}

function normalizeEditModel(model: string | undefined): FalEditModel {
  return (FAL_EDIT_MODELS as readonly string[]).includes(model ?? '')
    ? model as FalEditModel
    : FAL_EDIT_MODELS[0]!;
}

export class FalApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly contentPolicy: boolean,
  ) {
    super(message);
    this.name = 'FalApiError';
  }
}

export function isTransientFalError(error: unknown): boolean {
  if (error instanceof ImageProviderResponseError) {
    return error.code === 'IMAGE_PROVIDER_REQUEST_FAILED'
      || error.code === 'IMAGE_PROVIDER_RESPONSE_TIMEOUT';
  }
  if (error instanceof FalApiError) {
    return error.status === 408 || error.status === 409 || error.status === 425 || error.status === 429 || error.status >= 500;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /\b(fetch failed|network|timeout|timed out|econnreset|econnrefused|etimedout|socket hang up)\b/i.test(message);
}

export function isFalContentPolicyError(error: unknown): error is FalApiError {
  return error instanceof FalApiError
    && error.status === 422
    && error.contentPolicy;
}

export class FalImageClient {
  /** Resolved overall wait cap for queue results (owner-file backed, zet.7). */
  readonly timeoutMs: number;
  /** Resolved poll cadence for queue status (owner-file backed, zet.7). */
  readonly pollIntervalMs: number;

  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
    polling?: Pick<ImageRuntimeConfig, 'imageFalTimeoutMs' | 'imageFalPollIntervalMs'>,
  ) {
    this.timeoutMs = polling?.imageFalTimeoutMs ?? DEFAULT_FAL_TIMEOUT_MS;
    this.pollIntervalMs = polling?.imageFalPollIntervalMs ?? DEFAULT_FAL_POLL_INTERVAL_MS;
  }

  async create(params: ImageCreateParams): Promise<ImageGenerationResult> {
    const model = normalizeCreateModel(params.model);
    const input: Record<string, unknown> = {
      prompt: params.prompt,
      sync_mode: false,
      ...(params.numImages !== undefined ? { num_images: params.numImages } : {}),
      ...(params.seed !== undefined ? { seed: params.seed } : {}),
      ...(params.outputFormat ? { output_format: params.outputFormat } : {}),
    };

    if (isNanoBananaModel(model)) {
      Object.assign(input, {
        enable_safety_checker: resolveEnableSafetyChecker(params.enableSafetyChecker),
        ...(params.aspectRatio ? { aspect_ratio: params.aspectRatio } : {}),
        resolution: params.resolution ?? '2K',
        safety_tolerance: '6',
      });
    } else if (isGptImageModel(model)) {
      Object.assign(input, {
        ...(params.imageSize ? { image_size: params.imageSize } : {}),
        enable_safety_checker: resolveEnableSafetyChecker(params.enableSafetyChecker),
        ...(params.background ? { background: params.background } : {}),
      });
    } else if (isGrokImagineModel(model)) {
      Object.assign(input, {
        ...(params.aspectRatio ? { aspect_ratio: params.aspectRatio } : {}),
      });
    } else if (isFlux2DevModel(model)) {
      assignImageSizeInput(input, params);
      Object.assign(input, {
        enable_safety_checker: resolveEnableSafetyChecker(params.enableSafetyChecker),
        ...(params.guidanceScale !== undefined ? { guidance_scale: params.guidanceScale } : {}),
        ...(params.numInferenceSteps !== undefined ? { num_inference_steps: params.numInferenceSteps } : {}),
        ...(params.acceleration ? { acceleration: params.acceleration } : {}),
        ...(params.enablePromptExpansion !== undefined ? { enable_prompt_expansion: params.enablePromptExpansion } : {}),
      });
    } else if (isFlux2ProModel(model)) {
      assignImageSizeInput(input, params);
      Object.assign(input, {
        enable_safety_checker: resolveEnableSafetyChecker(params.enableSafetyChecker),
      });
    } else if (isFlux2FlexModel(model)) {
      assignImageSizeInput(input, params);
      Object.assign(input, {
        enable_safety_checker: resolveEnableSafetyChecker(params.enableSafetyChecker),
        ...(params.guidanceScale !== undefined ? { guidance_scale: params.guidanceScale } : {}),
        ...(params.numInferenceSteps !== undefined ? { num_inference_steps: params.numInferenceSteps } : {}),
      });
    } else if (isFluxKreaModel(model)) {
      assignImageSizeInput(input, params);
      Object.assign(input, {
        enable_safety_checker: resolveEnableSafetyChecker(params.enableSafetyChecker),
        ...(params.guidanceScale !== undefined ? { guidance_scale: params.guidanceScale } : {}),
        ...(params.numInferenceSteps !== undefined ? { num_inference_steps: params.numInferenceSteps } : {}),
        ...(params.acceleration ? { acceleration: params.acceleration } : {}),
      });
    } else if (isFlux2KleinModel(model)) {
      assignImageSizeInput(input, params);
      Object.assign(input, {
        enable_safety_checker: resolveEnableSafetyChecker(params.enableSafetyChecker),
        ...(params.numInferenceSteps !== undefined ? { num_inference_steps: params.numInferenceSteps } : {}),
      });
    } else if (isZImageBaseModel(model)) {
      assignImageSizeInput(input, params);
      Object.assign(input, {
        enable_safety_checker: resolveEnableSafetyChecker(params.enableSafetyChecker),
        ...(params.guidanceScale !== undefined ? { guidance_scale: params.guidanceScale } : {}),
        ...(params.numInferenceSteps !== undefined ? { num_inference_steps: params.numInferenceSteps } : {}),
        ...(params.acceleration ? { acceleration: params.acceleration } : {}),
        ...(params.negativePrompt ? { negative_prompt: params.negativePrompt } : {}),
      });
    } else if (isZImageTurboModel(model)) {
      assignImageSizeInput(input, params);
      Object.assign(input, {
        enable_safety_checker: resolveEnableSafetyChecker(params.enableSafetyChecker),
        ...(params.numInferenceSteps !== undefined ? { num_inference_steps: params.numInferenceSteps } : {}),
        ...(params.acceleration ? { acceleration: params.acceleration } : {}),
        ...(params.enablePromptExpansion !== undefined ? { enable_prompt_expansion: params.enablePromptExpansion } : {}),
      });
    } else if (isQwenImageModel(model)) {
      assignImageSizeInput(input, params);
      Object.assign(input, {
        enable_safety_checker: resolveEnableSafetyChecker(params.enableSafetyChecker),
        ...(params.guidanceScale !== undefined ? { guidance_scale: params.guidanceScale } : {}),
        ...(params.numInferenceSteps !== undefined ? { num_inference_steps: params.numInferenceSteps } : {}),
        ...(params.acceleration ? { acceleration: params.acceleration } : {}),
        ...(params.negativePrompt ? { negative_prompt: params.negativePrompt } : {}),
        ...(params.useTurbo !== undefined ? { use_turbo: params.useTurbo } : {}),
      });
    } else if (isQwenImage2Model(model)) {
      assignImageSizeInput(input, params);
      Object.assign(input, {
        enable_safety_checker: resolveEnableSafetyChecker(params.enableSafetyChecker),
        ...(params.negativePrompt ? { negative_prompt: params.negativePrompt } : {}),
        ...(params.enablePromptExpansion !== undefined ? { enable_prompt_expansion: params.enablePromptExpansion } : {}),
      });
    } else {
      Object.assign(input, {
        enable_safety_checker: resolveEnableSafetyChecker(params.enableSafetyChecker),
        ...(params.imageSize ? { image_size: params.imageSize } : {}),
      });
    }

    return await this.submit(model, 'create', input);
  }

  async edit(params: ImageEditParams): Promise<ImageGenerationResult> {
    const model = normalizeEditModel(params.model);
    const input: Record<string, unknown> = {
      prompt: params.prompt,
      image_urls: [...params.imageUrls],
      sync_mode: false,
      ...(params.numImages !== undefined ? { num_images: params.numImages } : {}),
      ...(params.outputFormat ? { output_format: params.outputFormat } : {}),
    };

    if (isNanoBananaModel(model)) {
      Object.assign(input, {
        ...(params.aspectRatio ? { aspect_ratio: params.aspectRatio } : {}),
        resolution: params.resolution ?? '2K',
        safety_tolerance: '6',
        limit_generations: true,
        ...(params.seed !== undefined ? { seed: params.seed } : {}),
      });
    } else if (isGrokImagineEditModel(model)) {
      const grokAspectRatio = resolveGrokImagineEditAspectRatio(params.aspectRatio);
      Object.assign(input, {
        ...(grokAspectRatio ? { aspect_ratio: grokAspectRatio } : {}),
        resolution: resolveGrokImagineEditResolution(params.resolution),
      });
    } else {
      Object.assign(input, {
        ...(params.imageSize ? { image_size: params.imageSize } : {}),
        ...(params.background ? { background: params.background } : {}),
        ...(params.maskImageUrl ? { mask_image_url: params.maskImageUrl } : {}),
        ...(params.inputFidelity ? { input_fidelity: params.inputFidelity } : {}),
      });
    }

    return await this.submit(model, 'edit', input);
  }

  private async submit(
    model: string,
    mode: ImageMode,
    input: Record<string, unknown>,
  ): Promise<ImageGenerationResult> {
    const response = await fetchImageProviderJson({
      fetchImpl: this.fetchImpl,
      input: `${FAL_QUEUE_BASE_URL}/${model}`,
      approvedOrigin: FAL_QUEUE_BASE_URL,
      init: {
        method: 'POST',
        headers: {
          Authorization: `Key ${this.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(input),
      },
      maxBytes: IMAGE_PROVIDER_METADATA_RESPONSE_MAX_BYTES,
    });

    if (!response.ok) {
      throw new FalApiError(
        `FAL ${mode} request failed with HTTP ${response.status}`,
        response.status,
        isFalContentPolicyPayload(response.payload),
      );
    }

    const queueStatus = response.payload as QueueStatusResponse;
    const requestId = queueStatus.request_id?.trim();
    if (!requestId) {
      throw new Error(`FAL ${mode} request did not return a request_id`);
    }

    const responseUrl = await this.waitForResultUrl(model, requestId, queueStatus);
    const resultResponse = await fetchImageProviderJson({
      fetchImpl: this.fetchImpl,
      input: responseUrl,
      approvedOrigin: FAL_QUEUE_BASE_URL,
      init: {
        headers: {
          Authorization: `Key ${this.apiKey}`,
          Accept: 'application/json',
        },
      },
      maxBytes: IMAGE_PROVIDER_INLINE_RESPONSE_MAX_BYTES,
    });

    if (!resultResponse.ok) {
      throw new FalApiError(
        `FAL ${mode} result fetch failed with HTTP ${resultResponse.status}`,
        resultResponse.status,
        isFalContentPolicyPayload(resultResponse.payload),
      );
    }

    const payload = resultResponse.payload;
    const images = normalizeFalImages(payload);
    if (images.length === 0) {
      throw new Error(`FAL ${mode} response did not include any images`);
    }

    return {
      provider: 'fal',
      mode,
      model,
      fallbackUsed: false,
      requestId,
      images,
    };
  }

  private async waitForResultUrl(
    model: string,
    requestId: string,
    queueStatus: QueueStatusResponse,
  ): Promise<string> {
    if (queueStatus.status === 'COMPLETED' && queueStatus.response_url) {
      return toAbsoluteFalUrl(queueStatus.response_url);
    }

    const statusUrl = queueStatus.status_url
      ? toAbsoluteFalUrl(queueStatus.status_url)
      : `${FAL_QUEUE_BASE_URL}/${model}/requests/${requestId}/status`;
    const startedAt = Date.now();

    while (Date.now() - startedAt < this.timeoutMs) {
      await sleep(this.pollIntervalMs);
      const response = await fetchImageProviderJson({
        fetchImpl: this.fetchImpl,
        input: statusUrl,
        approvedOrigin: FAL_QUEUE_BASE_URL,
        init: {
          headers: {
            Authorization: `Key ${this.apiKey}`,
            Accept: 'application/json',
          },
        },
        maxBytes: IMAGE_PROVIDER_METADATA_RESPONSE_MAX_BYTES,
      });
      if (!response.ok) {
        throw new FalApiError(
          `FAL status poll failed with HTTP ${response.status}`,
          response.status,
          isFalContentPolicyPayload(response.payload),
        );
      }

      const status = response.payload as QueueStatusResponse;
      if (status.status === 'COMPLETED' && status.response_url) {
        return toAbsoluteFalUrl(status.response_url);
      }
    }

    throw new Error(`FAL request timed out after ${this.timeoutMs}ms`);
  }
}
