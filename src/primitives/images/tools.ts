import { Type } from '@sinclair/typebox';
import type { AgentToolResult } from '../../boundary/pi-agent/index.js';
import type { SubstrateAgentTool } from '../../boundary/pi-agent/index.js';
import type { TextContent } from '@earendil-works/pi-ai';
import type { ImageOperations } from './ops.js';
import { isFalContentPolicyError, isTransientFalError } from './fal.js';
import type {
  ImageReferenceSelector,
  ResolvedImageReference,
} from './reference-store.js';
import { getVisionToolRequestContext, resolveEditInputs } from './request-context.js';
import { textResultWithError } from '../../core/tools/results.js';
import { CANONICAL_TOOL_SURFACE_DESCRIPTIONS } from '../../core/agent/tool-surface/descriptions.js';
import {
  assertChargeSurfaceAvailable,
  chargeSurface,
  runWithChargedSurface,
} from '../../shared/telemetry/run-charge.js';
import { notePendingPaidDeliverable } from '../../shared/paid-deliverable-tracking.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import { tagToolWithReversibility } from '../../system/capabilities/safeguards.js';
import {
  FAL_CREATE_MODELS,
  FAL_EDIT_MODELS,
  IMAGE_ASPECT_RATIO_VALUES,
  IMAGE_PROVIDER_PREFERENCE_VALUES,
  isLocalImageProvider,
  type ImageAspectRatio,
  type ImageGenerationResult,
  type ImageProviderPreference,
  type MediaToolResultDetails,
  type ImageToolResultDetails,
  type ImageVisionReview,
  type ImageVisionReviewer,
} from './types.js';
import {
  resolveImageToolProvider,
  resolveSelfieEditModelChain,
} from './tool-routing.js';
import { GENERATED_IMAGE_ATTACHMENT_LIMIT } from './delivery-selection.js';

const IMAGE_ASPECT_RATIO_DESCRIPTION = [
  'Optional preset aspect ratio.',
  'Common values: 1:1 square, 3:4 portrait, 9:16 story, 4:3 landscape, 16:9 wide.',
  'Use only one of the supported presets.',
].join(' ');
const GENERATE_IMAGE_TOOL_NAME = 'generate_image';
const MEDIA_ACTION_VALUES = ['generate', 'edit', 'analyze'] as const;

const SELFIE_EDIT_MODEL_DESCRIPTION = [
  'Optional reference-edit model override for selfie_create.',
  'Usually omit this; the tool chooses a reference-preserving edit path and keeps the saved reference image anchored.',
].join(' ');

function shouldFallThroughSelfieEditChain(error: unknown): boolean {
  return isProviderContentPolicyError(error) || isTransientFalError(error);
}

type MediaAction = typeof MEDIA_ACTION_VALUES[number];

interface MediaToolParams {
  action: MediaAction;
  prompt?: string;
  input_urls?: string[];
  question?: string;
  provider?: ImageProviderPreference;
  model?: string;
  num_images?: number;
  width?: number;
  height?: number;
  aspect_ratio?: ImageAspectRatio;
  resolution?: string;
  image_size?: string;
  background?: string;
  output_format?: string;
  mask_image_url?: string;
  input_fidelity?: string;
  seed?: number;
  guidance_scale?: number;
  num_inference_steps?: number;
  acceleration?: string;
  enable_prompt_expansion?: boolean;
  enable_safety_checker?: boolean;
  negative_prompt?: string;
  use_turbo?: boolean;
  reference_image_id?: string;
  reference_image_tags?: string[];
  use_default_reference?: boolean;
  wardrobe_look_ref?: string;
}

export interface ImageReferenceResolver {
  resolveForTool(selector: ImageReferenceSelector): Promise<ResolvedImageReference | null>;
}

export interface WardrobeLookResolver {
  resolveWardrobeLook(ref: string, audience?: 'self' | 'primary_contact' | 'public'): {
    ref: string;
    name: string;
    promptFragment: string;
  };
}

function resolveGenerationId(result: ImageGenerationResult): string | undefined {
  const fromRequest = result.requestId?.trim();
  if (fromRequest) {
    return fromRequest;
  }
  const fromFileName = result.images.find((image) => image.fileName?.trim())?.fileName?.trim();
  return fromFileName || undefined;
}

function formatDeliverySelectionContract(imageCount: number): string {
  const singular = imageCount === 1;
  return [
    singular
      ? 'This image is a pending chat attachment.'
      : 'These images are pending chat attachments.',
    singular
      ? 'Send a reply (even one short line) this turn so a generated image reaches the Participant;'
      : 'Send a reply (even one short line) this turn so generated images reach the Participant;',
    singular
      ? 'if you end the turn with no reply, this generated image will NOT be delivered.'
      : 'if you end the turn with no reply, these generated images will NOT be delivered.',
    singular
      ? 'This image is attached automatically when you reply; do NOT write the raw fileName in your reply text.'
      : 'Only reference exact fileNames if selecting a specific subset; otherwise the latest successful result from each image tool is attached automatically.',
    singular
      ? 'If you generate multiple images this turn without naming one, the latest successful result from each image tool is delivered.'
      : 'If your reply references no generated fileName, the latest successful result from each image tool is delivered.',
    `At most ${GENERATED_IMAGE_ATTACHMENT_LIMIT} generated images are delivered per turn; additional selections remain in the gallery.`,
  ].join(' ');
}

