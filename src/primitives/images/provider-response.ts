import { WEB_FETCH_TIMEOUT_MS } from '../../system/security/policy-constants.js';
import { DEFAULT_REMOTE_IMAGE_MAX_BYTES } from './remote-fetch.js';

const MAX_BASE64_IMAGE_CHARS = Math.ceil(DEFAULT_REMOTE_IMAGE_MAX_BYTES / 3) * 4;

/** Queue/status/error metadata never needs inline image capacity. */
export const IMAGE_PROVIDER_METADATA_RESPONSE_MAX_BYTES = DEFAULT_REMOTE_IMAGE_MAX_BYTES / 8;
/** Four maximum-sized inline images plus bounded JSON metadata/framing. */
export const IMAGE_PROVIDER_INLINE_RESPONSE_MAX_BYTES = (
  MAX_BASE64_IMAGE_CHARS * 4 + DEFAULT_REMOTE_IMAGE_MAX_BYTES / 32
);
/** Provider output fan-out shares the product's four-image generation ceiling. */
export const IMAGE_PROVIDER_RESULT_MAX_ASSETS = 4;

export type ImageProviderResponseErrorCode =
  | 'IMAGE_PROVIDER_REQUEST_FAILED'
  | 'IMAGE_PROVIDER_RESPONSE_TIMEOUT'
  | 'IMAGE_PROVIDER_RESPONSE_TOO_LARGE'
  | 'IMAGE_PROVIDER_RESPONSE_INVALID';

export class ImageProviderResponseError extends Error {
  constructor(
    readonly code: ImageProviderResponseErrorCode,
    message: string,
    readonly details: Readonly<{
      maxBytes?: number;
      maxAssets?: number;
      timeoutMs?: number;
      status?: number;
    }> = {},
  ) {
    super(message);
    this.name = 'ImageProviderResponseError';
  }
}

export function assertImageProviderResultAssetCount(assetCount: number): void {
  if (assetCount <= IMAGE_PROVIDER_RESULT_MAX_ASSETS) return;
  throw new ImageProviderResponseError(
    'IMAGE_PROVIDER_RESPONSE_INVALID',
    'Image provider returned too many image assets',
    { maxAssets: IMAGE_PROVIDER_RESULT_MAX_ASSETS },
  );
}

export interface ImageProviderJsonResponse {
  ok: boolean;
  status: number;
  payload: unknown;
}

function detachCancellation(cancel: () => Promise<void>): void {
  try {
    void cancel().catch(() => undefined);
  } catch {
    // The owning AbortController already closed the transport.
  }
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
  controller: AbortController,
  aborted: Promise<never>,
): Promise<Buffer> {
  const declaredLength = Number.parseInt(response.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    controller.abort();
    if (response.body) detachCancellation(async () => await response.body!.cancel());
    throw new ImageProviderResponseError(
      'IMAGE_PROVIDER_RESPONSE_TOO_LARGE',
      'Image provider response exceeded its byte limit',
      { maxBytes, status: response.status },
    );
  }
  if (!response.body) return Buffer.alloc(0);

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let receivedBytes = 0;
  let cancellationStarted = false;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      const chunk = Buffer.from(value);
      receivedBytes += chunk.byteLength;
      if (receivedBytes > maxBytes) {
        controller.abort();
        cancellationStarted = true;
        detachCancellation(async () => await reader.cancel());
        throw new ImageProviderResponseError(
          'IMAGE_PROVIDER_RESPONSE_TOO_LARGE',
          'Image provider response exceeded its byte limit',
          { maxBytes, status: response.status },
        );
      }
      chunks.push(chunk);
    }
  } finally {
    if (controller.signal.aborted && !cancellationStarted) {
      detachCancellation(async () => await reader.cancel());
    }
    reader.releaseLock();
  }
  return Buffer.concat(chunks, receivedBytes);
}

function parsePayload(bytes: Buffer, ok: boolean, status: number): unknown {
  if (bytes.byteLength === 0) return null;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ImageProviderResponseError(
      'IMAGE_PROVIDER_RESPONSE_INVALID',
      'Image provider returned an invalid response',
      { status },
    );
  }
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    if (!ok) return text;
    throw new ImageProviderResponseError(
      'IMAGE_PROVIDER_RESPONSE_INVALID',
      'Image provider returned an invalid response',
      { status },
    );
  }
}

export async function fetchImageProviderJson(params: {
  fetchImpl: typeof fetch;
  input: RequestInfo | URL;
  init?: RequestInit;
  maxBytes: number;
  timeoutMs?: number;
}): Promise<ImageProviderJsonResponse> {
  if (!Number.isFinite(params.maxBytes) || params.maxBytes < 1) {
    throw new ImageProviderResponseError(
      'IMAGE_PROVIDER_RESPONSE_INVALID',
      'Image provider response limit is invalid',
    );
  }
  const timeoutMs = params.timeoutMs ?? WEB_FETCH_TIMEOUT_MS;
  const controller = new AbortController();
  const state = { timedOut: false };
  const aborted = Promise.withResolvers<never>();
  const onAbort = (): void => aborted.reject(controller.signal.reason);
  controller.signal.addEventListener('abort', onAbort, { once: true });
  const timeout = setTimeout(() => {
    state.timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const response = await Promise.race([
      params.fetchImpl(params.input, {
        ...params.init,
        signal: controller.signal,
      }),
      aborted.promise,
    ]);
    const bytes = await readBoundedBody(response, params.maxBytes, controller, aborted.promise);
    return {
      ok: response.ok,
      status: response.status,
      payload: parsePayload(bytes, response.ok, response.status),
    };
  } catch (error) {
    if (state.timedOut) {
      throw new ImageProviderResponseError(
        'IMAGE_PROVIDER_RESPONSE_TIMEOUT',
        'Image provider response timed out',
        { timeoutMs },
      );
    }
    if (error instanceof ImageProviderResponseError) throw error;
    throw new ImageProviderResponseError(
      'IMAGE_PROVIDER_REQUEST_FAILED',
      'Image provider request failed',
    );
  } finally {
    clearTimeout(timeout);
    controller.signal.removeEventListener('abort', onAbort);
  }
}
