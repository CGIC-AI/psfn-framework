// ── Cognition Intake Firewall: gateway L2/L3 escalation port (htm9.6/htm9.7 wiring) ──
//
// The GATEWAY-SIDE implementation of the screening service's
// `IntakeEscalationPort` seam (src/core/cogsec/intake/screening.ts): it wires
// the already-built L2 fast API screener (l2-screener.ts) and L3 heavy
// escalation screener (l3-screener.ts) into the live `screen()` path. All
// ROUTING stays in the evaluators this port wraps — `evaluateL2` owns the
// per-tier escalation thresholds / mandatory tiers / fail-closed actions,
// `evaluateL3` owns the L2-verdict and mandatory-tier triggers — so policy
// knobs are honored in exactly one place.
//
// Placement: gateway process ONLY. The escalation screeners are tool-less
// pi-ai provider calls and the gateway is the secret holder; the agent process
// composes its screening service through `maybeCreateIntakeScreeningService`,
// which deliberately has no escalation option (L1-only by construction).
//
// Fail-closed contract:
// - L2 transport/schema failure → the tier's `failClosedActionByTier`:
//   'quarantine' returns a forced-quarantine decision (the screening service
//   holds the item through its normal envelope + quarantine machinery);
//   'l1_labels_only' records the failure on the envelope (never swallowed)
//   and lets the deterministic L1/L1.5 decision stand.
// - Anything that reaches an EXECUTED L3 outcome (screened or failed_closed)
//   goes through `applyL3ScreeningOutcome` — the htm9.7 hard rule: one
//   envelope in 'quarantined'/'released_sanitized', one CogSecEvent, and a
//   quarantine hold for flagged/failed items. A failed CogSecEvent write or
//   quarantine hold THROWS out of this port; the screening service catches
//   that and quarantines (an unauditable L3 result is never delivered).

import type { IntakeScreenerUsageLedger } from './screener-usage.js';
import { DECISION_SIGNAL_REASON_PREFIX, type L2DecisionSignal } from './l2-decision-signal.js';
import { performance } from 'node:perf_hooks';

import type {
  IntakeEscalationContribution,
  IntakeEscalationDecision,
  IntakeEscalationPort,
  IntakeEscalationRequest,
  IntakeSemanticScreeningTrace,
  IntakeScreeningServiceOptions,
} from '../../../core/cogsec/intake/screening.js';
import type { IntakeQuarantineHoldPort } from '../../../core/cogsec/intake/quarantine-store.js';
import { INTAKE_QUARANTINE_RISK_LABELS } from '../../../core/cogsec/intake/risk-label-families.js';
import { COGSEC_EVIDENCE_FIELD_MAX_CHARS } from '../../../core/cogsec/intake/screening-envelope-policy.js';
import type { IntakeRiskLabel } from '../../../shared/contracts/intake-envelope.js';
import type { CogSecEventStore } from '../../../core/cogsec/events.js';
import {
  l3EscalationConfidenceThresholdForTier,
  type IntakePolicyConfig,
} from '../../../system/config/intake-policy-config.js';
import type {
  ScreenerBackend,
  ScreenerModel,
  ScreenerProviderRejectedEvent,
  ScreenerTestCompletion,
} from './screener-transport.js';
import {
  evaluateL2,
  l2ScreeningContribution,
} from './l2-screener.js';
import { applyL3ScreeningOutcome, evaluateL3 } from './l3-screener.js';

/** Extracted-field key recording a fail-closed L2 screener error on the envelope. */
export const L2_SCREENER_ERROR_FIELD = 'l2_error';

