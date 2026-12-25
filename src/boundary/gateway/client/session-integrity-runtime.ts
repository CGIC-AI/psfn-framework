import { createHash } from 'node:crypto';
import { JSONRPCErrorException } from 'json-rpc-2.0';
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import type { JournalEntry } from '../../../core/session/types.js';
import type { JournalIntegrityVerificationResult } from '../../../persistence/journals/journal-utils.js';
import type { SessionIntegrityProvider } from '../../../persistence/sessions/store.js';
import type { CompanionId } from '../../../shared/routing/companion-id.js';
import { createComponentLogger } from '../../../shared/logger.js';
import type { SessionHmacSignResult, SessionHmacVerifyResult } from '../protocol.js';
import type { GatewayRpcEndpoint } from '../transport.js';
import { GATEWAY_RPC_INBOUND_BYTES, GATEWAY_RPC_OUTBOUND_FRAMES } from '../transport-flow-limits.js';
import { toErrorMessage } from '../../../shared/utils/errors.js';
import { isRecord } from '../../../shared/utils/types.js';
import {
  SESSION_INTEGRITY_VERIFY_CACHE_MAX_ENTRIES,
  SESSION_INTEGRITY_WORKER_SOURCE,
} from '../session-integrity-worker-source.js';

const log = createComponentLogger('GatewayClient');

/**
 * What one wait may ask for: no more answers than the gateway queues for a
 * connection, and no more text than it takes from one, a character being up to
 * three bytes on the wire.
 */
const CHECKS_PER_WAIT = GATEWAY_RPC_OUTBOUND_FRAMES;
const CHARACTERS_PER_WAIT = GATEWAY_RPC_INBOUND_BYTES / 4;

export interface GatewayClientSessionIntegrityRuntimeOptions {
  endpoint: GatewayRpcEndpoint | null;
  rpcTimeoutMs: number;
  signMaxRetries?: number;
  signRetryBaseDelayMs?: number;
  companionId?: CompanionId;
  authToken?: string;
}

export type SessionIntegritySyncRequest = <T>(
  method: 'session.hmac.sign' | 'session.hmac.verify',
  params: Record<string, unknown>,
) => T;

/** Owns the synchronous session-integrity worker, retry loop, and verify cache. */
export class GatewayClientSessionIntegrityRuntime {
  private worker: Worker | null = null;
  private requestCounter = 0;
  /** Whether the last request was answered. A load finds out anew for every file. */
  private isGatewayAnswering = false;
  private readonly verifyCache = new Map<string, JournalIntegrityVerificationResult>();

  constructor(private readonly options: GatewayClientSessionIntegrityRuntimeOptions) {}

  createProvider(
    requestSync: SessionIntegritySyncRequest = <T>(method: 'session.hmac.sign' | 'session.hmac.verify', params: Record<string, unknown>) => this.requestSync<T>(method, params),
  ): SessionIntegrityProvider {
    return {
      sign: (entry, previousHmac) => {
        const result = this.requestSignWithRetry(entry, previousHmac, requestSync);
        return result.entry;
      },
      verify: (entry, previousHmac) => {
        const cacheKey = buildVerifyCacheKey(serializeCheck(entry, previousHmac));
        const cached = this.recallVerification(cacheKey);
        if (cached) return { ...cached };

        const result = requestSync<SessionHmacVerifyResult>('session.hmac.verify', {
          entry,
          previousHmac,
        });
        this.rememberVerification(cacheKey, { ...result });
        return result;
      },
      ...(this.options.endpoint
        ? { verifyAhead: (lines, from, previousHmac) => this.verifyAhead(lines, from, previousHmac) }
        : {}),
    };
  }

  private recallVerification(cacheKey: string): JournalIntegrityVerificationResult | undefined {
    const cached = this.verifyCache.get(cacheKey);
    if (cached) {
      this.verifyCache.delete(cacheKey);
      this.verifyCache.set(cacheKey, cached);
    }
    return cached;
  }

  private rememberVerification(cacheKey: string, result: JournalIntegrityVerificationResult): void {
    this.verifyCache.set(cacheKey, result);
    while (this.verifyCache.size > SESSION_INTEGRITY_VERIFY_CACHE_MAX_ENTRIES) {
      const oldestKey = this.verifyCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.verifyCache.delete(oldestKey);
    }
  }

  private verifyAhead(lines: readonly JournalEntry[], from: number, previousHmac: string | null): number {
    // One line goes alone first. A gateway that stands still keeps every request
    // it is sent, and closes the connection when it wakes up to too many.
    if (from === 0) this.isGatewayAnswering = false;
    if (!this.isGatewayAnswering) return from + 1;

    const asked: Array<{ line: number; cacheKey: string }> = [];
    const calls: Array<{ entry: JournalEntry; previousHmac: string | null }> = [];
    const end = Math.min(lines.length, from + CHECKS_PER_WAIT);
    let characters = 0;
    let next = from;
    for (; next < end; next += 1) {
      const entry = lines[next]!;
      const lineBefore = next === from ? previousHmac : lines[next - 1]!._hmac ?? null;
      const check = serializeCheck(entry, lineBefore);
      const cacheKey = buildVerifyCacheKey(check);
      if (this.recallVerification(cacheKey)) continue;
      characters += check.length;
      if (characters > CHARACTERS_PER_WAIT) break;
      asked.push({ line: next, cacheKey });
      calls.push({ entry, previousHmac: lineBefore });
    }
    if (calls.length > 0) {
      try {
        const responses = this.requestAllSync('session.hmac.verify', calls);
        for (const [index, response] of responses.entries()) {
          const result = isRecord(response) ? response.result as SessionHmacVerifyResult | undefined : undefined;
          if (result?.verified) this.rememberVerification(asked[index]!.cacheKey, result);
        }
        // What a slow gateway did not get to is asked for in the next look.
        next = asked[responses.length]?.line ?? next;
      } catch (error) {
        log.warn('Checking session lines together failed; checking them one by one', {
          lines: calls.length,
          error: toErrorMessage(error),
        });
        return lines.length;
      }
    }
    // A line too long to go with others is left to `verify`.
    return Math.max(next, from + 1);
  }

