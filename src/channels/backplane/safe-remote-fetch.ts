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
import { createComponentLogger } from '../../shared/logger.js';

export const REMOTE_FETCH_TIMEOUT_MS = 30_000;
const REMOTE_FETCH_ENCODING_OVERHEAD_BYTES = 64 * 1024;
const MAX_REDIRECT_HOPS = 3;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
/** Code-owned cap: unresolved DNS work stays charged instead of accumulating. */
export const MAX_REMOTE_FETCH_RETAINED_DNS_WORK = 16;
/**
 * Code-owned global admission cap for live response bodies. A slot transfers
 * to retained cleanup ownership when cancellation ignores the caller deadline.
 */
export const MAX_REMOTE_FETCH_OWNED_BODIES = 16;

const log = createComponentLogger('SafeRemoteFetch');

type RetainedOutcome<T> = { status: 'fulfilled'; value: T } | { status: 'rejected'; reason: unknown };

interface RetainedWork<T> {
  settlement: Promise<RetainedOutcome<T>>;
  markAbandoned: () => void;
}

class RetainedWorkOwner {
  private readonly active = new Map<symbol, Promise<unknown> | null>();

  constructor(
    private readonly capacity: number,
    private readonly kind: 'body_cleanup' | 'dns',
  ) {}

  reserve(): RetainedReservation | null {
    if (this.active.size >= this.capacity) return null;
    const token = Symbol('retained-work');
    this.active.set(token, null);
    return new RetainedReservation(this, token);
  }

  bind<T>(token: symbol, operation: () => Promise<T>): RetainedWork<T> {
    const state = { abandoned: false };
    let pending: Promise<T>;
    try {
      pending = operation();
    } catch (error) {
      pending = Promise.reject(error);
    }
    const settlement = pending.then<RetainedOutcome<T>, RetainedOutcome<T>>(
      value => ({ status: 'fulfilled', value }),
      reason => ({ status: 'rejected', reason }),
    );
    const retained = settlement
      .then(outcome => {
        if (state.abandoned && outcome.status === 'rejected') {
          log.warn('Retained remote fetch work failed after request settlement', {
            phase: this.kind,
          });
        }
        return outcome;
      })
      .finally(() => this.active.delete(token));
    this.active.set(token, retained);
    return {
      settlement: retained,
      markAbandoned: () => {
        state.abandoned = true;
      },
    };
  }

  release(token: symbol): void {
    this.active.delete(token);
  }
}

class RetainedReservation {
  private state: 'reserved' | 'retained' | 'released' = 'reserved';

  constructor(
    private readonly owner: RetainedWorkOwner,
    private readonly token: symbol,
  ) {}

  retain<T>(operation: () => Promise<T>): RetainedWork<T> {
    if (this.state !== 'reserved') {
      throw new Error('Remote fetch retained-work reservation is already settled');
    }
    this.state = 'retained';
    return this.owner.bind(this.token, operation);
  }

  isReserved(): boolean {
    return this.state === 'reserved';
  }

  release(): void {
    if (this.state !== 'reserved') return;
    this.state = 'released';
    this.owner.release(this.token);
  }
}