export interface GatewayIntakeEscalationDeps {
  policy: IntakePolicyConfig;
  /**
   * The current screener models, read per escalation so a models.json reload
   * applies without a restart: L2 is the canonical background-purpose model,
   * L3 the reasoning (+ optional background) purpose models.
   */
  models: () => { l2: ScreenerModel; l3: readonly ScreenerModel[] };
  /** Gateway-owned pi-ai runtime and credential resolver (never logged). */
  backend: ScreenerBackend;
  /** Durable quarantine store (htm9.11) for the L3 hard-rule hold. */
  quarantine?: IntakeQuarantineHoldPort;
  /** Every L3 invocation writes an auditable CogSecEvent through this port. */
  cogSecEvents: Pick<CogSecEventStore, 'createEvent' | 'untilWritable'>;
  /** Acting principal for L3 envelope transitions. Default 'gateway:intake-l3'. */
  actor?: string;
  /** Test seam; production uses the global fetch. */
  testCompletion?: ScreenerTestCompletion;
  /** Structural operator-alert telemetry; never carries screened content. */
  onFailClosed?: IntakeScreeningServiceOptions['onFailClosed'];
  /**
   * Screener-misconfiguration signal (psfn-framework-mlhn3): the provider
   * refused the screener's request parameters, which is an operator condition
   * rather than a property of the screened item. Content-free; the per-envelope
   * fail-closed handling above is unaffected.
   */
  onScreenerProviderRejected?: (event: ScreenerProviderRejectedEvent) => void;
  /** Remote intake.l2 decision site (epic 4lf3r): the L2 verdict in jev mode (vc7vh). */
  decisionSignal?: L2DecisionSignal;
  /** Usage ledger for L2/L3 provider dispatches (1fyyi). */
  usageLedger?: IntakeScreenerUsageLedger;
}

function mergeContributions(
  prior: IntakeEscalationContribution,
  l2: IntakeEscalationContribution | undefined,
): IntakeEscalationContribution {
  if (!l2) return prior;
  return {
    riskLabels: [...new Set([...prior.riskLabels, ...l2.riskLabels])],
    scores: { ...prior.scores, ...l2.scores },
    extractedFields: { ...prior.extractedFields, ...l2.extractedFields },
  };
}

function l2Trace(
  outcome: Awaited<ReturnType<typeof evaluateL2>>,
  policy: IntakePolicyConfig,
  tier: IntakeEscalationRequest['sourceRiskTier'],
): IntakeSemanticScreeningTrace['l2'] {
  switch (outcome.kind) {
    case 'skipped':
      return { status: 'not_run', reason: outcome.reason };
    case 'classified':
      return { status: 'clear', reason: 'L2 ran and did not trigger L3' };
    case 'escalate_l3': {
      const verdictFlagged = outcome.reason.startsWith(DECISION_SIGNAL_REASON_PREFIX)
        || outcome.classification.labels.some(
          label => INTAKE_QUARANTINE_RISK_LABELS.includes(label),
        ) || outcome.classification.injectionConfidence
        >= l3EscalationConfidenceThresholdForTier(policy, tier);
      return {
        status: verdictFlagged ? 'flagged' : 'clear',
        reason: outcome.reason,
      };
    }
    case 'failed_closed':
      return { status: 'failed_closed', reason: `L2 failed closed to ${outcome.action} (${outcome.cause})` };
  }
}

function l3Trace(
  outcome: Awaited<ReturnType<typeof evaluateL3>>,
): IntakeSemanticScreeningTrace['l3'] {
  switch (outcome.kind) {
    case 'skipped':
      return { status: 'not_run', reason: outcome.reason };
    case 'screened':
      return {
        status: outcome.aggregate.flagged ? 'flagged' : 'clear',
        reason: outcome.escalationReason,
      };
    case 'failed_closed':
      return { status: 'failed_closed', reason: outcome.escalationReason };
  }
}

/**
 * Builds the gateway escalation port. Below-threshold, non-mandatory items
 * make ZERO API calls here: `evaluateL2` and `evaluateL3` both check their
 * routing triggers before any transport call, so the trusted-tier fast path
 * pays no escalation latency.
 */
