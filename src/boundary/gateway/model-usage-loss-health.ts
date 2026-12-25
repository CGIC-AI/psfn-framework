// Projects a lost model usage row (one the ledger did not take at any of its
// tries) onto the content-free health plane, where it becomes the operator's
// alert: the budgets read that ledger and see too little spent from then on.
// The log names every lost row. This speaks once per process, as the code asks
// for, because the database that lost the row is the one that keeps the event.

import {
  emitHealthEvent,
  hashHealthEventSubject,
  processObserverId,
  stableHealthConditionCorrelationId,
  type HealthEventOwner,
  type HealthEventPublisher,
} from '../../shared/contracts/health-event.js';

export function createModelUsageLossHealthReporter(input: {
  publisher: HealthEventPublisher;
  onPublishError: (error: unknown) => void;
}): () => void {
  let reported = false;
  return () => {
    if (reported) return;
    reported = true;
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