const retainedDnsOwner = new RetainedWorkOwner(MAX_REMOTE_FETCH_RETAINED_DNS_WORK, 'dns');
const retainedBodyOwner = new RetainedWorkOwner(MAX_REMOTE_FETCH_OWNED_BODIES, 'body_cleanup');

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
  reservation: RetainedReservation,
): Promise<Buffer> {
  if (!response.body) {
    reservation.release();
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let receivedBytes = 0;
  for (;;) {
    const pendingRead = reader.read();
    const readOutcome: Promise<
      { status: 'fulfilled'; value: ReadableStreamReadResult<Uint8Array> } | { status: 'rejected'; reason: unknown }
    > = pendingRead.then(
      value => ({ status: 'fulfilled', value }),
      reason => ({ status: 'rejected', reason }),
    );
    const winner = await waitForPromiseBeforeAbort(readOutcome, abort.signal);
    if (winner.status === 'aborted') {
      const cleanup = retainReaderCleanup(reservation, reader, pendingRead);
      const cleanupOutcome = await observeImmediateRetainedSettlement(cleanup);
      if (cleanupOutcome?.status === 'rejected') {
        if (containsOnlyError(cleanupOutcome.reason, winner.reason)) {
          throw winner.reason;
        }
        throw new AggregateError(
          [winner.reason, cleanupOutcome.reason],
          'Remote fetch abort and reader cleanup both failed',
        );
      }
      throw winner.reason;
    }
    if (winner.value.status === 'rejected') {
      const cleanup = retainReaderCleanup(reservation, reader);
      const cleanupOutcome = await waitForRetainedWork(cleanup, abort.signal);
      if (cleanupOutcome.status === 'rejected') {
        // Undici transitions the stream to its terminal errored state when its
        // wire-byte guard fires. cancel() then rejects with that same terminal
        // error; it is not an independent cleanup failure to duplicate.
        if (
          winner.value.reason instanceof Error &&
          winner.value.reason.cause instanceof errors.ResponseExceededMaxSizeError
        ) {
          throw winner.value.reason;
        }
        throw new AggregateError(
          [winner.value.reason, cleanupOutcome.reason],
          'Remote fetch body read and cleanup both failed',
        );
      }
      throw winner.value.reason;
    }
    const { done, value } = winner.value.value;
    if (done) {
      reader.releaseLock();
      reservation.release();
      break;
    }
    const chunk = Buffer.from(value);
    receivedBytes += chunk.byteLength;
    if (receivedBytes > maxBytes) {
      const overflow = new RemoteFetchError(
        'REMOTE_FETCH_TOO_LARGE',
        `Remote fetch body too large: exceeded ${maxBytes} bytes`,
        { maxBytes },
      );
      const cleanup = retainReaderCleanup(reservation, reader);
      const cleanupOutcome = await observeImmediateRetainedSettlement(cleanup);
      abort.abort();
      if (cleanupOutcome?.status === 'rejected') {
        throw new AggregateError(
          [overflow, cleanupOutcome.reason],
          'Remote fetch overflow and reader cleanup both failed',
        );
      }
      throw overflow;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function containsOnlyError(error: unknown, expected: unknown): boolean {
  if (error === expected) return true;
  return error instanceof AggregateError
    && error.errors.length > 0
    && error.errors.every(nested => containsOnlyError(nested, expected));
}

async function waitForPromiseBeforeAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<{ status: 'settled'; value: T } | { status: 'aborted'; reason: unknown }> {
  if (signal.aborted) return { status: 'aborted', reason: signal.reason };
  const aborted = Promise.withResolvers<{
    status: 'aborted';
    reason: unknown;
  }>();
  const onAbort = (): void => aborted.resolve({ status: 'aborted', reason: signal.reason });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const settled = operation.then(value => ({
      status: 'settled' as const,
      value,
    }));
    return await Promise.race([settled, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function retainReaderCleanup(
  reservation: RetainedReservation,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  pendingRead?: Promise<ReadableStreamReadResult<Uint8Array>>,
): RetainedWork<void> {
  return reservation.retain(async () => {
    let cleanup: Promise<void>;
    try {
      cleanup = reader.cancel();
    } catch (error) {
      cleanup = Promise.reject(error);
    }
    const outcomes = await Promise.allSettled([...(pendingRead ? [pendingRead] : []), cleanup]);
    const errors = outcomes
      .filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
      .map(outcome => outcome.reason);
    try {
      reader.releaseLock();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, 'Remote fetch reader cleanup failed');
    }
  });
}

function retainResponseBodyCleanup(
  reservation: RetainedReservation,
  response: globalThis.Response,
): RetainedWork<void> | null {
  if (!response.body) {
    reservation.release();
    return null;
  }
  return reservation.retain(async () => {
    await response.body!.cancel();
  });
}

async function awaitResponseBodyCleanup(
  reservation: RetainedReservation,
  response: globalThis.Response,
  signal: AbortSignal,
): Promise<void> {
  const cleanup = retainResponseBodyCleanup(reservation, response);
  if (!cleanup) return;
  const outcome = await waitForRetainedWork(cleanup, signal);
  if (outcome.status === 'aborted') throw outcome.reason;
  if (outcome.status === 'rejected') throw outcome.reason;
}

async function waitForRetainedWork<T>(
  work: RetainedWork<T>,
  signal: AbortSignal,
): Promise<RetainedOutcome<T> | { status: 'aborted'; reason: unknown }> {
  if (signal.aborted) {
    work.markAbandoned();
    return { status: 'aborted', reason: signal.reason };
  }
  const aborted = Promise.withResolvers<{
    status: 'aborted';
    reason: unknown;
  }>();
  const onAbort = (): void => aborted.resolve({ status: 'aborted', reason: signal.reason });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const outcome = await Promise.race([work.settlement, aborted.promise]);
    if (outcome.status === 'aborted') work.markAbandoned();
    return outcome;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

async function observeImmediateRetainedSettlement<T>(work: RetainedWork<T>): Promise<RetainedOutcome<T> | null> {
  const turn = Promise.withResolvers<null>();
  const immediate = setImmediate(() => turn.resolve(null));
  try {
    const outcome = await Promise.race([work.settlement, turn.promise]);
    if (outcome === null) work.markAbandoned();
    return outcome;
  } finally {
    clearImmediate(immediate);
  }
}

async function validateBeforeAbort(
  url: string,
  policy: UrlPolicyConfig,
  dnsResolver: RemoteFetchOptions['dnsResolver'],
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const reservation = retainedDnsOwner.reserve();
  if (!reservation) {
    throw new RemoteFetchError('REMOTE_FETCH_FAILED', 'Remote fetch DNS work capacity is exhausted');
  }
  const work = reservation.retain(() => validateRemoteUrl(url, policy, dnsResolver));
  const outcome = await waitForRetainedWork(work, signal);
  if (outcome.status === 'aborted') throw outcome.reason;
  if (outcome.status === 'rejected') throw outcome.reason;
  return outcome.value;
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
      const bodyReservation = retainedBodyOwner.reserve();
      if (!bodyReservation) {
        await dispatcher.destroy();
        throw new RemoteFetchError('REMOTE_FETCH_FAILED', 'Remote fetch body-cleanup capacity is exhausted');
      }

      let requestError: unknown;
      let response: globalThis.Response | undefined;
      try {
        const fetchImpl = options.fetchImpl ?? (undiciFetch as unknown as typeof globalThis.fetch);
        response = await fetchImpl(currentUrl, {
          // This API carries no caller headers, cookies, or redirect credentials.
          redirect: 'manual',
          signal: abort.signal,
          dispatcher,
        } as RequestInit);

        const location = response.headers.get('location');
        if (REDIRECT_STATUS_CODES.has(response.status) && location) {
          await awaitResponseBodyCleanup(bodyReservation, response, abort.signal);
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
          await awaitResponseBodyCleanup(bodyReservation, response, abort.signal);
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
          const overflow = new RemoteFetchError(
            'REMOTE_FETCH_TOO_LARGE',
            `Remote fetch body too large: exceeded ${options.maxBytes} bytes`,
            { maxBytes: options.maxBytes },
          );
          const cleanup = retainResponseBodyCleanup(bodyReservation, response);
          const cleanupOutcome = cleanup ? await observeImmediateRetainedSettlement(cleanup) : null;
          abort.abort();
          if (cleanupOutcome?.status === 'rejected') {
            throw new AggregateError(
              [overflow, cleanupOutcome.reason],
              'Remote fetch declared overflow and body cleanup both failed',
            );
          }
          throw overflow;
        }

        const bytes = await readBodyWithCap(response as unknown as Response, options.maxBytes, abort, bodyReservation);
        return { ok: true, status: response.status, bytes, contentType, finalUrl: currentUrl };
      } catch (error) {
        requestError = error;
        if (response && bodyReservation.isReserved()) {
          const cleanup = retainResponseBodyCleanup(bodyReservation, response);
          const cleanupOutcome = cleanup ? await observeImmediateRetainedSettlement(cleanup) : null;
          if (cleanupOutcome?.status === 'rejected') {
            requestError = new AggregateError(
              [error, cleanupOutcome.reason],
              'Remote fetch request and body cleanup both failed',
            );
            throw requestError;
          }
        }
        throw error;
      } finally {
        bodyReservation.release();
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
