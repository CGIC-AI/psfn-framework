// ── Screening in global shadow: the answer first, the check beside it ──
//
// Global shadow holds nothing back, so no caller waits for a layer of the
// firewall. The text or picture is released at once under an envelope of its
// own; the unchanged check then runs beside it and reports what it finds —
// log, CogSec events, alerts — under the same envelope id. Boundary and strict
// never use this module: there the caller waits for the verdict.

import { randomUUID } from 'node:crypto';
import type { ObservationQueue } from '../../../core/cogsec/observation-queue.js';
import type {
  IntakeScreeningInput,
  IntakeScreeningResult,
  IntakeScreeningService,
} from '../../../core/cogsec/intake/screening.js';
import { releaseUnchecked } from '../../../core/cogsec/intake/shadow-release.js';
import type { IntakeSourceClass } from '../../../shared/contracts/intake-envelope.js';
import type { IntakePolicyConfig } from '../../../system/config/intake-policy-config.js';
import type { GatewayVisionIntakeScreener } from './compose-screening.js';

const OBSERVER_ACTOR = 'gateway:intake-observation';
const RELEASE_REASON = 'shadow: released before screening; the check runs beside it';

/** Observations of one companion, named by the source class they check. */
export type IntakeObservationQueue = ObservationQueue<IntakeSourceClass>;

function releaseBeforeScreening(
  text: string,
  input: IntakeScreeningInput,
  policy: IntakePolicyConfig,
  atMs: number,
): IntakeScreeningResult {
  return {
    ...releaseUnchecked(text, input, policy, { actor: OBSERVER_ACTOR, reason: RELEASE_REASON, atMs }),
    // Nothing has been scanned yet, so this release must never earn a receipt.
    postEscalation: 'pending',
    receiptAbsence: 'deep_screening_pending',
  };
}

export function createObservingIntakeScreeningService(options: {
  /** The companion's complete screening service. */
  underlying: IntakeScreeningService;
  observations: IntakeObservationQueue;
  policy: IntakePolicyConfig;
  now?: () => number;
}): IntakeScreeningService {
  const { underlying, observations, policy } = options;
  const now = options.now ?? Date.now;
  return {
    mode: underlying.mode,
    globalMode: underlying.globalMode,
    screeningContractDigest: input => underlying.screeningContractDigest(input),
    async screen(text, input) {
      const released = releaseBeforeScreening(text, input, policy, input.atMs ?? now());
      const { id: envelopeId, createdAtMs: atMs, contentRef } = released.envelope;
      return {
        ...released,
        observation: observations.run(
          input.sourceClass,
          () => underlying.screen(text, {
            ...input,
            envelopeId,
            atMs,
            ...(input.timing ? { timing: { ...input.timing, besideTurn: true } } : {}),
          }),
          contentRef.sizeBytes,
          envelopeId,
        ),
      };
    },
    screenSync: (text, input) => underlying.screenSync(text, input),
  };
}

export function createObservingVisionIntakeScreener(
  underlying: GatewayVisionIntakeScreener,
  observations: IntakeObservationQueue,
): GatewayVisionIntakeScreener {
  return {
    async screenImage(request) {
      const envelopeId = randomUUID();
      void observations.run(
        'image_ocr',
        () => underlying.screenImage({ ...request, envelopeId }),
        request.image.dataBase64?.length ?? 0,
        envelopeId,
      );
      return {
        kind: 'screened',
        mode: 'shadow',
        flagged: false,
        withheld: false,
        reason: RELEASE_REASON,
        envelopeId,
        action: 'pass',
        riskLabels: [],
      };
    },
  };
}