function formatResult(result: ImageGenerationResult): string {
  const imageCount = result.images.length;
  const generationId = resolveGenerationId(result);
  return JSON.stringify({
    status: 'image_generated',
    provider: result.provider,
    mode: result.mode,
    ...(result.model ? { model: result.model } : {}),
    imageCount,
    fallbackUsed: result.fallbackUsed,
    ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
    ...(generationId ? { generationId } : {}),
    attachmentPending: true,
    delivery: formatDeliverySelectionContract(imageCount),
    images: result.images.map((image, index) => ({
      index: index + 1,
      ...(image.contentType ? { contentType: image.contentType } : {}),
      ...(image.fileName ? { fileName: image.fileName } : {}),
      hasLocalFile: Boolean(image.localPath?.trim()),
    })),
  }, null, 2);
}

function formatVisionReview(review: ImageVisionReview): string {
  const lines = ['Vision review:', review.summary];
  if (review.embodiment) {
    lines.push(`Identity read: ${review.embodiment.framing} (${review.embodiment.note})`);
  }
  return lines.join('\n');
}

function buildToolContent(
  result: ImageGenerationResult,
  review?: ImageVisionReview,
  reviewError?: string,
  notice?: string,
): TextContent[] {
  const content: TextContent[] = [];
  if (notice) {
    content.push({ type: 'text', text: notice });
  }
  content.push({ type: 'text', text: formatResult(result) });
  if (review) {
    content.push({ type: 'text', text: formatVisionReview(review) });
  } else if (reviewError) {
    content.push({
      type: 'text',
      text: `Vision review unavailable: ${reviewError}`,
    });
  }
  return content;
}

function providerPreferenceSchema() {
  return Type.Optional(Type.Union(
    IMAGE_PROVIDER_PREFERENCE_VALUES.map((value) => Type.Literal(value)),
    {
      description: 'Optional provider preference: auto picks the configured default, fal is hosted and paid, comfyui uses raw local HTTP, comfyui_mcp uses the governed MCP adapter, and openrouter uses the models.json image model with the OpenRouter credential (paid).',
    },
  ));
}

function aspectRatioSchema() {
  return Type.Optional(Type.Union(
    IMAGE_ASPECT_RATIO_VALUES.map((value) => Type.Literal(value)),
    {
      description: IMAGE_ASPECT_RATIO_DESCRIPTION,
    },
  ));
}

function normalizeUrlForTurnComparison(url: string): string | null {
  try {
    const parsed = new URL(url);
    return `${parsed.origin.toLowerCase()}${parsed.pathname}`;
  } catch {
    return null;
  }
}

function resolveMismatchedCurrentTurnUrlNotice(imageUrls: readonly string[]): string | null {
  const requestContext = getVisionToolRequestContext();
  if (!requestContext || requestContext.imageAttachmentUrls.length === 0) {
    return null;
  }

  const currentTurnRawAttachmentUrls = new Set(
    requestContext.imageAttachmentUrls
      .map((url) => url.trim())
      .filter((url) => url.length > 0),
  );
  const currentTurnAttachmentUrls = new Set(
    requestContext.imageAttachmentUrls
      .map(normalizeUrlForTurnComparison)
      .filter((url): url is string => url !== null),
  );

  for (const rawUrl of imageUrls) {
    const trimmedUrl = rawUrl.trim();
    if (!trimmedUrl) continue;
    if (requestContext.userMessageText.includes(trimmedUrl)) continue;
    if (currentTurnRawAttachmentUrls.has(trimmedUrl)) continue;

    const normalizedUrl = normalizeUrlForTurnComparison(trimmedUrl);
    if (normalizedUrl && currentTurnAttachmentUrls.has(normalizedUrl)) continue;

    return [
      'Current turn already includes live image attachment bytes.',
      `The URL passed to ${GENERATE_IMAGE_TOOL_NAME} action="analyze" does not match a current-turn attachment and may be stale or refer to a different image.`,
      'Do not use a mismatched prior-turn URL for this turn.',
      'Inspect the current attached image already in context, or ask the Participant to resend or paste the specific URL if they want a different image checked.',
    ].join(' ');
  }

  return null;
}

function resolveCurrentTurnVisionReviewFallback(
  imageUrls: readonly string[],
  question?: string,
): ImageVisionReview | null {
  const mismatchedCurrentTurnUrlNotice = resolveMismatchedCurrentTurnUrlNotice(imageUrls);
  if (!mismatchedCurrentTurnUrlNotice) {
    return null;
  }

  const currentTurnVisionReview = getVisionToolRequestContext()?.currentTurnVisionReview;
  if (!currentTurnVisionReview) {
    return null;
  }

  return {
    question: question?.trim() || currentTurnVisionReview.question,
    summary: currentTurnVisionReview.summary,
    model: 'current-turn-review',
    imageCount: currentTurnVisionReview.imageUrls.length,
  };
}

function buildImageCreatePromptDescription(selfImage: boolean): string {
  if (selfImage) {
    return 'Full generation prompt for a selfie or self-portrait. Combine the always-on appearance context with the desired pose, camera angle, lighting, background, and style.';
  }
  return 'Full generation prompt. For selfies or self-portraits of yourself, use the first-class selfie_create tool instead of this generic path.';
}

function referenceSelectionSchema() {
  return {
    reference_image_id: Type.Optional(Type.String({
      description: 'Saved reference photo id to include as an image-edit input.',
    })),
    reference_image_tags: Type.Optional(Type.Array(Type.String(), {
      minItems: 1,
      maxItems: 6,
      description: 'Saved reference tags to match when selecting a reference photo.',
    })),
  };
}

function normalizeReferenceTags(tags: readonly string[] | undefined): string[] {
  return (tags ?? [])
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);
}

