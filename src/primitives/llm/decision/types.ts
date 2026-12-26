// Typed decision primitive contracts (epic psfn-framework-4lf3r).
//
// A decision is a narrow typed judgement over a JSON state: a yes/no
// probability (noul), one option out of N (choice), or a position on an ordered
// scale (score). The question shapes mirror the OpenRouter Decisions API
// (POST /api/alpha/decisions) so a remote backend maps across without
// translation, while the local backend answers the same questions with the
// configured background model.

import type { CorrelationMetadata, LLMWorkSpec } from '../../../shared/contracts/runtime.js';
import type { DecisionSiteId } from '../../../system/config/decision-backend-config.js';

interface NoulDecisionQuestion {
  type: 'noul';
  instructions: string;
  /** Optional guidance for what counts as yes and no. */
  criteria?: { true: string; false: string };
}

export interface ChoiceDecisionQuestion {
  type: 'choice';
  instructions: string;
  /** Option id -> description. The answer's `choice` is one of these keys. */
  criteria: Readonly<Record<string, string>>;
}

export interface ScoreDecisionQuestion {
  type: 'score';
  instructions: string;
  /** Ordered levels; index 0 is the lowest position on the scale. */
  criteria: readonly string[];
}

export type DecisionQuestion =
  | NoulDecisionQuestion
  | ChoiceDecisionQuestion
  | ScoreDecisionQuestion;

export type DecisionQuestionSet = Readonly<Record<string, DecisionQuestion>>;

interface NoulDecisionAnswer {
  type: 'noul';
  /** Probability that the answer is yes, in [0, 1]. */
  pYes: number;
}

interface ChoiceDecisionAnswer {
  type: 'choice';
  choice: string;
  probabilities?: Record<string, number>;
  confidence?: number;
}

interface ScoreDecisionAnswer {
  type: 'score';
  /** Probability-weighted position on the scale, in [0, levels - 1]. */
  score: number;
  /** Level index (as a string key) -> probability. */
  probabilities?: Record<string, number>;
  confidence?: number;
}

export type DecisionAnswer =
  | NoulDecisionAnswer
  | ChoiceDecisionAnswer
  | ScoreDecisionAnswer;

export type DecisionAnswers = Record<string, DecisionAnswer>;

/**
 * Where an answer's probabilities came from. Only `jev` and `logprob` are
 * calibrated in any sense; self-reported model numbers are recorded but must
 * not be read as calibrated probabilities.
 */
export type DecisionProbabilitySource = 'jev' | 'logprob' | 'self_report_uncalibrated';

/** `local-fallback` means the remote backend was selected but local answered. */
type DecisionBackendId = 'local' | 'jev' | 'local-fallback';

/**
 * Privacy class of a decision site. `companion_private` state goes to the local
 * backend only, whatever the configured mode. That keeps it from Jev, not from
 * the provider of the background model where that one is hosted.
 */
export type DecisionSitePrivacy = 'shareable' | 'companion_private';

export interface DecisionRequest {
  /** Stable decision-site id; its privacy class is code-owned (sites.ts). */
  siteId: DecisionSiteId;
  /** JSON state the questions are evaluated against. */
  state: Readonly<Record<string, unknown>>;
  questions: DecisionQuestionSet;
  /** Work spec for the local model call (purpose `decision`). */
  workSpec: LLMWorkSpec;
  signal?: AbortSignal;
}

type DecisionFailureReason =
  | 'invalid_output'
  | 'error'
  | 'aborted';

interface DecisionSuccess {
  ok: true;
  answers: DecisionAnswers;
  backend: DecisionBackendId;
  probabilitySource: DecisionProbabilitySource;
  latencyMs: number;
  /** Provider-reported cost in USD, when the backend reports one. */
  costUsd?: number;
  /** Model or dated snapshot that answered, when known. */
  model?: string;
}

interface DecisionFailure {
  ok: false;
  reason: DecisionFailureReason;
  backend: DecisionBackendId;
  latencyMs: number;
}

/** A decide() result. Callers apply their own safe default on failure. */
export type DecisionOutcome = DecisionSuccess | DecisionFailure;

/**
 * Content-free outcome of one decision-site call as a caller applied it
 * (d5e0p.25): `off` (site not enabled), `skipped` (enabled but not asked, e.g.
 * nothing to decide), `applied` (answered and used), `timeout` (caller budget
 * won), `error` (thrown, failed or unusable answer). `changed` says whether the
 * answer altered the caller's result. Never carries state, answers or text.
 */
export interface DecisionSiteTrace {
  outcome: 'off' | 'skipped' | 'applied' | 'timeout' | 'error';
  backend?: DecisionBackendId;
  failureReason?: DecisionFailureReason | 'thrown' | 'unusable_answer';
  latencyMs?: number;
  changed?: boolean;
}

/**
 * Content-free attribution of one remote decision, for the gateway's model
 * usage row only (psfn-framework-d5e0p.26). It is never sent to Jev.
 * `runtimeLaneClass` is the decision work spec's lane, resolved once by the
 * agent's single lane resolver.
 */
export type DecisionUsageAttribution = Partial<Pick<
  CorrelationMetadata,
  'sessionId' | 'turnId' | 'requestId' | 'channelId' | 'channelType' | 'callType' | 'chargeLane'
>> & { runtimeLaneClass?: LLMWorkSpec['lane'] };
