// Projects a provider refusing a routed model slot's credential (bead
// psfn-framework-6lkdw) onto the content-free health plane. The gateway's LLM
// client is the provider boundary for every companion, so the observation is
// system-owned and counted by the gateway's own background-failure detector:
// a key that stays dead is one episode per provider/model slot, and it closes
// once the slot serves again and its observations age out of the window.

import type { CredentialRejectedEvent } from '../../primitives/llm/fallback.js';
import {
  emitHealthEvent,
  hashHealthEventSubject,
  processObserverId,
  type HealthEventPublisher,
} from '../../shared/contracts/health-event.js';

export function createModelCredentialHealthReporter(input: {
  publisher: HealthEventPublisher;
  onPublishError: (error: unknown, event: CredentialRejectedEvent) => void;
  now?: () => number;
}): (event: CredentialRejectedEvent) => void {
  const now = input.now ?? Date.now;
  return (event) => {
    void emitHealthEvent(input.publisher, {
      owner: { kind: 'system' },
      severity: 'degraded',
      code: 'model_provider_credential_rejected',
      provenance: {
        process: 'gateway',
        component: 'llm',
        observerId: processObserverId(),
        subjectHash: hashHealthEventSubject(`model_credential:${event.provider}/${event.model}`),
      },
      observedAtMs: now(),
      evidence: { httpStatus: event.httpStatus },
    }).catch((error: unknown) => input.onPublishError(error, event));
  };
}