async function resolveReferenceImage(
  resolver: ImageReferenceResolver | undefined,
  input: {
    reference_image_id?: string;
    reference_image_tags?: string[];
    use_reference_image?: boolean;
    use_default_reference?: boolean;
  },
  options: {
    defaultToSavedReference: boolean;
  },
): Promise<ResolvedImageReference | null> {
  if (!resolver) return null;
  if (input.use_reference_image === false) return null;
  const referenceImageId = input.reference_image_id?.trim();
  if (referenceImageId === 'none') return null;
  const referenceImageTags = normalizeReferenceTags(input.reference_image_tags);
  const useDefaultReference = input.use_default_reference === true
    || (options.defaultToSavedReference && !referenceImageId && referenceImageTags.length === 0);
  if (!referenceImageId && referenceImageTags.length === 0 && !useDefaultReference) {
    return null;
  }

  return await resolver.resolveForTool({
    ...(referenceImageId ? { referenceImageId } : {}),
    ...(referenceImageTags.length > 0 ? { referenceImageTags } : {}),
    useDefaultReference,
  });
}

function appendReferenceImageUrl(
  inputUrls: string[],
  reference: ResolvedImageReference | null,
): string[] {
  if (!reference) return inputUrls;
  if (inputUrls.length >= 4) {
    throw new Error('Reference photo plus input images exceeds the four-image edit limit');
  }
  return [...inputUrls, reference.dataUrl];
}

function applyWardrobeLook(
  prompt: string,
  ref: string | undefined,
  resolver: WardrobeLookResolver | undefined,
): string {
  const normalizedRef = ref?.trim();
  if (!normalizedRef) return prompt;
  if (!resolver) throw new Error('Named wardrobe looks are unavailable in this runtime');
  const look = resolver.resolveWardrobeLook(normalizedRef, 'self');
  return [prompt, `Named look ${look.ref} (${look.name}): ${look.promptFragment}`].join('\n\n');
}

async function reviewGeneratedImages(
  reviewer: ImageVisionReviewer | undefined,
  input: {
    imageUrls: string[];
    imageLocalPaths?: string[];
    prompt: string;
    mode: 'create' | 'edit';
  },
): Promise<{
  visionReview?: ImageVisionReview;
  visionReviewError?: string;
}> {
  if (!reviewer) {
    return {};
  }

  try {
    return {
      visionReview: await runVisionConsult('image_review', {
        mode: input.mode,
        imageCount: input.imageUrls.length,
        ...(input.prompt ? { prompt: input.prompt } : {}),
      }, async () => await reviewer.analyze({
          imageUrls: input.imageUrls,
          ...(input.imageLocalPaths ? { imageLocalPaths: input.imageLocalPaths } : {}),
          prompt: input.prompt,
          mode: input.mode,
          compareToReference: true,
        })),
    };
  } catch (error) {
    return {
      visionReviewError: toErrorMessage(error),
    };
  }
}

function buildMediaResultDetails(
  result: ImageGenerationResult,
  review?: ImageVisionReview,
  reviewError?: string,
): MediaToolResultDetails {
  return {
    mediaResult: result,
    ...(review ? { visionReview: review } : {}),
    ...(reviewError ? { visionReviewError: reviewError } : {}),
  };
}

function preflightPaidImageGeneration(input: {
  action: 'generate' | 'edit';
  provider?: ImageProviderPreference;
  model?: string;
  imageCount?: number;
  inputImageCount?: number;
}): void {
  if (isLocalImageProvider(input.provider)) {
    return;
  }
  assertChargeSurfaceAvailable('paidImageGeneration', {
    details: {
      action: input.action,
      provider: input.provider ?? 'auto',
      ...(input.model ? { model: input.model } : {}),
      imageCount: input.imageCount ?? 1,
      ...(input.inputImageCount !== undefined ? { inputImageCount: input.inputImageCount } : {}),
    },
  });
}

function chargeImageGeneration(
  result: ImageGenerationResult,
  action: 'generate' | 'edit',
  source: { toolName: string; toolCallId?: string },
): void {
  if (isLocalImageProvider(result.provider)) {
    chargeSurface('localImageGeneration', {
      recordZeroCost: true,
      details: {
        action,
        provider: result.provider,
        ...(result.model ? { model: result.model } : {}),
        imageCount: result.images.length,
      },
    });
    return;
  }
  chargeSurface('paidImageGeneration', {
    details: {
      action,
      provider: result.provider,
      ...(result.model ? { model: result.model } : {}),
      imageCount: result.images.length,
    },
  });
  // Fal is a paid external surface: a successful generation always incurred real
  // spend and produced a Participant-facing artifact. Register it as an undelivered
  // paid deliverable so the turn cannot silently end in no-reply and drop it.
  const generationId = resolveGenerationId(result);
  notePendingPaidDeliverable({
    surface: 'paidImageGeneration',
    toolName: source.toolName,
    ...(source.toolCallId ? { toolCallId: source.toolCallId } : {}),
    ...(generationId ? { identifier: generationId } : {}),
    artifactCount: result.images.length,
    artifactKind: 'image',
    provider: result.provider,
    mode: result.mode,
    ...(result.model ? { model: result.model } : {}),
    artifacts: result.images
      .filter((image) => image.url.trim().length > 0)
      .map((image) => ({
        url: image.url,
        ...(image.contentType ? { contentType: image.contentType } : {}),
        ...(image.fileName ? { fileName: image.fileName } : {}),
        ...(image.localPath ? { localPath: image.localPath } : {}),
      })),
  });
}

function runVisionConsult<T>(
  source: string,
  details: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  return runWithChargedSurface('externalModelConsult', {
    details: {
      source,
      ...details,
    },
  }, fn);
}

function normalizePrompt(prompt: string | undefined): string | null {
  const normalized = prompt?.trim() ?? '';
  return normalized.length > 0 ? normalized : null;
}

