import { createComponentLogger } from '../logger.js';
import type { ModelUsageEventInput, ModelUsageRecorder } from './model-usage.js';

const log = createComponentLogger('ModelUsageBooking');

/**
 * Books a finished provider attempt beside its result. The recorder has the row
 * before this returns, so a budget over the same ledger counts it from here on;
 * the result does not wait for the write. A recorder tries a failed write again
 * itself and only then rejects: the row is lost, the result is not.
 */
export function bookModelUsage(recorder: ModelUsageRecorder, event: ModelUsageEventInput): void {
  void (async () => { await recorder.recordUsageEvent(event); })().catch((error: unknown) => {
    const { companionId, service, process, originStage } = event.attribution;
    log.error('Model usage event is lost: it could not be written to the ledger', {
      // A private call must not be traceable to its turn or room, neither in its row nor here.
      ...(event.telemetryVisibility === 'companion_private'
        ? { companionId, service, process, originStage }
        : event.attribution),
      provider: event.provider,
      model: event.model,
      status: event.status,
      totalTokens: event.totalTokens ?? (event.inputTokens ?? 0) + (event.outputTokens ?? 0),
      costUsd: event.effectiveCostUsd ?? event.estimatedCostUsd ?? event.providerCostUsd,
      error,
    });
  });
}