export function createGatewayIntakeEscalationPort(
  deps: GatewayIntakeEscalationDeps,
): IntakeEscalationPort {
  async function escalate(request: IntakeEscalationRequest): Promise<IntakeEscalationDecision> {
    const context = {
      sourceClass: request.sourceClass,
      // The source-list ADJUSTED tier (htm9.13): every escalation threshold,
      // mandatory-tier rule, and fail-closed action routes on this.
      sourceRiskTier: request.sourceRiskTier,
    };

    const l2StartedAt = performance.now();
    let l2Outcome: Awaited<ReturnType<typeof evaluateL2>>;
    try {
      l2Outcome = await evaluateL2({
        text: request.text,
        context,
        priorScore: request.priorScore,
        config: deps.policy,
        model: deps.models().l2,
        backend: deps.backend,
        ...(deps.testCompletion ? { testCompletion: deps.testCompletion } : {}),
        ...(deps.onScreenerProviderRejected
          ? { onProviderRejected: deps.onScreenerProviderRejected }
          : {}),
        ...(deps.decisionSignal ? { decisionSignal: deps.decisionSignal } : {}),
        ...(deps.usageLedger ? { usageLedger: deps.usageLedger } : {}),
      });
    } catch (error) {
      request.emitTiming?.('l2', 'observed', Math.max(0, performance.now() - l2StartedAt));
      request.emitTiming?.('l3', 'not_run');
      throw error;
    }
    if (l2Outcome.kind === 'skipped') {
      request.emitTiming?.('l2', 'not_run');
    } else {
      request.emitTiming?.('l2', 'observed', Math.max(0, performance.now() - l2StartedAt));
    }

    let l2ForL3: { labels: readonly IntakeRiskLabel[]; injectionConfidence: number } | undefined;
    // An `escalate_l3` outcome is binding: L3 runs on L2's reason, including
    // the intake.l2 decision-site threshold that the L3 tier policy cannot see.
    const l2EscalationReason = l2Outcome.kind === 'escalate_l3' ? l2Outcome.reason : undefined;
    let l2Contribution: IntakeEscalationContribution | undefined;
    if (l2Outcome.kind === 'failed_closed') {
      if (l2Outcome.action === 'quarantine') {
        // High-risk tier: an unscreenable item is held, never passed.
        request.emitTiming?.('l3', 'not_run');
        return {
          kind: 'quarantine',
          reason: `l2-fail-closed:${l2Outcome.error}`,
          trace: {
            l2: l2Trace(l2Outcome, deps.policy, request.sourceRiskTier),
            l3: { status: 'not_run', reason: 'L2 fail-closed quarantine is terminal' },
          },
          contribution: {
            riskLabels: [],
            scores: {},
            extractedFields: {
              [L2_SCREENER_ERROR_FIELD]: l2Outcome.error.slice(0, COGSEC_EVIDENCE_FIELD_MAX_CHARS),
            },
          },
        };
      }
      // 'l1_labels_only' (trusted tiers): the L2 verdict is dropped, the
      // failure is recorded on the envelope (visible, never swallowed), and
      // mandatory-tier L3 routing below is still consulted.
      l2Contribution = {
        riskLabels: [],
        scores: {},
        extractedFields: {
          [L2_SCREENER_ERROR_FIELD]: l2Outcome.error.slice(0, COGSEC_EVIDENCE_FIELD_MAX_CHARS),
        },
      };
    } else if (l2Outcome.kind === 'classified' || l2Outcome.kind === 'escalate_l3') {
      l2ForL3 = {
        labels: l2Outcome.classification.labels,
        injectionConfidence: l2Outcome.classification.injectionConfidence,
      };
      l2Contribution = l2ScreeningContribution(l2Outcome.classification);
    }
    // kind 'skipped': below threshold and not mandatory — no L2 verdict.

    // evaluateL3 owns the escalation trigger (L2 flag, L2 confidence at/above
    // the tier threshold, or an L3-mandatory tier). It returns 'skipped' with
    // zero API calls when nothing triggers — including after a skipped or
    // failed L2, where only the mandatory-tier route can still escalate.
    const l3StartedAt = performance.now();
    let l3Outcome: Awaited<ReturnType<typeof evaluateL3>>;
    try {
      l3Outcome = await evaluateL3({
        text: request.text,
        context,
        ...(l2ForL3 ? { l2: l2ForL3 } : {}),
        ...(l2EscalationReason !== undefined ? { l2EscalationReason } : {}),
        config: deps.policy,
        models: deps.models().l3,
        backend: deps.backend,
        ...(deps.testCompletion ? { testCompletion: deps.testCompletion } : {}),
        ...(deps.onScreenerProviderRejected
          ? { onProviderRejected: deps.onScreenerProviderRejected }
          : {}),
        ...(deps.usageLedger ? { usageLedger: deps.usageLedger } : {}),
      });
    } catch (error) {
      request.emitTiming?.('l3', 'observed', Math.max(0, performance.now() - l3StartedAt));
      throw error;
    }
    if (l3Outcome.kind === 'skipped') {
      request.emitTiming?.('l3', 'not_run');
    } else {
      request.emitTiming?.('l3', 'observed', Math.max(0, performance.now() - l3StartedAt));
    }

    if (l3Outcome.kind === 'skipped') {
      if (l2Contribution) {
        return {
          kind: 'contribution',
          contribution: l2Contribution,
          trace: {
            l2: l2Trace(l2Outcome, deps.policy, request.sourceRiskTier),
            l3: l3Trace(l3Outcome),
          },
        };
      }
      return {
        kind: 'skipped',
        reason: `l2 ${l2Outcome.kind}; l3 ${l3Outcome.reason}`,
        trace: {
          l2: l2Trace(l2Outcome, deps.policy, request.sourceRiskTier),
          l3: l3Trace(l3Outcome),
        },
      };
    }

    // ── htm9.7 hard rule: an EXECUTED L3 outcome (screened or failed_closed)
    // becomes one envelope + one CogSecEvent + a quarantine hold when held.
    // Throws (caught by the screening service, which quarantines) when the
    // CogSecEvent write or the quarantine hold fails.
    await deps.cogSecEvents.untilWritable();
    const result = applyL3ScreeningOutcome({
      ...(request.envelopeId !== undefined ? { envelopeId: request.envelopeId } : {}),
      text: request.text,
      sourceClass: request.sourceClass,
      origin: request.origin,
      sourceChannelId: request.sourceChannelId ?? `intake:${request.sourceClass}`,
      outcome: l3Outcome,
      config: deps.policy,
      cogSecEvents: deps.cogSecEvents,
      ...(deps.quarantine ? { quarantine: deps.quarantine } : {}),
      ...(request.canonicalContactId !== undefined
        ? { canonicalContactId: request.canonicalContactId }
        : {}),
      ...(deps.actor ? { actor: deps.actor } : {}),
      ...(request.subject ? { subject: request.subject } : {}),
      // hrmrq.54: register the item's on-disk artifacts on the L3 hold so the
      // quarantined-artifact read gate covers L2/L3-only quarantines too.
      ...(request.artifactPaths !== undefined && request.artifactPaths.length > 0
        ? { artifactPaths: request.artifactPaths }
        : {}),
      sourceRiskTier: request.sourceRiskTier,
      ...(request.enforcementPosture
        ? { enforcementPosture: request.enforcementPosture }
        : {}),
      priorContribution: mergeContributions(request.priorContribution, l2Contribution),
      atMs: request.atMs,
    });
    if (l3Outcome.kind === 'failed_closed') {
      deps.onFailClosed?.({
        stage: 'l3',
        sourceClass: request.sourceClass,
        error: l3Outcome.error,
        timestamp: request.atMs,
      });
    }
    return {
      kind: 'final',
      trace: {
        l2: l2Trace(l2Outcome, deps.policy, request.sourceRiskTier),
        l3: l3Trace(l3Outcome),
      },
      result: {
        envelope: result.envelope,
        snapshot: result.snapshot,
        action: result.action,
        mode: result.mode,
        effectiveText: result.effectiveText,
        withheld: result.withheld,
        cogSecCaseId: result.cogSecCaseId,
      },
    };
  }

  return { escalate };
}
