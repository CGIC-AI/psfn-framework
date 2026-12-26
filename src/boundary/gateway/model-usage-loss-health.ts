// Projects lost model usage rows (rows the ledger did not take at any of their
// tries) onto the content-free health plane, where they become the operator's
// alert. The log names every lost row; the statement here can itself get lost
// with the database that lost the row, so it is made again while rows are being
// lost. How often a human hears of it is up to the incident alerts.

import {
  emitHealthEvent,
  hashHealthEventSubject,
  processObserverId,
  stableHealthConditionCorrelationId,
  type HealthEventOwner,
  type HealthEventPublisher,
} from '../../shared/contracts/health-event.js';

/** Keeps a fault that hits every call from filling the health stream. */
const PAUSE_BETWEEN_STATEMENTS_MS = 60_000;

export function createModelUsageLossHealthReporter(input: {
  publisher: HealthEventPublisher;
  onPublishError: (error: unknown) => void;
}): () => void {
  let pausing = false;
  let owed = false;
  return function report(): void {
    if (pausing) {
      owed = true;
      return;
    }
    pausing = true;
    setTimeout(() => {
      pausing = false;
      if (!owed) return;
      owed = false;
      report();
    }, PAUSE_BETWEEN_STATEMENTS_MS).unref();
    const owner: HealthEventOwner = { kind: 'system' };
    const code = 'shared_store_write_failed';
    const subjectHash = hashHealthEventSubject('shared_store:model_usage_events');
    void emitHealthEvent(input.publisher, {
      owner,
      severity: 'critical',
      code,
      correlationId: stableHealthConditionCorrelationId(code, owner, subjectHash),
      provenance: {
        process: 'gateway',
        component: 'persistence',
        observerId: processObserverId(),
        subjectHash,
      },
      observedAtMs: Date.now(),
    }).catch(input.onPublishError);
  };
}
