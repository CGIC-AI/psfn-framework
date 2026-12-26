// ── Items that global shadow lets through without a verdict ──
//
// Global shadow holds nothing back. An item whose check has not run, or broke,
// goes on like any other and still needs the envelope that every later step
// asks for: its true source tier, the posture in force, and neither finding nor
// receipt, because nothing has been checked.

import { createComponentLogger } from '../../../shared/logger.js';
import { resolveCogSecSurfacePosture } from '../../../shared/contracts/cogsec-mode.js';
import {
  createIntakeEnvelope,
  snapshotIntakeEnvelope,
  transitionIntakeEnvelope,
} from '../../../shared/contracts/intake-envelope.js';
import { toErrorMessage } from '../../../shared/utils/errors.js';
import type { IntakePolicyConfig } from '../../../system/config/intake-policy-config.js';
import {
  buildIntakeTextContentRef,
  emptyL1ScanReport,
  resolveIntakeCogSecVector,
  resolveIntakeSourceRiskTier,
  type IntakeScreeningInput,
  type IntakeScreeningResult,
  type IntakeScreeningService,
} from './screening.js';

const log = createComponentLogger('CogSecShadowRelease');

/** The released item. Throws where the caller names no valid source or surface. */
export function releaseUnchecked(
  text: string,
  input: IntakeScreeningInput,
  policy: IntakePolicyConfig,
  release: Readonly<{ actor: string; reason: string; atMs: number }>,
): IntakeScreeningResult {
  const { actor, reason, atMs } = release;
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
    actor,
    reason,
    atMs,
    decision: { action: 'pass', reason, decidedBy: 'policy', decidedAtMs: atMs },
  });
  envelope = transitionIntakeEnvelope(envelope, { to: 'released', actor, reason, atMs });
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
        l2: { status: 'not_run', reason },
        l3: { status: 'not_run', reason },
      },
    },
    effectiveText: text,
    withheld: false,
    receiptAbsence: 'screening_incomplete',
  };
}

/**
 * The service for a composition whose callers wait for the check in shadow as
 * well: they get its verdict, and where it breaks they get the item unchecked.
 */
export function createFailOpenIntakeScreeningService(options: {
  underlying: IntakeScreeningService;
  policy: IntakePolicyConfig;
  actor: string;
}): IntakeScreeningService {
  const { underlying, policy, actor } = options;
  const release = (
    text: string,
    input: IntakeScreeningInput,
    fault: unknown,
  ): IntakeScreeningResult => {
    const message = toErrorMessage(fault);
    log.error('Intake check failed; in shadow the item goes on unchecked', {
      sourceClass: input.sourceClass,
      originRef: input.origin.ref,
      error: message,
    });
    const released = releaseUnchecked(text, input, policy, {
      actor,
      reason: 'shadow: released although the check failed',
      atMs: input.atMs ?? Date.now(),
    });
    // Whoever reads the report to keep private data back must see that nobody
    // has looked for any.
    return {
      ...released,
      report: { ...released.report, scannerErrors: [{ scannerId: 'intake_check', message }] },
    };
  };
  return {
    mode: underlying.mode,
    globalMode: underlying.globalMode,
    screeningContractDigest: input => underlying.screeningContractDigest(input),
    async screen(text, input) {
      try {
        return await underlying.screen(text, input);
      } catch (error) {
        return release(text, input, error);
      }
    },
    screenSync(text, input) {
      try {
        return underlying.screenSync(text, input);
      } catch (error) {
        return release(text, input, error);
      }
    },
  };
}