function normalizeInputUrls(inputUrls: readonly string[] | undefined): string[] {
  return (inputUrls ?? [])
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .slice(0, 4);
}

function isProviderContentPolicyError(error: unknown): boolean {
  if (isFalContentPolicyError(error)) {
    return true;
  }
  const message = toErrorMessage(error).toLowerCase();
  return message.includes('content_policy')
    || message.includes('content policy')
    || message.includes('content checker')
    || message.includes('flagged by a content checker')
    || message.includes('safety checker')
    || message.includes('moderation')
    || message.includes('nsfw');
}

function contentPolicyBlockedResult<TDetails extends { isError?: boolean }>(
  toolName: string,
  error: unknown,
  options?: {
    fallbackError?: unknown;
  },
): AgentToolResult<TDetails> {
  const fallbackBlocked = options?.fallbackError !== undefined;
  const message = [
    `${toolName} was blocked by the image provider content policy.`,
    fallbackBlocked
      ? 'A safer edit fallback was attempted and was also blocked.'
      : 'The provider rejected this image request.',
    'Do not retry the same prompt or minor wording variants in this turn; stop tool attempts, tell the Participant the provider blocked the image request, and ask for a safer non-explicit direction.',
    `Provider error: ${toErrorMessage(error)}`,
    ...(fallbackBlocked ? [`Fallback error: ${toErrorMessage(options.fallbackError)}`] : []),
  ].join(' ');
  return textResultWithError(message, true) as AgentToolResult<TDetails>;
}

function buildSelfImageContentPolicyFallbackPrompt(prompt: string): string {
  const sanitized = prompt
    .replace(/\b(sexy|sensual|seductive|flirty|sultry|erotic|provocative|boudoir)\b/gi, 'confident')
    .replace(/\boff[- ]shoulder\b/gi, 'cozy')
    .replace(/\brumpled sheets?\b/gi, 'soft decor')
    .replace(/\bbedroom\b/gi, 'studio interior')
    .replace(/\binviting\b/gi, 'warm')
    .replace(/\bknowing smile\b/gi, 'gentle smile')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 800);
  const basePrompt = sanitized || 'A tasteful companion self-portrait';
  return [
    basePrompt,
    'Tasteful fully clothed companion self-portrait.',
    'Natural everyday styling, calm confident expression, non-explicit pose, neutral indoor background.',
  ].join(' ');
}

function resolveInvalidFalModelError(
  action: 'generate' | 'edit',
  provider: MediaToolParams['provider'],
  model: string | undefined,
  validModels: readonly string[],
): AgentToolResult<MediaToolResultDetails> | null {
  if (isLocalImageProvider(provider)) return null;
  const normalizedModel = model?.trim();
  if (!normalizedModel) return null;
  if ((validModels as readonly string[]).includes(normalizedModel)) return null;
  return textResultWithError(
    `Invalid "model" value "${normalizedModel}" for ${GENERATE_IMAGE_TOOL_NAME} action="${action}". `
    + `Valid ${action === 'generate' ? 'generation' : 'edit'} models: ${validModels.join(', ')}. `
    + 'Omit "model" to use the default model chain, or select a ComfyUI provider for a local model.',
    true,
  );
}

async function executeMediaGenerate(
  ops: ImageOperations,
  reviewer: ImageVisionReviewer | undefined,
  params: MediaToolParams,
  toolCallId: string,
  wardrobeLookResolver?: WardrobeLookResolver,
): Promise<AgentToolResult<MediaToolResultDetails>> {
  const basePrompt = normalizePrompt(params.prompt);
  if (!basePrompt) {
    return textResultWithError(
      `Missing required field "prompt" for ${GENERATE_IMAGE_TOOL_NAME} action="generate". `
      + 'Minimal valid JSON: {"action":"generate","prompt":"full image description"}.',
      true,
    );
  }

  const prompt = applyWardrobeLook(basePrompt, params.wardrobe_look_ref, wardrobeLookResolver);

  const invalidModelError = resolveInvalidFalModelError(
    'generate',
    params.provider,
    params.model,
    FAL_CREATE_MODELS,
  );
  if (invalidModelError) return invalidModelError;

  try {
    const settingsDefaults = ops.resolveSettingsDefaults?.() ?? {};
    preflightPaidImageGeneration({
      action: 'generate',
      provider: resolveImageToolProvider(
        settingsDefaults,
        params.provider,
        params.model,
        settingsDefaults.createModel,
      ),
      model: params.model,
      imageCount: params.num_images,
    });
    const result = await ops.create({
      prompt,
      provider: params.provider,
      model: params.model as typeof FAL_CREATE_MODELS[number] | undefined,
      numImages: params.num_images,
      width: params.width,
      height: params.height,
      aspectRatio: params.aspect_ratio,
      resolution: params.resolution,
      imageSize: params.image_size,
      background: params.background,
      outputFormat: params.output_format,
      seed: params.seed,
      guidanceScale: params.guidance_scale,
      numInferenceSteps: params.num_inference_steps,
      acceleration: params.acceleration,
      enablePromptExpansion: params.enable_prompt_expansion,
      enableSafetyChecker: params.enable_safety_checker,
      negativePrompt: params.negative_prompt,
      useTurbo: params.use_turbo,
      sourceToolName: GENERATE_IMAGE_TOOL_NAME,
      settingsDefaults: {
        ...(settingsDefaults.provider !== undefined
          ? { provider: settingsDefaults.provider }
          : {}),
        ...(settingsDefaults.createModel !== undefined
          ? { model: settingsDefaults.createModel }
          : {}),
      },
    });
    chargeImageGeneration(result, 'generate', { toolName: GENERATE_IMAGE_TOOL_NAME, toolCallId });
    const review = await reviewGeneratedImages(reviewer, {
      imageUrls: result.images.map((image) => image.url),
      imageLocalPaths: result.images.map((image) => image.localPath?.trim() ?? ''),
      prompt,
      mode: 'create',
    });
    return {
      content: buildToolContent(result, review.visionReview, review.visionReviewError),
      details: buildMediaResultDetails(result, review.visionReview, review.visionReviewError),
    };
  } catch (error) {
    if (isProviderContentPolicyError(error)) {
      return contentPolicyBlockedResult<MediaToolResultDetails>(`${GENERATE_IMAGE_TOOL_NAME} generate`, error);
    }
    return textResultWithError(
      `${GENERATE_IMAGE_TOOL_NAME} generate failed: ${toErrorMessage(error)}. `
      + 'Check the error above: fix the named parameter if one is cited, or retry once without optional overrides '
      + '(model, provider, image_size, resolution).',
      true,
    );
  }
}

