import type {
  PostTurnActionEnqueueResult,
  PostTurnActionRuntime,
} from '../agent/post-turn-action-runtime.js';
import { MAINTENANCE_REFLECTION_RUNTIME_CLASS } from '../agent/worker-lanes.js';
import { createComponentLogger } from '../../shared/logger.js';
import { isAgentProcessingPromptError } from '../../system/lifecycle/turn-contention.js';
import { isRecord } from '../../shared/utils/types.js';

const log = createComponentLogger('PreemptedTaskRetry');

export interface DurablePreemptedTaskRetry {
  /**
   * When `error` is a preemption or busy-run contention, durably enqueue one
   * retry of the task for `scope` and return true. Any other error returns
   * false and stays with the caller. Fails closed when the durable queue
   * refuses the retry.
   */
  deferIfPreempted(error: unknown, scope: string): boolean;
  /**
   * Durably enqueue the task's run for `scope` at `runAtMs`, for a task that
   * came due at `fromMs`, before it may do its work. A scope has one queued
   * run, whichever way it was deferred. Returns false when the durable queue
   * has not taken the run: the caller still has it in hand.
   */
  deferUntil(scope: string, times: { fromMs: number; runAtMs: number }): boolean;
}

/**
 * tpkqi: a scheduled background task whose agent turn a foreground turn
 * preempted (or that found the agent run busy) did not fail; it yielded. The
 * retry is a durable post-turn action (the persisted action queue) with a
 * not-before time, so it survives a restart. The queued retry runs `run`
 * with the scope it was deferred for; a retry that is itself preempted is
 * rescheduled durably by the queue's own contention handling, because `run`
 * lets the contention propagate.
 */
export function registerDurablePreemptedTaskRetry(input: {
  actions: Pick<PostTurnActionRuntime, 'enqueue' | 'registerHandler'>;
  taskId: string;
  retryDelayMs: () => number;
  /** `deferredFromMs` is the `fromMs` of a run that came through `deferUntil`. */
  run: (scope: string, deferredFromMs?: number) => Promise<void>;
  now?: () => number;
}): DurablePreemptedTaskRetry {
  const now = input.now ?? Date.now;
  const kind = `scheduler.preempted_retry:${input.taskId}`;
  input.actions.registerHandler(kind, async (action) => {
    const payload: Record<string, unknown> = isRecord(action.payload) ? action.payload : {};
    const { scope, deferredFromMs } = payload;
    if (typeof scope !== 'string' || !scope.trim()) {
      throw new Error(`Preempted task retry "${action.id}" is missing payload.scope`);
    }
    if (typeof deferredFromMs === 'number') await input.run(scope, deferredFromMs);
    else await input.run(scope);
  }, { executionMode: 'foreground', runtimeClass: MAINTENANCE_REFLECTION_RUNTIME_CLASS });

  const enqueue = (
    payload: { scope: string; deferredFromMs?: number },
    inferredAt: number,
    runAt: number,
  ): PostTurnActionEnqueueResult => input.actions.enqueue({
    id: `${kind}:${payload.scope}:${String(inferredAt)}`,
    kind,
    dedupeKey: `${kind}:${payload.scope}`,
    payload,
    channelId: 'internal:scheduler',
    sourceMessageId: `${input.taskId}:${payload.scope}`,
    inferredAt,
    runAt,
  });

  return {
    deferIfPreempted(error: unknown, scope: string): boolean {
      if (!isAgentProcessingPromptError(error)) return false;
      const retryDelayMs = input.retryDelayMs();
      if (!Number.isFinite(retryDelayMs) || retryDelayMs <= 0) {
        throw new Error(`Preempted task "${input.taskId}" retry delay must be a positive duration`);
      }
      const inferredAt = now();
      const runAt = inferredAt + retryDelayMs;
      const result = enqueue({ scope }, inferredAt, runAt);
      if (result === 'dropped_budget') {
        throw new Error(`Preempted task "${input.taskId}" retry could not be queued durably`, { cause: error });
      }
      log.info('Background task preempted by a foreground turn; durable retry queued', {
        taskId: input.taskId,
        scope,
        retryAt: new Date(runAt).toISOString(),
        enqueue: result,
      });
      return true;
    },
    deferUntil(scope, { fromMs, runAtMs }): boolean {
      try {
        const result = enqueue({ scope, deferredFromMs: fromMs }, fromMs, runAtMs);
        return result === 'queued' || result === 'deduplicated';
      } catch (error) {
        // An action counts as queued only once it is on disk: nothing is left behind.
        log.warn('Durable queue has not taken a background task', {
          taskId: input.taskId,
          scope,
          error: String(error),
        });
        return false;
      }
    },
  };
}
