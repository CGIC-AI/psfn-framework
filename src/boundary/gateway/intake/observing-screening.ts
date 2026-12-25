// ── Screening in global shadow: the answer first, the check beside it ──
//
// Global shadow holds nothing back, so no caller waits for a layer of the
// firewall. The text or picture is released at once under an envelope of its
// own; the unchanged check then runs beside it and reports what it finds —
// log, CogSec events, alerts — under the same envelope id. Boundary and strict
// never use this module: there the caller waits for the verdict.

import { randomUUID } from 'node:crypto';
import type { ObservationQueue } from '../../../core/cogsec/observation-queue.js';
import {
  buildIntakeTextContentRef,
  emptyL1ScanReport,
  resolveIntakeCogSecVector,
  resolveIntakeSourceRiskTier,
  type IntakeScreeningInput,
  type IntakeScreeningResult,
  type IntakeScreeningService,
} from '../../../core/cogsec/intake/screening.js';
import { resolveCogSecSurfacePosture } from '../../../shared/contracts/cogsec-mode.js';
import {
  createIntakeEnvelope,
  snapshotIntakeEnvelope,
  transitionIntakeEnvelope,
  type IntakeSourceClass,
} from '../../../shared/contracts/intake-envelope.js';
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
  // An unknown surface is a wiring fault: it must fail the caller, not only a
  // check nobody waits for.
  if (input.surface) resolveCogSecSurfacePosture(policy.surfacePostures, input.surface);
  let envelope = createIntakeEnvelope({
    ...(input.envelopeId !== undefined ? { id: input.envelopeId } : {}),
    sourceClass: input.sourceClass,
    sourceRiskTier: resolveIntakeSourceRiskTier(policy, input).tier,
    contentRef: buildIntakeTextContentRef(text, 'unpersisted'),
    origin: input.origin,
    atMs,
  });
  envelope = transitionIntakeEnvelope(envelope, {
    to: 'screened',
    actor: OBSERVER_ACTOR,
    reason: RELEASE_REASON,
    atMs,
    decision: { action: 'pass', reason: RELEASE_REASON, decidedBy: 'policy', decidedAtMs: atMs },
  });
  envelope = transitionIntakeEnvelope(envelope, {
    to: 'released',
    actor: OBSERVER_ACTOR,
    reason: RELEASE_REASON,
    atMs,
  });
  return {
    envelope,
    snapshot: snapshotIntakeEnvelope(envelope, input.subject ?? { kind: 'body' }, 'shadow'),
    report: emptyL1ScanReport(text, input.scope),
    action: 'pass',
    mode: 'shadow',
    globalMode: 'shadow',
    cogsecVector: resolveIntakeCogSecVector(input),
    observability: {
      envelopeId: envelope.id,
      sourceClass: envelope.sourceClass,
      sourceRiskTier: envelope.sourceRiskTier,
      state: envelope.state,
      action: 'pass',
      riskLabels: [],
      scores: {},
      priorVerdicts: {},
      semanticTrace: {
        l2: { status: 'not_run', reason: RELEASE_REASON },
        l3: { status: 'not_run', reason: RELEASE_REASON },
      },
    },
    effectiveText: text,
    withheld: false,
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