async function executeMediaEdit(
  ops: ImageOperations,
  reviewer: ImageVisionReviewer | undefined,
  params: MediaToolParams,
  toolCallId: string,
  referenceResolver?: ImageReferenceResolver,
  wardrobeLookResolver?: WardrobeLookResolver,
): Promise<AgentToolResult<MediaToolResultDetails>> {
  const basePrompt = normalizePrompt(params.prompt);
  if (!basePrompt) {
    return textResultWithError(
      `Missing required field "prompt" for ${GENERATE_IMAGE_TOOL_NAME} action="edit". `
      + 'With one attached photo use {"action":"edit","prompt":"edit instruction"}.',
      true,
    );
  }

  const prompt = applyWardrobeLook(basePrompt, params.wardrobe_look_ref, wardrobeLookResolver);

  const inputs = resolveEditInputs(params.input_urls);
  if (typeof inputs === 'string') return textResultWithError(inputs, true);

  try {
    const reference = await resolveReferenceImage(referenceResolver, params, {
      defaultToSavedReference: false,
    });
    const imageUrls = appendReferenceImageUrl(inputs.urls, reference);
    const settingsDefaults = ops.resolveSettingsDefaults?.() ?? {};
    preflightPaidImageGeneration({
      action: 'edit',
      provider: resolveImageToolProvider(
        settingsDefaults,
        params.provider,
        params.model,
        settingsDefaults.editModel,
      ),
      model: params.model,
      imageCount: params.num_images,
      inputImageCount: imageUrls.length,
    });
    const result = await ops.edit({
      prompt,
      imageUrls,
      provider: params.provider,
      model: params.model as typeof FAL_EDIT_MODELS[number] | undefined,
      numImages: params.num_images,
      width: params.width,
      height: params.height,
      aspectRatio: params.aspect_ratio,
      resolution: params.resolution,
      imageSize: params.image_size,
      background: params.background,
      outputFormat: params.output_format,
      maskImageUrl: params.mask_image_url,
      inputFidelity: params.input_fidelity,
      seed: params.seed,
      sourceToolName: GENERATE_IMAGE_TOOL_NAME,
      ...(reference ? { referenceImageIds: [reference.id] } : {}),
      settingsDefaults: {
        ...(settingsDefaults.provider !== undefined
          ? { provider: settingsDefaults.provider }
          : {}),
        ...(settingsDefaults.editModel !== undefined
          ? { model: settingsDefaults.editModel }
          : {}),
      },
    });
    chargeImageGeneration(result, 'edit', { toolName: GENERATE_IMAGE_TOOL_NAME, toolCallId });
    const review = await reviewGeneratedImages(reviewer, {
      imageUrls: result.images.map((image) => image.url),
      imageLocalPaths: result.images.map((image) => image.localPath?.trim() ?? ''),
      prompt,
      mode: 'edit',
    });
    return {
      content: buildToolContent(result, review.visionReview, review.visionReviewError),
      details: buildMediaResultDetails(result, review.visionReview, review.visionReviewError),
    };
  } catch (error) {
    // Provider errors can quote the private image or a signed delivery URL.
    if (inputs.attached) {
      return textResultWithError(isProviderContentPolicyError(error)
        ? 'The image provider blocked this photo edit. Do not retry the same request.'
        : 'The attached photo could not be edited. Check the source count and edit options before retrying.', true);
    }
    if (isProviderContentPolicyError(error)) {
      return contentPolicyBlockedResult<MediaToolResultDetails>(`${GENERATE_IMAGE_TOOL_NAME} edit`, error);
    }
    return textResultWithError(
      `${GENERATE_IMAGE_TOOL_NAME} edit failed: ${toErrorMessage(error)}. `
      + 'Check the error above: fix the named parameter if one is cited, verify every input_urls entry is a '
      + 'reachable image URL, or retry once without optional overrides (model, mask_image_url, image_size).',
      true,
    );
  }
}

