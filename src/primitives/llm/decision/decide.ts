// decide(): the single typed-decision entry (epic psfn-framework-4lf3r).
//
// Every decision site calls `DecisionRuntime.decide` with a stable site id, a
// JSON state and typed questions. The runtime chooses the backend from
// settings.json `decisionBackend`:
//
// - `local` (default, and whenever the block is absent): only the local path
//   runs. No remote backend is touched. Local is a language model too, the
//   companion's background model, and in many installs a hosted one.
// - `jev`: the remote backend answers; on any failure, timeout, oversize state
//   or unavailable backend the local path answers (`backend: local-fallback`),
//   unless the caller goes on without an answer (`localFallback: false`).
// - `shadow`: both run; the caller receives the local outcome as soon as it is
//   ready, and a content-free comparison record is written once both settle.
//
// Privacy is enforced here, not at call sites: a `companion_private` site, or a
// call whose correlation is companion-private, never reaches the remote backend.
//
// A site that already had a model call before this primitive existed passes
// that exact call as its `localStrategy`, so its local path is byte-identical
// to the pre-migration behaviour; new sites use the generic local backend.

import type { LLMWorkSpec } from '../../../shared/contracts/runtime.js';
import { createComponentLogger } from '../../../shared/logger.js';
import {
  resolveDecisionSiteMode,
  type DecisionBackendMode,
  type DecisionBackendSettings,
  type DecisionSiteId,
  type DecisionSiteSettings,
} from '../../../system/config/decision-backend-config.js';
import type { LocalDecisionBackend } from './local-backend.js';
import { buildDecisionShadowRecord, type DecisionShadowSink } from './shadow-record.js';
import { decisionSitePrivacy } from './sites.js';
import type { DecisionOutcome, DecisionQuestionSet, DecisionRequest } from './types.js';

const log = createComponentLogger('decision-runtime');

interface DecideOptions {
  /**
   * The site's own local implementation. When present it replaces the generic
   * local backend, so a migrated site's local behaviour is unchanged.
   */
  localStrategy?: () => Promise<DecisionOutcome>;
  /**
   * `false` for a caller that has its own way to go on without an answer. Where
   * the owner chose `jev`, Jev answers or nobody does: no language model is
   * asked in its place.
   */
  localFallback?: boolean;
}

/**
 * What a remote backend receives. Only `siteId`, `state` and `questions` are
 * decision content; `usage` (the work spec's lane and correlation) attributes
 * the gateway's usage row and never reaches the remote model.
 */
interface RemoteDecisionRequest {
  siteId: DecisionSiteId;
  state: DecisionRequest['state'];
  questions: DecisionQuestionSet;
  usage: Pick<LLMWorkSpec, 'lane' | 'correlation'>;
}

export interface RemoteDecisionBackend {
  decide(request: RemoteDecisionRequest, signal: AbortSignal): Promise<DecisionOutcome>;
}

export interface DecisionRuntime {
  decide(request: DecisionRequest, options?: DecideOptions): Promise<DecisionOutcome>;
  /** Effective mode for a site after privacy enforcement. */
  effectiveMode(siteId: DecisionSiteId): DecisionBackendMode;
  /** The site's owner-configured knobs (threshold, topN, ...), read live. */
  siteSettings(siteId: DecisionSiteId): DecisionSiteSettings | undefined;
}

export interface DecisionRuntimeOptions {
  local: LocalDecisionBackend;
  /** Remote backend; absent when not wired (then it fails like one that cannot be reached). */
  jev?: RemoteDecisionBackend;
  /**
   * Read per call, so the runtime follows whatever its config holds. The
   * runtime wiring does not reload that config after a settings.json write;
   * see app/agent/decision/decision-runtime.ts.
   */
  resolveSettings: () => DecisionBackendSettings | undefined;
  shadowSink?: DecisionShadowSink;
  now?: () => number;
}