  destroy(): void {
    this.verifyCache.clear();
    if (this.worker) {
      void this.worker.terminate();
      this.worker = null;
    }
  }

  private requestSignWithRetry(
    entry: JournalEntry,
    previousHmac: string | null,
    requestSync: SessionIntegritySyncRequest,
  ): SessionHmacSignResult {
    const maxRetries = this.options.signMaxRetries;
    let remainingRetries = maxRetries;
    for (;;) {
      try {
        return requestSync<SessionHmacSignResult>('session.hmac.sign', {
          entry,
          previousHmac,
        });
      } catch (error) {
        const timedOut = error instanceof Error && (
          error.message === 'Session integrity RPC timed out' // ubs:ignore — public error label
          // ubs:ignore — public error label
          || error.message === 'Session integrity RPC timed out for session.hmac.sign'
        );
        if (!timedOut
          || typeof maxRetries !== 'number'
          || typeof remainingRetries !== 'number'
          || typeof this.options.signRetryBaseDelayMs !== 'number'
          || remainingRetries <= 0) {
          throw error;
        }
        const retryCount = maxRetries - remainingRetries + 1;
        remainingRetries -= 1;
        log.warn('Session integrity sign RPC timed out; retrying idempotent signing request', {
          retryCount,
          maxRetries,
          backoffMs: this.options.signRetryBaseDelayMs,
        });
        const backoffState = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
        Atomics.wait(backoffState, 0, 0, this.options.signRetryBaseDelayMs);
      }
    }
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    if (!this.options.endpoint) {
      throw new Error('Session integrity provider requires a gateway socket path or gateway RPC endpoint');
    }
    const worker = new Worker(SESSION_INTEGRITY_WORKER_SOURCE, { eval: true });
    worker.on('error', (error) => {
      log.error('Session integrity worker error', { error: error.message });
    });
    this.worker = worker;
    return worker;
  }

  requestSync<T>(
    method: 'session.hmac.sign' | 'session.hmac.verify',
    params: Record<string, unknown>,
  ): T {
    const [response] = this.requestAllSync(method, [params]);
    if (!isRecord(response)) {
      throw new Error(`Session integrity RPC missing response for ${method}`);
    }
    const rpcError = response.error;
    if (isRecord(rpcError)) {
      throw new JSONRPCErrorException(String(rpcError.message), Number(rpcError.code));
    }
    return response.result as T;
  }

  /**
   * Blocks until the worker has the answers to the calls, or to the first of
   * them when the gateway is slow. The reply travels whole over a per-request
   * MessagePort and is drained synchronously after the wake-up signal, so its
   * size is bounded only by structured clone, never by a fixed shared buffer.
   */
  private requestAllSync(
    method: 'session.hmac.sign' | 'session.hmac.verify',
    calls: readonly Record<string, unknown>[],
  ): unknown[] {
    const worker = this.ensureWorker();
    const stateBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const state = new Int32Array(stateBuffer);
    const { port1: replyPort, port2: workerReplyPort } = new MessageChannel();
    const requestId = ++this.requestCounter;
    this.isGatewayAnswering = false;

    try {
      worker.postMessage({
        stateBuffer,
        replyPort: workerReplyPort,
        endpoint: this.options.endpoint,
        method,
        calls,
        companionId: this.options.companionId,
        companionAuthToken: this.options.authToken,
        requestId,
        timeoutMs: this.options.rpcTimeoutMs,
      }, [workerReplyPort]);

      const wait = Atomics.wait(state, 0, 0, this.options.rpcTimeoutMs + 250);
      if (wait === 'timed-out') {
        throw new Error(`Session integrity RPC timed out for ${method}`);
      }
      const delivered = receiveMessageOnPort(replyPort);
      if (!delivered) {
        throw new Error(`Session integrity RPC signalled completion without a reply for ${method}`);
      }
      const responses = decodeWorkerReply(delivered.message, method);
      this.isGatewayAnswering = true;
      return responses;
    } finally {
      replyPort.close();
    }
  }
}

function decodeWorkerReply(reply: unknown, method: string): unknown[] {
  if (!isRecord(reply) || typeof reply.ok !== 'boolean') {
    throw new Error('Session integrity RPC returned an invalid payload');
  }
  if (!reply.ok) {
    throw new Error(typeof reply.error === 'string' ? reply.error : `Session integrity RPC failed for ${method}`);
  }
  if (!Array.isArray(reply.responses)) {
    throw new Error(`Session integrity RPC missing response for ${method}`);
  }
  return reply.responses;
}

/**
 * One line after one predecessor. The whole line counts, also what the types do
 * not know: any other line has to be checked for itself.
 */
function serializeCheck(entry: JournalEntry, previousHmac: string | null): string {
  return JSON.stringify([previousHmac, entry]);
}

function buildVerifyCacheKey(check: string): string {
  return createHash('sha256').update(check).digest('base64');
}