async function executeMediaAnalyze(
  reviewer: ImageVisionReviewer | undefined,
  params: MediaToolParams,
): Promise<AgentToolResult<MediaToolResultDetails>> {
  if (!reviewer) {
    return textResultWithError('media action "analyze" is not available in this runtime', true);
  }

  const inputUrls = normalizeInputUrls(params.input_urls);
  if (inputUrls.length === 0) {
    return textResultWithError(
      `Missing required field "input_urls" for ${GENERATE_IMAGE_TOOL_NAME} action="analyze"; provide at least one image URL. `
      + 'Minimal valid JSON: {"action":"analyze","input_urls":["https://example.test/image.png"]}.',
      true,
    );
  }

  try {
    const currentTurnVisionReviewFallback = resolveCurrentTurnVisionReviewFallback(
      inputUrls,
      params.question,
    );
    if (currentTurnVisionReviewFallback) {
      return {
        content: [{
          type: 'text',
          text: formatVisionReview(currentTurnVisionReviewFallback),
        }] satisfies TextContent[],
        details: { visionReview: currentTurnVisionReviewFallback },
      };
    }

    const mismatchedCurrentTurnUrlNotice = resolveMismatchedCurrentTurnUrlNotice(inputUrls);
    if (mismatchedCurrentTurnUrlNotice) {
      return {
        content: [{ type: 'text', text: mismatchedCurrentTurnUrlNotice }] satisfies TextContent[],
        details: { visionReviewError: mismatchedCurrentTurnUrlNotice },
      };
    }

    const visionReview = await runVisionConsult('media_analyze', {
      imageCount: inputUrls.length,
      ...(params.question ? { question: params.question } : {}),
    }, async () => await reviewer.analyze({
        imageUrls: inputUrls,
        question: params.question,
      }));
    return {
      content: [{ type: 'text', text: formatVisionReview(visionReview) }] satisfies TextContent[],
      details: { visionReview },
    };
  } catch (error) {
    return textResultWithError(
      `${GENERATE_IMAGE_TOOL_NAME} analyze failed: ${toErrorMessage(error)}. `
      + 'Verify every input_urls entry is a reachable image URL from this conversation before retrying.',
      true,
    );
  }
}

export function createGenerateImageTool(
  ops: ImageOperations,
  reviewer?: ImageVisionReviewer,
  options?: {
    referenceResolver?: ImageReferenceResolver;
    wardrobeLookResolver?: WardrobeLookResolver;
  },
): SubstrateAgentTool {
  const tool: SubstrateAgentTool = {
    name: GENERATE_IMAGE_TOOL_NAME,
    label: GENERATE_IMAGE_TOOL_NAME,
    description: CANONICAL_TOOL_SURFACE_DESCRIPTIONS.generate_image,
    parameters: Type.Object({
      action: Type.Union(
        MEDIA_ACTION_VALUES.map((value) => Type.Literal(value)),
        {
          description: 'generate = create a new image from prompt; edit = change an attached photo or source URLs per prompt; analyze = describe the visible contents of input_urls.',
        },
      ),
      prompt: Type.Optional(Type.String({
        description: 'Required for action=generate or action=edit. Full generation prompt or edit instruction.',
      })),
      input_urls: Type.Optional(Type.Array(Type.String(), {
        minItems: 1,
        maxItems: 4,
        description: 'Required for action=analyze. For edits omit for one attached photo, select photos with attachment:1, attachment:2, etc., or provide explicit image URLs.',
      })),
      question: Type.Optional(Type.String({
        description: 'Optional analysis question. If omitted, the tool returns a concise visible-contents review.',
      })),
      provider: providerPreferenceSchema(),
      model: Type.Optional(Type.String({
        description: 'Optional model override. Fal models must come from the configured image model catalog; an invalid value returns an error listing the valid models. Omit to use the default model chain.',
      })),
      num_images: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
      width: Type.Optional(Type.Integer({ minimum: 64, maximum: 4096 })),
      height: Type.Optional(Type.Integer({ minimum: 64, maximum: 4096 })),
      aspect_ratio: aspectRatioSchema(),
      resolution: Type.Optional(Type.String()),
      image_size: Type.Optional(Type.String()),
      background: Type.Optional(Type.String()),
      output_format: Type.Optional(Type.String()),
      mask_image_url: Type.Optional(Type.String()),
      input_fidelity: Type.Optional(Type.String()),
      seed: Type.Optional(Type.Integer({ minimum: 0 })),
      guidance_scale: Type.Optional(Type.Number()),
      num_inference_steps: Type.Optional(Type.Integer({ minimum: 1 })),
      acceleration: Type.Optional(Type.String()),
      enable_prompt_expansion: Type.Optional(Type.Boolean()),
      enable_safety_checker: Type.Optional(Type.Boolean()),
      negative_prompt: Type.Optional(Type.String()),
      use_turbo: Type.Optional(Type.Boolean()),
      ...referenceSelectionSchema(),
      use_default_reference: Type.Optional(Type.Boolean({
        description: 'For edits, set true to add yourself to a photo. Your saved reference follows the selected images automatically.',
      })),
      wardrobe_look_ref: Type.Optional(Type.String({
        minLength: 1,
        description: 'Stable wardrobe:<id> reference. Its saved prompt fragment is appended before generation.',
      })),
    }),
    execute: async (
      toolCallId: string,
      params: MediaToolParams,
    ): Promise<AgentToolResult<MediaToolResultDetails>> => {
      switch (params.action) {
        case 'generate':
          return await executeMediaGenerate(ops, reviewer, params, toolCallId, options?.wardrobeLookResolver);
        case 'edit':
          return await executeMediaEdit(
            ops,
            reviewer,
            params,
            toolCallId,
            options?.referenceResolver,
            options?.wardrobeLookResolver,
          );
        case 'analyze':
          return await executeMediaAnalyze(reviewer, params);
        default:
          return textResultWithError(
            `Unsupported ${GENERATE_IMAGE_TOOL_NAME} action: ${String(params.action)}. `
            + 'Valid actions: "generate" (new image), "edit" (modify attached photos or URLs), "analyze" (describe input_urls).',
            true,
          );
      }
    },
  };

  return tagToolWithReversibility(tool, 'irreversible');
}