export function createDecisionRuntime(options: DecisionRuntimeOptions): DecisionRuntime {
  const now = options.now ?? Date.now;

  function effectiveMode(siteId: DecisionSiteId, request?: DecisionRequest): DecisionBackendMode {
    if (decisionSitePrivacy(siteId) === 'companion_private') return 'local';
    if (request?.workSpec.correlation?.telemetryVisibility === 'companion_private') return 'local';
    return resolveDecisionSiteMode(options.resolveSettings(), siteId);
  }

  async function runLocal(request: DecisionRequest, decideOptions?: DecideOptions): Promise<DecisionOutcome> {
    if (decideOptions?.localStrategy) return await decideOptions.localStrategy();
    return await options.local.decide(request);
  }

  async function runRemote(request: DecisionRequest, decideOptions?: DecideOptions): Promise<DecisionOutcome> {
    const startedAt = now();
    const settings = options.resolveSettings();
    const jev = options.jev;
    const whatFollows = decideOptions?.localFallback === false ? 'going on without an answer' : 'answering locally';
    if (!jev || !settings) {
      log.warn(`Remote decision backend is not configured; ${whatFollows}`, {
        siteId: request.siteId,
        reason: !jev ? 'backend_not_wired' : 'settings_unavailable',
      });
      return { ok: false, reason: 'error', backend: 'jev', latencyMs: 0 };
    }
    const content = {
      siteId: request.siteId,
      state: request.state,
      questions: request.questions,
    };
    if (JSON.stringify(content).length > settings.jev.maxRequestChars) {
      log.warn(`Remote decision state exceeds the request limit; ${whatFollows}`, {
        siteId: request.siteId,
        maxRequestChars: settings.jev.maxRequestChars,
      });
      return { ok: false, reason: 'invalid_output', backend: 'jev', latencyMs: 0 };
    }
    const controller = new AbortController();
    const abortFromCaller = (): void => controller.abort();
    request.signal?.addEventListener('abort', abortFromCaller, { once: true });
    const timer = setTimeout(() => controller.abort(), settings.jev.timeoutMs);
    try {
      const usage = {
        lane: request.workSpec.lane,
        ...(request.workSpec.correlation ? { correlation: request.workSpec.correlation } : {}),
      };
      const outcome = await jev.decide({ ...content, usage }, controller.signal);
      if (!outcome.ok) {
        // A declined remote answer is a failure like a thrown one: say so.
        log.warn(`Remote decision backend returned no answer; ${whatFollows}`, {
          siteId: request.siteId,
          reason: outcome.reason,
          latencyMs: outcome.latencyMs,
        });
      }
      return outcome;
    } catch (error) {
      log.warn(`Remote decision backend failed; ${whatFollows}`, {
        siteId: request.siteId,
        aborted: controller.signal.aborted,
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return {
        ok: false,
        reason: controller.signal.aborted ? 'aborted' : 'error',
        backend: 'jev',
        latencyMs: now() - startedAt,
      };
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', abortFromCaller);
    }
  }

  function recordShadow(request: DecisionRequest, local: DecisionOutcome, remote: DecisionOutcome): void {
    if (!options.shadowSink) return;
    try {
      options.shadowSink.record(buildDecisionShadowRecord({
        siteId: request.siteId,
        questions: request.questions,
        local,
        jev: remote,
        recordedAtMs: now(),
      }));
    } catch (error) {
      log.warn('Failed to write decision shadow record', {
        siteId: request.siteId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    effectiveMode: (siteId) => effectiveMode(siteId),
    siteSettings: (siteId) => options.resolveSettings()?.sites[siteId],
    async decide(request, decideOptions) {
      const mode = effectiveMode(request.siteId, request);
      const mayFallBack = decideOptions?.localFallback !== false;
      if (mode === 'local') {
        // Jev was chosen and may not see this call: that is no answer either.
        if (!mayFallBack && resolveDecisionSiteMode(options.resolveSettings(), request.siteId) === 'jev') {
          return { ok: false, reason: 'error', backend: 'jev', latencyMs: 0 };
        }
        return await runLocal(request, decideOptions);
      }

      if (mode === 'jev') {
        const remote = await runRemote(request, decideOptions);
        if (remote.ok || !mayFallBack) return remote;
        const local = await runLocal(request, decideOptions);
        return { ...local, backend: 'local-fallback' };
      }

      // shadow: act on local; compare once both settle, without delaying the caller.
      const remotePromise = runRemote(request);
      const local = await runLocal(request, decideOptions);
      void remotePromise.then((remote) => recordShadow(request, local, remote));
      return local;
    },
  };
}
