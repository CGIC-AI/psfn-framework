import { COMPANION_UPLOAD_BYTES, matchesUploadType } from '../../shared/contracts/companion-attachments.js';
import { companionVideoModel, type CompanionVideo } from '../../shared/contracts/companion-video.js';
import type { CanonicalModelRegistry, LLMContext, LLMModelHint } from '../../shared/contracts/runtime.js';
import { isRecord } from '../../shared/utils/types.js';
import type { LLMRequestOptions } from './client-request-capability.js';
import type { RoutingCandidate } from './routing.js';
import { markErrorAsNonRetryable } from './retry.js';

/** A video is only for this explicitly selected completion. Never let it enter a fallback chain. */
export function verifyVideoTarget(
  registry: CanonicalModelRegistry | undefined, context: LLMContext, purpose: string,
  hint: LLMModelHint | undefined, candidate: RoutingCandidate,
): void {
  const card = companionVideoModel(registry);
  const video = context.videoInput;
  if (!card || !video || purpose !== 'vision' || !hint?.pin || hint.slotKey !== card.id
    || candidate.slotKey !== card.id || candidate.provider !== card.identity.provider
    || candidate.model !== card.identity.model || candidate.apiKind !== card.apiKind
    || context.tools?.length || context.messages.length !== 1 || context.messages[0]?.role !== 'user'
    || typeof context.messages[0].content !== 'string') {
    throw markErrorAsNonRetryable(new Error('Video requires a pinned video-enabled vision card and one user question'));
  }
  const bytes = Buffer.from(video.data, 'base64');
  if (bytes.length > COMPANION_UPLOAD_BYTES || !['video/mp4', 'video/quicktime', 'video/webm'].includes(video.mimeType)
    || !matchesUploadType(bytes, video.mimeType) || bytes.toString('base64') !== video.data) {
    throw markErrorAsNonRetryable(new Error('Invalid inline video'));
  }
}

/** Add the block only to the final OpenRouter request, after the SDK has converted the text. */
export function attachVideoInput(options: LLMRequestOptions, video: CompanionVideo): void {
  const prior = options.onPayload;
  const type = video.mimeType === 'video/quicktime' ? 'video/mov' : video.mimeType;
  options.onPayload = async (payload, model) => {
    const body = await prior?.(payload, model) ?? payload;
    if (model.api !== 'openai-completions' || !isRecord(body) || !Array.isArray(body.messages) || body.tools) {
      throw markErrorAsNonRetryable(new Error('Unexpected video request format'));
    }
    const last: unknown = body.messages.at(-1);
    if (!isRecord(last) || last.role !== 'user' || !(typeof last.content === 'string' || Array.isArray(last.content))) {
      throw markErrorAsNonRetryable(new Error('Video request has no user question'));
    }
    const text = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content;
    const block = { type: 'video_url', video_url: { url: 'data:' + type + ';base64,' + video.data } };
    return { ...body, messages: [...body.messages.slice(0, -1), { ...last, content: [...text, block] }] };
  };
}