function createImageGenerationTool(
  ops: ImageOperations,
  reviewer?: ImageVisionReviewer,
  options?: {
    selfImage?: boolean;
    toolName?: string;
    referenceResolver?: ImageReferenceResolver;
    wardrobeLookResolver?: WardrobeLookResolver;
    defaultEditModel?: typeof FAL_EDIT_MODELS[number];
  },
): SubstrateAgentTool {
  const selfImage = options?.selfImage ?? false;
  const toolName = options?.toolName ?? 'selfie_create';
  const parameterShape = {
    prompt: Type.String({
      description: buildImageCreatePromptDescription(selfImage),
    }),
    provider: providerPreferenceSchema(),
    model: Type.Optional(Type.Union(FAL_CREATE_MODELS.map((value) => Type.Literal(value)))),
    num_images: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
    width: Type.Optional(Type.Integer({ minimum: 64, maximum: 4096 })),
    height: Type.Optional(Type.Integer({ minimum: 64, maximum: 4096 })),
    aspect_ratio: aspectRatioSchema(),
    resolution: Type.Optional(Type.String()),
    image_size: Type.Optional(Type.String()),
    background: Type.Optional(Type.String()),
    output_format: Type.Optional(Type.String()),
    seed: Type.Optional(Type.Integer({ minimum: 0 })),
    guidance_scale: Type.Optional(Type.Number()),
    num_inference_steps: Type.Optional(Type.Integer({ minimum: 1 })),
    acceleration: Type.Optional(Type.String()),
    enable_prompt_expansion: Type.Optional(Type.Boolean()),
    enable_safety_checker: Type.Optional(Type.Boolean()),
    negative_prompt: Type.Optional(Type.String()),
    use_turbo: Type.Optional(Type.Boolean()),
    wardrobe_look_ref: Type.Optional(Type.String({
      minLength: 1,
      description: 'Stable wardrobe:<id> reference. Its saved prompt fragment is appended before generation.',
    })),
    ...(selfImage
      ? {
          ...referenceSelectionSchema(),
          use_reference_image: Type.Optional(Type.Boolean({
            description: 'Set false to generate without a saved reference photo.',
          })),
          edit_model: Type.Optional(Type.Union(
            FAL_EDIT_MODELS.map((value) => Type.Literal(value)),
            { description: SELFIE_EDIT_MODEL_DESCRIPTION },
          )),
        }
      : {}),
  };
  return {
    name: toolName,
    label: toolName,
    description: selfImage
      ? CANONICAL_TOOL_SURFACE_DESCRIPTIONS.selfie_create
      : CANONICAL_TOOL_SURFACE_DESCRIPTIONS.generate_image,
    parameters: Type.Object(parameterShape),
    execute: async (
      toolCallId: string,
      params: {
        prompt: string;
        provider?: ImageProviderPreference;
        model?: typeof FAL_CREATE_MODELS[number];
        num_images?: number;
        width?: number;
        height?: number;
        aspect_ratio?: ImageAspectRatio;
        resolution?: string;
        image_size?: string;
        background?: string;
        output_format?: string;
        seed?: number;
        guidance_scale?: number;
        num_inference_steps?: number;
        acceleration?: string;
        enable_prompt_expansion?: boolean;
        enable_safety_checker?: boolean;
        negative_prompt?: string;
        use_turbo?: boolean;
        reference_image_id?: string;
        reference_image_tags?: string[];
        use_reference_image?: boolean;
        edit_model?: typeof FAL_EDIT_MODELS[number];
        wardrobe_look_ref?: string;
      },
    ): Promise<AgentToolResult<ImageToolResultDetails>> => {
      try {
        const prompt = applyWardrobeLook(
          params.prompt,
          params.wardrobe_look_ref,
          options?.wardrobeLookResolver,
        );
        const settingsDefaults = ops.resolveSettingsDefaults?.() ?? {};
        const reference = selfImage
          ? await resolveReferenceImage(options?.referenceResolver, params, {
              defaultToSavedReference: true,
            })
          : null;
        let mode: 'create' | 'edit' = reference ? 'edit' : 'create';
        let reviewPrompt = prompt;
        let notice: string | undefined;
        let result: ImageGenerationResult;
        if (reference) {
          const configuredSelfieEditModel = settingsDefaults.selfieEditModel
            ?? options?.defaultEditModel;
          const effectiveProvider = resolveImageToolProvider(
            settingsDefaults,
            params.provider,
            params.edit_model,
            configuredSelfieEditModel,
          );
          preflightPaidImageGeneration({
            action: 'edit',
            provider: effectiveProvider,
            model: params.edit_model,
            imageCount: params.num_images,
            inputImageCount: 1,
          });
          const runReferenceEdit = async (
            editModel: typeof FAL_EDIT_MODELS[number] | undefined,
            editPrompt: string,
          ): Promise<ImageGenerationResult> => await ops.edit({
            prompt: editPrompt,
            imageUrls: [reference.dataUrl],
            provider: params.provider,
            model: editModel,
            numImages: params.num_images,
            width: params.width,
            height: params.height,
            aspectRatio: params.aspect_ratio,
            resolution: params.resolution,
            imageSize: params.image_size,
            background: params.background,
            outputFormat: params.output_format,
            seed: params.seed,
            sourceToolName: toolName,
            referenceImageIds: [reference.id],
            settingsDefaults: {
              ...(settingsDefaults.provider !== undefined
                ? { provider: settingsDefaults.provider }
                : {}),
              ...(settingsDefaults.editModel !== undefined
                ? { model: settingsDefaults.editModel }
                : {}),
            },
          });

          // Local providers and OpenRouter run their one configured model; only
          // the hosted Fal path walks the selfie edit-model chain.
          if (isLocalImageProvider(effectiveProvider) || effectiveProvider === 'openrouter') {
            result = await runReferenceEdit(params.edit_model, prompt);
          } else {
            const editChain = resolveSelfieEditModelChain(
              params.edit_model,
              configuredSelfieEditModel,
            );
            const chainFailures: { model: string; error: unknown }[] = [];
            let chainResult: ImageGenerationResult | null = null;
            for (const editModel of editChain) {
              try {
                chainResult = await runReferenceEdit(editModel, prompt);
                break;
              } catch (error) {
                if (!shouldFallThroughSelfieEditChain(error)) {
                  throw error;
                }
                chainFailures.push({ model: editModel, error });
              }
            }

            if (!chainResult) {
              const lastFailure = chainFailures[chainFailures.length - 1]!;
              const allBlockedByContentPolicy = chainFailures.every(
                (failure) => isProviderContentPolicyError(failure.error),
              );
              if (!allBlockedByContentPolicy) {
                const failureSummary = chainFailures
                  .map((failure) => `${failure.model}: ${toErrorMessage(failure.error)}`)
                  .join('; ');
                return textResultWithError(
                  `${toolName} failed across all reference edit models (${failureSummary})`,
                  true,
                );
              }
              // Every tier blocked the original prompt; last resort is a sanitized
              // prompt on the last configured tier, still anchored to the reference.
              const fallbackPrompt = buildSelfImageContentPolicyFallbackPrompt(prompt);
              const finalModel = editChain[editChain.length - 1]!;
              try {
                chainResult = await runReferenceEdit(finalModel, fallbackPrompt);
                reviewPrompt = fallbackPrompt;
                result = {
                  ...chainResult,
                  fallbackUsed: true,
                  fallbackReason: chainResult.fallbackReason
                    ?? 'selfie_edit_chain_sanitized_prompt',
                };
                notice = [
                  'Every selfie edit model blocked the original prompt for content policy.',
                  `Retried the reference edit on ${finalModel} with a safer prompt instead.`,
                ].join(' ');
              } catch (fallbackError) {
                if (isProviderContentPolicyError(fallbackError)) {
                  return contentPolicyBlockedResult<ImageToolResultDetails>(toolName, lastFailure.error, {
                    fallbackError,
                  });
                }
                throw fallbackError;
              }
            } else if (chainFailures.length > 0) {
              result = {
                ...chainResult,
                fallbackUsed: true,
                fallbackReason: chainResult.fallbackReason ?? 'selfie_edit_chain_fallback',
              };
              notice = [
                ...chainFailures.map((failure) => (
                  `Selfie edit on ${failure.model} failed (${isProviderContentPolicyError(failure.error) ? 'content policy block' : 'timeout or provider error'}).`
                )),
                `Fell back to ${chainResult.model ?? 'the next edit tier'} with the reference image intact.`,
              ].join(' ');
            } else {
              result = chainResult;
            }
          }
        } else {
          preflightPaidImageGeneration({
            action: 'generate',
            provider: resolveImageToolProvider(
              settingsDefaults,
              params.provider,
              params.model,
              settingsDefaults.createModel,
            ),
            model: params.model,
            imageCount: params.num_images,
          });
          result = await ops.create({
              prompt,
              provider: params.provider,
              model: params.model,
              numImages: params.num_images,
              width: params.width,
              height: params.height,
              aspectRatio: params.aspect_ratio,
              resolution: params.resolution,
              imageSize: params.image_size,
              background: params.background,
              outputFormat: params.output_format,
              seed: params.seed,
              guidanceScale: params.guidance_scale,
              numInferenceSteps: params.num_inference_steps,
              acceleration: params.acceleration,
              enablePromptExpansion: params.enable_prompt_expansion,
              enableSafetyChecker: params.enable_safety_checker,
              negativePrompt: params.negative_prompt,
              useTurbo: params.use_turbo,
              sourceToolName: toolName,
              settingsDefaults: {
                ...(settingsDefaults.provider !== undefined
                  ? { provider: settingsDefaults.provider }
                  : {}),
                ...(settingsDefaults.createModel !== undefined
                  ? { model: settingsDefaults.createModel }
                  : {}),
              },
            });
        }
        chargeImageGeneration(result, mode === 'edit' ? 'edit' : 'generate', {
          toolName,
          toolCallId,
        });
        const review = await reviewGeneratedImages(reviewer, {
          imageUrls: result.images.map((image) => image.url),
          imageLocalPaths: result.images.map((image) => image.localPath?.trim() ?? ''),
          prompt: reviewPrompt,
          mode,
        });
        return {
          content: buildToolContent(result, review.visionReview, review.visionReviewError, notice),
          details: {
            imageResult: result,
            ...(review.visionReview ? { visionReview: review.visionReview } : {}),
            ...(review.visionReviewError ? { visionReviewError: review.visionReviewError } : {}),
          },
        };
      } catch (error) {
        if (isProviderContentPolicyError(error)) {
          return contentPolicyBlockedResult<ImageToolResultDetails>(toolName, error);
        }
        return textResultWithError(`${toolName} failed: ${toErrorMessage(error)}`, true);
      }
    },
  };
}

export function createSelfieTool(
  ops: ImageOperations,
  reviewer?: ImageVisionReviewer,
  options?: {
    referenceResolver?: ImageReferenceResolver;
    wardrobeLookResolver?: WardrobeLookResolver;
    defaultEditModel?: typeof FAL_EDIT_MODELS[number];
  },
): SubstrateAgentTool {
  return createImageGenerationTool(ops, reviewer, {
    selfImage: true,
    toolName: 'selfie_create',
    referenceResolver: options?.referenceResolver,
    wardrobeLookResolver: options?.wardrobeLookResolver,
    defaultEditModel: options?.defaultEditModel,
  });
}
