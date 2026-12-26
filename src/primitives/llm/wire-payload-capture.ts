import { isRecord } from '../../shared/utils/types.js';
import type { LLMCapturedProviderWirePayload } from '../../shared/contracts/runtime.js';

/**
 * Capture the true provider wire body as-sent (bead hgw3-80f6).
 *
 * pi-ai exposes the outbound provider request body through `StreamOptions.onPayload`
 * (`node_modules/@earendil-works/pi-ai/dist/types.d.ts`). The body is the JSON that
 * actually goes over the network — it already carries the tool schemas (each once),
 * `cache_control` breakpoints, and provider-specific transforms that the pre-call
 * `providerWireMessages` reconstructions omit. This module turns that raw payload
 * into the persisted `LLMCapturedProviderWirePayload` summary.
 */

/** Stands where the data of a picture was, as in the agent's own copies of a prompt. */
const LEFT_OUT = '[omitted]';

/**
 * The providers take a picture as a data URL or as `data` beside its media type.
 * Nobody reads those megabytes in the record of a request, and every copy of
 * them holds up the gateway.
 */
function withoutPictureData(holder: unknown, key: string, value: string): string {
  if (key === 'data') {
    return isRecord(holder) && ('media_type' in holder || 'mimeType' in holder) ? LEFT_OUT : value;
  }
  if (key !== 'url' && key !== 'image_url' && key !== 'imageUrl') return value;
  const head = /^data:[^,]{0,100};base64,/.exec(value)?.[0];
  return head === undefined ? value : head + LEFT_OUT;
}

/**
 * Count the tool definitions in a provider request body. Anthropic-messages and
 * OpenAI-compatible bodies both carry a top-level `tools` array with one entry
 * per active tool, so the count is the length of that array (each tool serialized
 * exactly once — the invariant the bead's `input_schema count == active-tool
 * count` acceptance check asserts). Bodies without a tools array report 0.
 */
export function countWireToolDefinitions(body: unknown): number {
  if (!isRecord(body)) return 0;
  const tools = body.tools;
  return Array.isArray(tools) ? tools.length : 0;
}

/**
 * Build the captured-wire summary from an outbound provider payload. The returned
 * object carries the `body` without its picture data (used by the live Loom view
 * and content-addressed into the sidecar at persist time) plus the small
 * always-inline summary fields.
 *
 * The body is cloned the way it is serialized over the wire: a JSON round trip
 * drops `undefined` and functions just as the HTTP body does. Input that is not
 * serializable throws, so callers fail loudly rather than persist a lie.
 */
export function captureProviderWirePayload(
  payload: unknown,
  model: { id: unknown; api?: unknown },
): LLMCapturedProviderWirePayload {
  // Base64 is one byte per character in JSON too, so the length sent is known without writing it out.
  let bytesLeftOut = 0;
  const serialized = JSON.stringify(payload, function leaveOutPictures(this: unknown, key, value: unknown) {
    if (typeof value !== 'string') return value;
    const kept = withoutPictureData(this, key, value);
    bytesLeftOut += value.length - kept.length;
    return kept;
  }) as string | undefined;
  if (serialized === undefined) throw new TypeError('provider wire payload cannot be represented as JSON');
  const body = JSON.parse(serialized) as unknown;
  return {
    api: typeof model.api === 'string' && model.api.length > 0 ? model.api : 'unknown',
    model: String(model.id),
    capturedAtMs: Date.now(),
    byteLength: Buffer.byteLength(serialized, 'utf8') + bytesLeftOut,
    toolCount: countWireToolDefinitions(body),
    body,
  };
}
