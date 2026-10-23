// ── SSRF-guarded remote fetch for channel media/attachments ──
//
// Extracted from the Discord-only helper (Sprint-10 6ny2) so every channel
// adapter (Discord, Telegram, ...) downloads remote attachment bytes through
// the same gateway URL policy / SSRF guard instead of bare `fetch(url)`:
//
// - `evaluateUrlPolicy` in the strict default lane (HTTPS only, private hosts
//   blocked) unless the caller explicitly relaxes it (tests only),
// - `checkResolvedIP` on every answer at every hop so mixed/private/metadata
//   DNS snapshots are refused, and an address-pinned transport prevents rebinding,
// - manual redirect handling with per-hop re-validation,
// - a hard timeout via AbortController,
// - a byte cap enforced WHILE streaming the body (never trusts content-length).

import { type LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { errors, fetch as undiciFetch, type Response } from 'undici';
import { createPinnedAddressAgent } from '../../boundary/gateway/pinned-address-agent.js';
import {
  checkResolvedIP,
  evaluateUrlPolicy,
  type UrlPolicyConfig,
} from '../../boundary/gateway/url-policy.js';

export const REMOTE_FETCH_TIMEOUT_MS = 30_000;
const REMOTE_FETCH_ENCODING_OVERHEAD_BYTES = 64 * 1024;
const MAX_REDIRECT_HOPS = 3;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

export interface RemoteFetchOptions {
  /** Hard response-body cap in bytes, enforced during streaming. */
  maxBytes: number;
  timeoutMs?: number;
  /** URL policy override. Production callers omit this (strict default lane). */
  urlPolicy?: UrlPolicyConfig;
  /** DNS resolver override for tests; a single answer remains supported. */
  dnsResolver?: (hostname: string) => Promise<LookupAddress | LookupAddress[]>;
  /** Request seam for callers that already inject fetch; production uses undici. */
  fetchImpl?: typeof globalThis.fetch;
  /** Optional owner cancellation; the fetch retains cleanup ownership until settlement. */
  signal?: AbortSignal;
}

export interface RemoteFetchResult {
  ok: boolean;
  status: number;
  /** Response body; empty when `ok` is false (error bodies are discarded). */
  bytes: Buffer;
  contentType: string | null;
  finalUrl: string;
}

export type RemoteFetchErrorCode =
  | 'REMOTE_FETCH_INVALID_LIMIT'
  | 'REMOTE_FETCH_BLOCKED'
  | 'REMOTE_FETCH_TIMEOUT'
  | 'REMOTE_FETCH_REDIRECT_INVALID'
  | 'REMOTE_FETCH_REDIRECT_LIMIT'
  | 'REMOTE_FETCH_TOO_LARGE'
  | 'REMOTE_FETCH_FAILED';

export class RemoteFetchError extends Error {
  constructor(
    readonly code: RemoteFetchErrorCode,
    message: string,
    readonly details: Readonly<{
      maxBytes?: number;
      timeoutMs?: number;
      redirectHops?: number;
    }> = {},
  ) {
    super(message);
    this.name = 'RemoteFetchError';
  }
}

async function validateRemoteUrl(
  url: string,
  policy: UrlPolicyConfig,
  dnsResolver: RemoteFetchOptions['dnsResolver'],
): Promise<string> {
  const decision = evaluateUrlPolicy(url, policy, 'default');
  if (!decision.allowed) {
    throw new RemoteFetchError('REMOTE_FETCH_BLOCKED', 'Remote fetch blocked by policy');
  }
  const parsed = new URL(url);
  if (parsed.username || parsed.password) {
    throw new RemoteFetchError('REMOTE_FETCH_BLOCKED', 'Remote fetch blocked by policy');
  }
  const dnsPolicy = {
    allowPrivateResolvedIp: policy.allowInternalNetwork === true,
  };
  let answers: LookupAddress[] = [];
  const resolved = await checkResolvedIP(parsed.hostname, async hostname => {
    const result = await (dnsResolver ? dnsResolver(hostname) : lookup(hostname, { all: true }));
    answers = Array.isArray(result) ? result : [result];
    const first = answers[0];
    if (!first) throw new Error('DNS yielded no usable address');
    return first;
  }, dnsPolicy);
  if (!resolved.allowed || !resolved.address) {
    throw new RemoteFetchError('REMOTE_FETCH_BLOCKED', 'Remote fetch blocked by policy');
  }
  // Authorize the complete DNS snapshot, then connect only to its first answer.
  // Checking outside the resolver prevents a policy denial becoming a DNS retry.
  for (const answer of answers) {
    if ((answer.family !== 4 && answer.family !== 6) || isIP(answer.address) !== answer.family) {
      throw new RemoteFetchError('REMOTE_FETCH_BLOCKED', 'Remote fetch blocked by policy');
    }
    const decision = await checkResolvedIP(answer.address, undefined, dnsPolicy);
    if (!decision.allowed) {
      throw new RemoteFetchError('REMOTE_FETCH_BLOCKED', 'Remote fetch blocked by policy');
    }
  }
  return resolved.address;
}

async function readBodyWithCap(
  response: Response,
  maxBytes: number,
  abort: AbortController,
): Promise<Buffer> {
  if (!response.body) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let receivedBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      receivedBytes += chunk.byteLength;
      if (receivedBytes > maxBytes) {
        abort.abort();
        throw new RemoteFetchError(
          'REMOTE_FETCH_TOO_LARGE',
          `Remote fetch body too large: exceeded ${maxBytes} bytes`,
          { maxBytes },
        );
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

async function validateBeforeAbort(
  url: string,
  policy: UrlPolicyConfig,
  dnsResolver: RemoteFetchOptions['dnsResolver'],
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const onAbort = (): void => aborted.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([validateRemoteUrl(url, policy, dnsResolver), aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Fetch a remote HTTP(S) resource with SSRF policy checks, redirect
 * re-validation, a hard timeout, and a streaming byte cap.
 *
 * Throws on policy denial, timeout, redirect abuse, or cap overflow.
 * Non-2xx terminal responses return `{ ok: false, status }` with an empty
 * body so callers keep their own status-specific error messages.
 */
export async function fetchRemoteResource(
  url: string,
  options: RemoteFetchOptions,
): Promise<RemoteFetchResult> {
  if (!Number.isFinite(options.maxBytes) || options.maxBytes < 1) {
    throw new RemoteFetchError(
      'REMOTE_FETCH_INVALID_LIMIT',
      'Remote fetch requires a positive byte limit',
    );
  }
  const timeoutMs = options.timeoutMs ?? REMOTE_FETCH_TIMEOUT_MS;
  const policy = options.urlPolicy ?? {};
  // Bound encoded input separately: framing/metadata may exceed a tiny decoded
  // cap. Large bodies get at most twice that cap; small ones get 64 KiB slack.
  const maxWireBytes = options.maxBytes + Math.max(options.maxBytes, REMOTE_FETCH_ENCODING_OVERHEAD_BYTES);

  const abort = new AbortController();
  const state = { timedOut: false };
  const onOwnerAbort = (): void => abort.abort(options.signal?.reason);
  if (options.signal?.aborted) {
    onOwnerAbort();
  } else {
    options.signal?.addEventListener('abort', onOwnerAbort, { once: true });
  }
  const timeout = setTimeout(() => {
    state.timedOut = true;
    abort.abort();
  }, timeoutMs);

  try {
    let currentUrl = url;
    for (let hop = 0; ; hop += 1) {
      const address = await validateBeforeAbort(currentUrl, policy, options.dnsResolver, abort.signal);
      const dispatcher = createPinnedAddressAgent({
        address,
        connectTimeoutMs: timeoutMs,
        requestTimeoutMs: timeoutMs,
        maxResponseBytes: maxWireBytes,
        maxOrigins: 1,
        connections: 1,
      });

      let requestError: unknown;
      try {
        const fetchImpl = options.fetchImpl ?? (undiciFetch as unknown as typeof globalThis.fetch);
        const response = await fetchImpl(currentUrl, {
          // This API carries no caller headers, cookies, or redirect credentials.
          redirect: 'manual',
          signal: abort.signal,
          dispatcher,
        } as RequestInit);

        const location = response.headers.get('location');
        if (REDIRECT_STATUS_CODES.has(response.status) && location) {
          if (hop >= MAX_REDIRECT_HOPS) {
            throw new RemoteFetchError(
              'REMOTE_FETCH_REDIRECT_LIMIT',
              `Remote fetch exceeded ${MAX_REDIRECT_HOPS} redirect hops`,
              { redirectHops: MAX_REDIRECT_HOPS },
            );
          }
          let redirectUrl: string;
          try {
            redirectUrl = new URL(location, currentUrl).href;
          } catch {
            throw new RemoteFetchError(
              'REMOTE_FETCH_REDIRECT_INVALID',
              'Remote fetch received an invalid redirect location',
            );
          }
          currentUrl = redirectUrl;
          continue;
        }

        const contentType = response.headers.get('content-type');
        if (!response.ok) {
          return {
            ok: false,
            status: response.status,
            bytes: Buffer.alloc(0),
            contentType,
            finalUrl: currentUrl,
          };
        }

        const reportedLength = Number.parseInt(response.headers.get('content-length') ?? '', 10);
        const reportedLimit = response.headers.has('content-encoding') ? maxWireBytes : options.maxBytes;
        if (Number.isFinite(reportedLength) && reportedLength > reportedLimit) {
          abort.abort();
          throw new RemoteFetchError(
            'REMOTE_FETCH_TOO_LARGE',
            `Remote fetch body too large: exceeded ${options.maxBytes} bytes`,
            { maxBytes: options.maxBytes },
          );
        }

        const bytes = await readBodyWithCap(response as unknown as Response, options.maxBytes, abort);
        return { ok: true, status: response.status, bytes, contentType, finalUrl: currentUrl };
      } catch (error) {
        requestError = error;
        throw error;
      } finally {
        try {
          // Destroying the pinned transport owns response disposal without
          // creating an unbounded body.cancel() promise supplied by an
          // adversarial stream implementation.
          await dispatcher.destroy();
        } catch (cleanupError) {
          if (requestError !== undefined) {
            throw new AggregateError(
              [requestError, cleanupError],
              'Remote fetch request and transport cleanup both failed',
            );
          }
          throw cleanupError;
        }
      }
    }
  } catch (error) {
    if (error instanceof AggregateError) throw error;
    if (state.timedOut) {
      throw new RemoteFetchError(
        'REMOTE_FETCH_TIMEOUT',
        `Remote fetch timed out after ${timeoutMs}ms`,
        { timeoutMs },
      );
    }
    if (error instanceof RemoteFetchError) throw error;
    if (error instanceof Error && error.cause instanceof errors.ResponseExceededMaxSizeError) {
      throw new RemoteFetchError(
        'REMOTE_FETCH_TOO_LARGE',
        `Remote fetch body too large: exceeded ${options.maxBytes} bytes`,
        { maxBytes: options.maxBytes },
      );
    }
    throw new RemoteFetchError('REMOTE_FETCH_FAILED', 'Remote fetch failed');
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', onOwnerAbort);
  }
}
