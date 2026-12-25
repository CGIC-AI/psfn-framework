// ── What the agent observes beside its work in global shadow ──
//
// Shadow holds nothing back in this process either, so nothing here waits for a
// record that only serves the watching. The turns share three database
// connections with the lease each of them starts with: one queue per process
// carries the observations out one after the other and never takes a second one.
//
// The mode is the one the process started with: a running agent never reads the
// policy again, and one that loses its gateway is started anew.

import {
  createObservationQueue,
  type ObservationQueue,
} from '../../../core/cogsec/observation-queue.js';
import {
  createCogSecArtifactAdmission,
  createObservingArtifactAdmission,
  type CogSecArtifactAdmissionOptions,
  type CogSecArtifactAdmissionPort,
} from '../../../core/cogsec/intake/durable-admission.js';
import { maybeCreateIntakeScreeningService } from '../../../core/cogsec/intake/screening.js';
import { createFailOpenIntakeScreeningService } from '../../../core/cogsec/intake/shadow-release.js';
import type { CogSecReceiptWriterPort } from '../../../core/cogsec/receipts/contracts.js';
import type { VisionIntakeImageScreenerPort } from '../../../core/agent/substrate-agent/vision-attachments.js';
import { GATEWAY_RPC_MAX_FRAME_BYTES } from '../../../boundary/gateway/transport-framing.js';
import type { CogSecMode } from '../../../shared/contracts/cogsec-mode.js';
import { COGSEC_INTAKE_FIREWALL_ISSUER_ID } from '../../../shared/contracts/cogsec-receipt.js';
import { settledOrAborted } from '../../../shared/utils/abort-signal.js';
import { intakeReceiptTtlMs } from '../../../system/config/intake-policy-config.js';

/** Minutes of a busy agent whose database does not answer. */
const OPEN_OBSERVATIONS = 500;
/** How long a stopping agent waits for records nobody else waits for. */
export const OBSERVATION_SHUTDOWN_GRACE_MS = 1_000;
/** The gateway answers at once in shadow; a call that takes this long gets no answer any more. */
const PICTURE_ANSWER_MS = 30_000;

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

/**
 * The first layer as every agent composition runs it. It stays in line in
 * shadow as well: it takes about a millisecond, and its labels go with the text.
 */
export function createAgentIntakeScreening(
  options: Omit<Parameters<typeof maybeCreateIntakeScreeningService>[0], 'receipts'> & {
    receiptStore?: CogSecReceiptWriterPort;
    observations: ObservationQueue | null;
  },
): ReturnType<typeof maybeCreateIntakeScreeningService> {
  const { receiptStore, observations, ...firstLayer } = options;
  const screening = maybeCreateIntakeScreeningService({
    ...firstLayer,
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
  if (screening?.globalMode !== 'shadow') return screening;
  return createFailOpenIntakeScreeningService({
    underlying: screening,
    policy: options.policy,
    actor: options.actor,
  });
}

/** The admission of skills and wiki pages. In shadow they are used at once. */
export function createAgentArtifactAdmission(
  options: CogSecArtifactAdmissionOptions & { observations: ObservationQueue | null },
): CogSecArtifactAdmissionPort {
  const { observations, ...admissionOptions } = options;
  const admission = createCogSecArtifactAdmission(admissionOptions);
  return observations ? createObservingArtifactAdmission(admission, observations) : admission;
}

/**
 * The gateway's check of pictures: those of a message and what the companion
 * sees through the world camera. In shadow its answer is known beforehand, so
 * nobody waits for it. The gateway keeps the bytes that come with the call; a
 * model request that is faster than the call carries them itself.
 */
export function createAgentPictureScreening(
  gateway: VisionIntakeImageScreenerPort,
  observations: ObservationQueue | null,
): VisionIntakeImageScreenerPort {
  if (!observations) return gateway;
  return {
    async screenImageIntake(input) {
      void observations.run('picture', async () => {
        // The connection sets no time limit, and the records behind this call wait for its end.
        const time = AbortSignal.timeout(PICTURE_ANSWER_MS);
        await settledOrAborted(gateway.screenImageIntake(input).then(() => undefined), time);
        time.throwIfAborted();
      }, input.imageBase64?.length);
      return { kind: 'screened', mode: 'shadow', flagged: false, withheld: false };
    },
  };
}
