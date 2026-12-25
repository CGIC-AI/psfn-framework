// ── What the agent observes beside its work in global shadow ──
//
// Shadow holds nothing back in this process either, so nothing here waits for a
// record that only serves the watching. The turns share three database
// connections with the lease each of them starts with: one queue per process
// carries the observations out one after the other and never takes a second one.

import {
  createObservationQueue,
  type ObservationQueue,
} from '../../../core/cogsec/observation-queue.js';
import { maybeCreateIntakeScreeningService } from '../../../core/cogsec/intake/screening.js';
import type { CogSecReceiptWriterPort } from '../../../core/cogsec/receipts/contracts.js';
import { GATEWAY_RPC_MAX_FRAME_BYTES } from '../../../boundary/gateway/transport-framing.js';
import type { CogSecMode } from '../../../shared/contracts/cogsec-mode.js';
import { COGSEC_INTAKE_FIREWALL_ISSUER_ID } from '../../../shared/contracts/cogsec-receipt.js';
import { intakeReceiptTtlMs } from '../../../system/config/intake-policy-config.js';

/** Minutes of a busy agent whose database does not answer. */
const OPEN_OBSERVATIONS = 500;
/** How long a stopping agent waits for records nobody else waits for. */
export const OBSERVATION_SHUTDOWN_GRACE_MS = 1_000;

/** Null in boundary and strict: there the caller waits for the record. */
export function createAgentObservations(mode: CogSecMode): ObservationQueue | null {
  if (mode !== 'shadow') return null;
  return createObservationQueue({
    maxItems: OPEN_OBSERVATIONS,
    maxBytes: GATEWAY_RPC_MAX_FRAME_BYTES,
  });
}

/** The receipt is on the answer as before; a write that fails is logged by the queue. */
function writeBeside(
  store: CogSecReceiptWriterPort,
  observations: ObservationQueue,
): CogSecReceiptWriterPort {
  return {
    async record(receipt) {
      void observations.run('admission_receipt', () => store.record(receipt));
    },
  };
}

/** The first layer as every agent composition runs it. */
export function createAgentIntakeScreening(
  options: Omit<Parameters<typeof maybeCreateIntakeScreeningService>[0], 'receipts'> & {
    receiptStore?: CogSecReceiptWriterPort;
    observations: ObservationQueue | null;
  },
): ReturnType<typeof maybeCreateIntakeScreeningService> {
  const { receiptStore, observations, ...screening } = options;
  return maybeCreateIntakeScreeningService({
    ...screening,
    ...(receiptStore
      ? {
        receipts: {
          store: observations ? writeBeside(receiptStore, observations) : receiptStore,
          issuerId: COGSEC_INTAKE_FIREWALL_ISSUER_ID,
          ttlMs: intakeReceiptTtlMs(options.policy.receipts),
        },
      }
      : {}),
  });
}
