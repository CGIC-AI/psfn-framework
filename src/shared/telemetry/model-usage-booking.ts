import { createComponentLogger } from '../logger.js';
import type { ModelUsageEventInput, ModelUsageRecorder } from './model-usage.js';

const log = createComponentLogger('ModelUsageBooking');

/**
 * Books a finished provider attempt beside its result. The write begins before
 * this returns, so a budget that asks the same ledger afterwards waits for the
 * row; whoever waits for the result does not. A recorder tries a failed write
 * again itself and only then rejects: the row is lost, the result is not.
 */
export function bookModelUsage(recorder: ModelUsageRecorder, event: ModelUsageEventInput): void {
  void (async () => { await recorder.recordUsageEvent(event); })().catch((error: unknown) => {
    log.error('Model usage event is lost: it could not be written to the ledger', {
      ...event.attribution,
      provider: event.provider,
      model: event.model,
      status: event.status,
      totalTokens: event.totalTokens ?? (event.inputTokens ?? 0) + (event.outputTokens ?? 0),
      costUsd: event.effectiveCostUsd ?? event.estimatedCostUsd ?? event.providerCostUsd,
      error,
    });
  });
}
