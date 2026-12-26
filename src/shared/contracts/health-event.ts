// ── Runtime health-event envelope (bead psfn-framework-7qeo1.24.1) ──
//
// S12B builds a first-party causal observability plane. The runtime already
// emits plenty of operational signal — EventBus telemetry, subsystem lane
// health rings, background-work counters, operator-alert sink state — but each
// carries its own shape, so nothing downstream can join a Postgres connection
// storm, a stalled scheduler task, and a repeated background-work failure into
// one incident.
//
// This module owns THE shape every operational signal is projected into before
// it reaches the persisted health stream or a detector. Its defining property
// is that it is CONTENT-FREE by construction, not by convention:
//
//   * Every string-typed field is drawn from a closed vocabulary declared here
//     (`code`, `severity`, `component`, `process`, `owner.kind`) or is a
//     structurally constrained identifier (RFC-4122 UUID, or lowercase SHA-256
//     hex). There is no free-text field at all — no message, no error text, no
//     detail, no path, no label.
//   * Structured evidence is a bounded map from an ENUMERATED key to a finite
//     number or a boolean. A string can never be an evidence value, so no
//     caller can smuggle a rendered error through it.
//   * A specific runtime subject (a task id, a job kind, a session id) is
//     carried only as `provenance.subjectHash` — a SHA-256 digest produced by
//     {@link hashHealthEventSubject}. Detectors can still group by subject; the
//     stream never learns the identifier.
//
// Ownership is explicit: an event belongs to the system as a whole or to
// exactly one companion, so a fleet deployment never mixes tenancy in an
// incident.
//
// Two entry points, deliberately split:
//   * {@link createHealthEvent} is the emitter seam. The compiler enforces the
//     closed vocabularies, so an emitter inside a catch block cannot mask the
//     original failure with a validation throw for a field the type system
//     already proved.
//   * {@link validateHealthEvent} is the untrusted-boundary seam (persistence
//     read-back, RPC, a future detector fed from another process). It fails
//     closed on unknown keys, unknown vocabulary members, and malformed ids.
//
// Non-goals: raw application logs, conversation content, alert delivery, and
// detection policy. Detectors (children .2-.4) consume this envelope; alert
// delivery (child .5) consumes their output.

import { createHash, randomUUID } from 'node:crypto';
import { isRecord } from '../utils/types.js';
import { createCompanionId, parseCompanionId, type CompanionId } from '../routing/companion-id.js';
import type { CorrelationMetadata } from './runtime-base.js';

/** Which runtime process observed the condition. */
const HEALTH_EVENT_PROCESSES = [
  'gateway',
  'agent',
  'operator',
] as const;

export type HealthEventProcess = typeof HEALTH_EVENT_PROCESSES[number];

function isHealthEventProcess(value: unknown): value is HealthEventProcess {
  return typeof value === 'string'
    && (HEALTH_EVENT_PROCESSES as readonly string[]).includes(value);
}

/**
 * Which subsystem the condition belongs to. Closed on purpose: a detector
 * groups by component, and an open string would be the first place free text
 * leaked into the stream.
 *
 * This and the sibling vocabularies below stay module-local until a consumer
 * outside this contract actually needs them: the dead-export gate is
 * reduction-only, so a detector child exports what it imports rather than the
 * envelope publishing names nothing reads.
 */
const HEALTH_EVENT_COMPONENTS = [
  'operator_alerting',
  'background_work',
  'scheduler',
  'persistence',
  'memory',
  'automata',
  'cogsec', // psfn-framework-mlhn3
  'channels', // psfn-framework-6cs5j
  'decision', // psfn-framework-na1r9
  'llm', // psfn-framework-6lkdw
  'model_pricing', // psfn-framework-lomm1
] as const;

export type HealthEventComponent = typeof HEALTH_EVENT_COMPONENTS[number];

function isHealthEventComponent(value: unknown): value is HealthEventComponent {
  return typeof value === 'string'
    && (HEALTH_EVENT_COMPONENTS as readonly string[]).includes(value);
}

/**
 * The enumerated condition. This is the ONLY carrier of "what happened"; an
 * emitter that needs to say something new adds a code here rather than a
 * sentence anywhere.
 */
const HEALTH_EVENT_CODES = [
  /** Operator alerting resolved zero configured sinks; alerts cannot leave. */
  'operator_alert_sinks_unconfigured',
  /**
   * An operator alert was sent and at least one configured sink failed or timed
   * out (psfn-framework-ik47b.6). The one person who should have been told was
   * not, so it has to be readable without the alert. Evidence says how many of
   * the configured sinks failed; the alert and the error stay in the gateway log.
   */
  'operator_alert_delivery_failed', // psfn-framework-ik47b.6
  /** A background-work job reached its terminal failed state. */
  'background_work_job_failed',
  /**
   * A background-work job kept losing its model call to foreground work past
   * its owner-file preemption bound (psfn-framework-22ovy): each further
   * preemption now consumes an attempt instead of re-dispatching for free.
   * Grouped by a digest of the job KIND, so a lane in a preemption loop becomes
   * one episode in the background-failure detector.
   */
  'background_work_preemption_bounded', // psfn-framework-22ovy
  /** A registered scheduler task threw out of its handler. */
  'scheduler_task_failed',
  /**
   * One bounded observation of a PostgreSQL pool authority above its
   * owner-file pressure thresholds. Emitted only while the sample is
   * unhealthy: a healthy pool contributes nothing to the stream, so a
   * detector counting these is counting real pressure, not traffic.
   */
  'postgres_pool_pressure_sampled',
  /** Sustained PostgreSQL pool saturation/queueing became one open incident. */
  'postgres_pool_pressure_opened',
  /** That incident's pool authority returned to healthy samples. */
  'postgres_pool_pressure_closed',
  /**
   * One memory/wiki context-refresh lane failed a refresh. Grouped by a digest
   * of the LANE, so repeated failures of the same lane accumulate into one
   * episode rather than one incident per channel.
   */
  'memory_refresh_failed',
  /**
   * A turn's durable CogSec custody snapshot could not be written, or the
   * stored snapshot disagreed with this turn's fold (psfn-framework-ccgdz.1).
   * The turn is never failed for it, so without this the loss is visible only
   * in a log line; grouped by a digest of the FAILURE MODE so a store that is
   * down accumulates into one episode rather than one incident per turn.
   */
  'custody_snapshot_write_failed',
  /** One lane failed repeatedly inside its owner-file window. */
  'background_work_failures_opened',
  /** That lane stopped failing for a full window. */
  'background_work_failures_closed',
  /**
   * One automata run or scheduler task started and reached no terminal state
   * inside its owner-file budget. Grouped by a digest of the RUN or TASK, so a
   * stuck job is one incident rather than one per detector cycle.
   */
  'stuck_runtime_job_opened',
  /** That run or task finished, was cancelled, or left the retained view. */
  'stuck_runtime_job_closed',
  /**
   * The durable human escalation ledger holds at least as many OPEN rows for
   * one kind as its owner-file cap allows (psfn-framework-yu03d). Open rows are
   * structurally un-evictable — a condition a human has not answered is never
   * deleted to make room — so the only honest response to the cap is to say so.
   * Evidence carries counts and the cap, never a kind name or a dedupe key.
   */
  'human_escalation_ledger_saturated',
  /**
   * An intake screener provider REFUSED the screener's own request parameters
   * (psfn-framework-mlhn3): a 4xx that names a request/configuration problem
   * rather than weather, e.g. a model that fixes sampling temperature and
   * rejects the parameter outright.
   *
   * The per-envelope posture is unchanged and still fails closed — an
   * unscreenable item is held, never passed. This code exists because that
   * posture is silent in the wrong way: a standing misconfiguration rejects
   * EVERY envelope, and quarantining each one individually reports a stream of
   * hostile content where the truth is one broken model card. Grouped by a
   * digest of the screener TIER and MODEL, so one misconfigured model is one
   * episode rather than one incident per envelope. Evidence carries the HTTP
   * status; the provider's message never leaves the gateway log.
   */
  'intake_screener_provider_rejected_request', // psfn-framework-mlhn3
  /**
   * A replaying automata terminal handoff recomputed a terminal that disagrees
   * with the durable Bus finding (psfn-framework-8n40k's convergence path). The
   * durable finding still wins, so nothing is lost — but a run whose re-run
   * reaches a DIFFERENT conclusion is a settle-determinism fault, and until now
   * it was visible only as a WARN log line. Grouped by a digest of the HANDOFF
   * KIND, never of the run or class, so repeated divergences accumulate into one
   * episode rather than one incident per crashed run.
   */
  'terminal_handoff_replay_diverged', // psfn-framework-zu8d2
  /**
   * The Automata Bus index-lag drain gave up on findings that failed their
   * owner-file attempt cap (GitHub #700). They stay in the ledger and in the
   * pending count, but are not searchable by meaning until an operator
   * reindex. Emitted when the set of exhausted findings changes, never per
   * drain pass; evidence `failureCount` is how many there are.
   */
  'automata_bus_index_retry_exhausted',
  /**
   * A durable store the runtime writes its own observability into refused a
   * write (bead psfn-framework-2xt9c). Grouped by a digest of the RELATION, so
   * a store that is unwritable is one condition rather than one event per lost
   * observation. Its reporters limit themselves (the health stream speaks once
   * per process, the model usage ledger at most once a minute): the failing
   * store is often the one this event would be persisted into, so the report
   * cannot trust the write it just lost.
   * Evidence-free — the digest is the whole subject.
   */
  'shared_store_write_failed', // psfn-framework-2xt9c
  /**
   * One channel surface (a built-in adapter or a plugin-host instance) failed
   * to start, stop, or run, and was contained to itself (bead
   * psfn-framework-6cs5j). Grouped by a digest of the SURFACE id, so a channel
   * that keeps failing its bounded retries accumulates into one episode in the
   * background-failure detector rather than one incident per attempt. The
   * error text stays in the gateway log.
   */
  'channel_surface_failed', // psfn-framework-6cs5j
  /**
   * A channel surface refused to run and will not be retried: its own
   * admission rejected it (missing credential, invalid wiring, failed init), a
   * start error was not retryable, or its retry budget is spent. Every other
   * channel and the gateway keep running; this is the standing incident that
   * tells an operator the channel is down.
   */
  'channel_surface_disabled', // psfn-framework-6cs5j
  /**
   * One unit of a durable memory pipeline (an episode-synthesis session, a
   * group-memory extraction range) failed and its failure was recorded with a
   * bounded retry (psfn-framework-d5e0p.3 / d5e0p.15). Grouped by a digest of
   * the PIPELINE, so a pipeline that keeps failing accumulates into one episode
   * in the background-failure detector. The failure text stays on the durable
   * workset/watermark record and in the agent log.
   */
  'memory_pipeline_failed', // psfn-framework-d5e0p.3
  /**
   * That unit exhausted its owner-file attempt cap and was quarantined: it no
   * longer retries on its own, its unprocessed source is kept, and it waits for
   * newer activity or an operator release. A standalone incident keyed per
   * unit, so each quarantined session or channel range is one incident.
   */
  'memory_pipeline_quarantined', // psfn-framework-d5e0p.3
  /**
   * The remote decision backend refused a call because the owning companion's
   * Jev spend for the current UTC day, plus the call's worst-case price, would
   * cross the owner-file `decisionBackend.jev.dailyBudgetUsd` ceiling (bead
   * psfn-framework-na1r9). The site goes on without Jev, so nothing fails; this
   * is the signal that remote decisions are off until the day rolls over. Reported
   * once per companion per UTC day by the emitting gateway. Evidence carries the
   * spend and the ceiling in USD.
   */
  'decision_budget_exceeded', // psfn-framework-na1r9
  /**
   * A model provider refused a routed slot's CREDENTIAL (psfn-framework-6lkdw):
   * a 401, or a 403 that is not a per-request moderation refusal. Routing has
   * already demoted the slot so callers stop rediscovering the dead key; this
   * is one system-owned observation per refusal, grouped by a digest of the
   * PROVIDER AND MODEL, so the background-failure detector turns a key that
   * stays dead into one episode that closes after the key is fixed. Evidence
   * carries the HTTP status only; the provider message and the key never
   * leave the gateway.
   */
  'model_provider_credential_rejected', // psfn-framework-6lkdw
  /**
   * One model slot's upstream price could not be read from the provider
   * catalogue on a scheduled refresh (psfn-framework-lomm1): the catalogue was
   * unreachable, or it does not list the model, its upstream provider, or one
   * unambiguous price. Grouped by a digest of the SLOT KEY, so a slot that keeps
   * failing is one episode; the failure kind stays in the gateway log.
   */
  'model_price_refresh_failed', // psfn-framework-lomm1
  /**
   * One enabled model slot has no usable price (psfn-framework-lomm1): no
   * catalogue price fresh enough to use and no owner price in models.json. Its
   * calls book as unknown cost, and an enforced budget refuses them. Evidence
   * `priceStale` says whether an older catalogue price exists. Grouped by a
   * digest of the SLOT KEY.
   */
  'model_price_unknown', // psfn-framework-lomm1
] as const;

export type HealthEventCode = typeof HEALTH_EVENT_CODES[number];

function isHealthEventCode(value: unknown): value is HealthEventCode {
  return typeof value === 'string'
    && (HEALTH_EVENT_CODES as readonly string[]).includes(value);
}

/**
 * Incident families (beads psfn-framework-7qeo1.24.2-.4).
 *
 * A detector never emits a lone "something is wrong" row. It opens an EPISODE:
 * one `opened` event carrying a fresh `correlationId`, further `opened` events
 * on the same `correlationId` with a rising `occurrenceCount` while the
 * condition persists, and exactly one `closed` event when it recovers. This
 * table is the only place that pairing is declared, so the ledger that rebuilds
 * open episodes from the persisted stream, the detector that opens them, and
 * the alert delivery that consumes them (child .5) cannot drift apart.
 *
 * The `opened` code is deliberately reused for the occurrence updates rather
 * than a third "still open" code: an incident is identified by its
 * `correlationId`, so a consumer deduplicates on that and never has to know
 * whether a row was the first observation or the fortieth.
 */
const HEALTH_INCIDENT_FAMILY_CODES = {
  postgres_pool_pressure: {
    opened: 'postgres_pool_pressure_opened',
    closed: 'postgres_pool_pressure_closed',
  },
  background_work_failures: {
    opened: 'background_work_failures_opened',
    closed: 'background_work_failures_closed',
  },
  stuck_runtime_job: {
    opened: 'stuck_runtime_job_opened',
    closed: 'stuck_runtime_job_closed',
  },
} as const satisfies Readonly<Record<string, { opened: HealthEventCode; closed: HealthEventCode }>>;

/** The condition an episode is about. One detector owns one family. */
export type HealthIncidentFamily = keyof typeof HEALTH_INCIDENT_FAMILY_CODES;

/** Whether an episode row opened (or extended) an incident, or closed it. */
export type HealthIncidentPhase = 'opened' | 'closed';

/** The `opened`/`closed` code pair a detector emits for its family. */
export function healthIncidentCodes(
  family: HealthIncidentFamily,
): { opened: HealthEventCode; closed: HealthEventCode } {
  return HEALTH_INCIDENT_FAMILY_CODES[family];
}

/**
 * Read seam for every consumer of the persisted stream: classify a stored code
 * back into its family and phase. A code that is an ordinary observation rather
 * than an episode boundary returns null, which is how the ledger tells a
 * `postgres_pool_pressure_sampled` row from the incident it contributed to.
 */
export function resolveHealthIncidentPhase(
  code: HealthEventCode,
): { family: HealthIncidentFamily; phase: HealthIncidentPhase } | null {
  for (const [family, codes] of Object.entries(HEALTH_INCIDENT_FAMILY_CODES)) {
    if (codes.opened === code) {
      return { family: family as HealthIncidentFamily, phase: 'opened' };
    }
    if (codes.closed === code) {
      return { family: family as HealthIncidentFamily, phase: 'closed' };
    }
  }
  return null;
}

/** Ordered least to most severe, so a detector can take a maximum. */
const HEALTH_EVENT_SEVERITIES = [
  'info',
  'warning',
  'degraded',
  'critical',
] as const;

export type HealthEventSeverity = typeof HEALTH_EVENT_SEVERITIES[number];

function isHealthEventSeverity(value: unknown): value is HealthEventSeverity {
  return typeof value === 'string'
    && (HEALTH_EVENT_SEVERITIES as readonly string[]).includes(value);
}

/**
 * Who the condition belongs to. `system` is the whole runtime (a shared pool, a
 * missing operator sink); `companion` binds the event to exactly one tenant so
 * a fleet incident never mixes companions.
 */
export type HealthEventOwner =
  | { kind: 'system' }
  | { kind: 'companion'; companionId: CompanionId };

/**
 * Enumerated structured-evidence keys. Values are numbers or booleans only —
 * see the module header. Detector children extend this list; they do not
 * extend the value type.
 */
const HEALTH_EVENT_EVIDENCE_KEYS = [
  'activeConnections',
  'attemptCount',
  'configuredSinkCount',
  'deferCount', // psfn-framework-22ovy
  'durationMs',
  'elapsedMs',
  'failureCount',
  'jobAgeMs',
  'openRowCap',
  'openRowCount',
  'poolCapacity',
  'queueDepth',
  'sampleCount',
  'saturationPercent',
  'terminal',
  'waitingRequests',
  'windowMs',
  'httpStatus', // psfn-framework-mlhn3
  'spentUsd', // psfn-framework-na1r9
  'limitUsd', // psfn-framework-na1r9
  'priceStale', // psfn-framework-lomm1
] as const;

type HealthEventEvidenceKey = typeof HEALTH_EVENT_EVIDENCE_KEYS[number];

function isHealthEventEvidenceKey(value: unknown): value is HealthEventEvidenceKey {
  return typeof value === 'string'
    && (HEALTH_EVENT_EVIDENCE_KEYS as readonly string[]).includes(value);
}

export type HealthEventEvidence = Partial<Record<HealthEventEvidenceKey, number | boolean>>;

/**
 * Where the observation came from. `observerId` identifies the emitting process
 * instance, so a detector can tell "one process failing repeatedly" from "every
 * process failing once". `subjectHash` is the opaque per-subject grouping key
 * described in the module header.
 */
export interface HealthEventProvenance {
  process: HealthEventProcess;
  component: HealthEventComponent;
  observerId: string;
  subjectHash?: string;
}

/**
 * One content-free operational observation.
 *
 * `correlationId` groups every event belonging to one incident; `causationId`
 * names the exact `eventId` this observation was caused by, so a detector can
 * rebuild a causal chain rather than a flat list. `occurrenceCount` lets an
 * emitter coalesce a burst into one row: `firstObservedAtMs` and
 * `lastObservedAtMs` then bound the burst, and `recordedAtMs` is when the
 * envelope itself was minted.
 */
export interface HealthEvent {
  schemaVersion: 1;
  eventId: string;
  correlationId: string;
  causationId?: string;
  owner: HealthEventOwner;
  severity: HealthEventSeverity;
  code: HealthEventCode;
  provenance: HealthEventProvenance;
  occurrenceCount: number;
  firstObservedAtMs: number;
  lastObservedAtMs: number;
  recordedAtMs: number;
  evidence: HealthEventEvidence;
}

// ── Structural bounds ──
//
// Schema-shape limits that keep an untrusted row from becoming unbounded. They
// are not operator-tunable policy: changing one changes the wire contract, so
// they stay code-owned next to the schema they define. The operator-owned
// bound on this subsystem is the stream's row cap, in settings.json.

const HEALTH_EVENT_SCHEMA_VERSION = 1;
const MAX_EVIDENCE_ENTRIES = 16;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;

/**
 * Identity of THIS process instance, minted once per boot. Every emitter in the
 * process stamps the same value, which is what lets a detector separate one
 * sick process from a fleet-wide fault. It is a bare UUID: content-free, and it
 * deliberately does not survive a restart.
 */
const PROCESS_OBSERVER_ID = randomUUID();

export function processObserverId(): string {
  return PROCESS_OBSERVER_ID;
}

const HEALTH_EVENT_KEYS: readonly string[] = [
  'schemaVersion',
  'eventId',
  'correlationId',
  'causationId',
  'owner',
  'severity',
  'code',
  'provenance',
  'occurrenceCount',
  'firstObservedAtMs',
  'lastObservedAtMs',
  'recordedAtMs',
  'evidence',
];

const HEALTH_EVENT_PROVENANCE_KEYS: readonly string[] = [
  'process',
  'component',
  'observerId',
  'subjectHash',
];

const HEALTH_EVENT_OWNER_KEYS: readonly string[] = ['kind', 'companionId'];

function invalid(field: string, detail: string): Error {
  return new Error(`Invalid health event: ${field} ${detail}`);
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  known: readonly string[],
  field: string,
): void {
  const unknownKeys = Object.keys(value).filter((key) => !known.includes(key));
  if (unknownKeys.length > 0) {
    throw invalid(field, `has unsupported keys: ${unknownKeys.sort().join(', ')}`);
  }
}

function normalizeUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw invalid(field, 'must be a lowercase RFC-4122 UUID');
  }
  return value;
}

function normalizeTimestampMs(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalid(field, 'must be a non-negative safe-integer epoch-milliseconds number');
  }
  return value;
}

function normalizeOccurrenceCount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalid(field, 'must be a positive safe integer');
  }
  return value;
}

/**
 * Hash a runtime subject identifier (task id, job kind, session id) into the
 * opaque grouping key the envelope carries. Emitters MUST route every
 * unbounded identifier through this: it is what keeps `provenance.subjectHash`
 * correlatable without the stream learning the identifier itself.
 *
 * Choose the granularity the detector needs — hashing a job KIND groups every
 * failure of that kind together, hashing a job ID makes each failure its own
 * group and defeats repeat detection.
 */
export function hashHealthEventSubject(subject: string): string {
  const normalized = subject.trim();
  if (!normalized) {
    throw new Error('Invalid health event: subject must be a non-empty string');
  }
  return createHash('sha256').update(normalized).digest('hex');
}

/**
 * Validate an owner envelope read back from storage or handed in by a sibling
 * custody surface (the egress delivery record, psfn-framework-ccgdz.6). Shared
 * so ownership is one contract across every content-free custody row rather
 * than a second, drifting `{system|companion}` shape.
 */
export function validateHealthEventOwner(value: unknown): HealthEventOwner {
  return normalizeOwner(value);
}

function normalizeOwner(value: unknown): HealthEventOwner {
  if (!isRecord(value)) {
    throw invalid('owner', 'must be an object');
  }
  rejectUnknownKeys(value, HEALTH_EVENT_OWNER_KEYS, 'owner');
  if (value.kind === 'system') {
    if (value.companionId !== undefined) {
      throw invalid('owner.companionId', 'must be absent for system-owned events');
    }
    return { kind: 'system' };
  }
  if (value.kind !== 'companion') {
    throw invalid('owner.kind', "must be 'system' or 'companion'");
  }
  return {
    kind: 'companion',
    companionId: createCompanionId(value.companionId, 'owner.companionId'),
  };
}

/**
 * Resolve envelope ownership from a runtime identity. A core companion routing
 * identity binds the event to that tenant.
 *
 * Anything else — an absent identity, or one the routing contract does not
 * recognize — has no core tenancy to attribute the observation to, so it is
 * recorded as system-owned rather than guessed onto a companion that did not
 * produce it. `loadConfig` already validates `COMPANION_ID` through
 * `createCompanionId` for both the agent and gateway processes, so in a real
 * runtime that branch is a defensive floor rather than an expected path.
 */
export function resolveHealthEventOwner(companionId: string | undefined): HealthEventOwner {
  const parsed = parseCompanionId(companionId);
  return parsed === null ? { kind: 'system' } : { kind: 'companion', companionId: parsed };
}

function normalizeProvenance(value: unknown): HealthEventProvenance {
  if (!isRecord(value)) {
    throw invalid('provenance', 'must be an object');
  }
  rejectUnknownKeys(value, HEALTH_EVENT_PROVENANCE_KEYS, 'provenance');
  if (!isHealthEventProcess(value.process)) {
    throw invalid('provenance.process', `must be one of: ${HEALTH_EVENT_PROCESSES.join(', ')}`);
  }
  if (!isHealthEventComponent(value.component)) {
    throw invalid('provenance.component', `must be one of: ${HEALTH_EVENT_COMPONENTS.join(', ')}`);
  }
  const provenance: HealthEventProvenance = {
    process: value.process,
    component: value.component,
    observerId: normalizeUuid(value.observerId, 'provenance.observerId'),
  };
  if (value.subjectHash !== undefined) {
    if (typeof value.subjectHash !== 'string' || !SHA256_HEX_PATTERN.test(value.subjectHash)) {
      throw invalid('provenance.subjectHash', 'must be 64 lowercase hex characters');
    }
    provenance.subjectHash = value.subjectHash;
  }
  return provenance;
}

function normalizeEvidence(value: unknown): HealthEventEvidence {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    throw invalid('evidence', 'must be an object');
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_EVIDENCE_ENTRIES) {
    throw invalid('evidence', `exceeds ${String(MAX_EVIDENCE_ENTRIES)} entries`);
  }
  const evidence: HealthEventEvidence = {};
  for (const [key, entry] of entries) {
    if (!isHealthEventEvidenceKey(key)) {
      throw invalid('evidence', `has unsupported key: ${key}`);
    }
    if (typeof entry === 'boolean') {
      evidence[key] = entry;
      continue;
    }
    // The content-free guarantee lives here: strings, objects, arrays, and
    // non-finite numbers are all refused, so nothing narrative can ride along.
    if (typeof entry !== 'number' || !Number.isFinite(entry)) {
      throw invalid(`evidence.${key}`, 'must be a finite number or a boolean');
    }
    evidence[key] = entry;
  }
  return evidence;
}

function freezeHealthEvent(event: HealthEvent): HealthEvent {
  Object.freeze(event.owner);
  Object.freeze(event.provenance);
  Object.freeze(event.evidence);
  return Object.freeze(event);
}

/**
 * Emitter input. Omitting `correlationId` starts a new incident; passing one
 * joins an existing incident. Omitting `occurrenceCount` records a single
 * occurrence, in which case `lastObservedAtMs` defaults to `observedAtMs`.
 */
export interface HealthEventInput {
  owner: HealthEventOwner;
  severity: HealthEventSeverity;
  code: HealthEventCode;
  provenance: HealthEventProvenance;
  observedAtMs: number;
  eventId?: string;
  correlationId?: string;
  causationId?: string;
  occurrenceCount?: number;
  lastObservedAtMs?: number;
  recordedAtMs?: number;
  evidence?: HealthEventEvidence;
}

/**
 * Emitter seam. The compiler enforces every closed vocabulary, so this only has
 * to fill in identity/timestamp defaults and re-check what TypeScript cannot:
 * identifier shape, ordering, and the evidence value domain.
 */
export function createHealthEvent(input: HealthEventInput): HealthEvent {
  const firstObservedAtMs = normalizeTimestampMs(input.observedAtMs, 'observedAtMs');
  const lastObservedAtMs = input.lastObservedAtMs === undefined
    ? firstObservedAtMs
    : normalizeTimestampMs(input.lastObservedAtMs, 'lastObservedAtMs');
  if (lastObservedAtMs < firstObservedAtMs) {
    throw invalid('lastObservedAtMs', 'must be greater than or equal to firstObservedAtMs');
  }
  const event: HealthEvent = {
    schemaVersion: HEALTH_EVENT_SCHEMA_VERSION,
    eventId: input.eventId === undefined ? randomUUID() : normalizeUuid(input.eventId, 'eventId'),
    correlationId: input.correlationId === undefined
      ? randomUUID()
      : normalizeUuid(input.correlationId, 'correlationId'),
    owner: normalizeOwner(input.owner),
    severity: input.severity,
    code: input.code,
    provenance: normalizeProvenance(input.provenance),
    occurrenceCount: normalizeOccurrenceCount(input.occurrenceCount ?? 1, 'occurrenceCount'),
    firstObservedAtMs,
    lastObservedAtMs,
    recordedAtMs: input.recordedAtMs === undefined
      ? lastObservedAtMs
      : normalizeTimestampMs(input.recordedAtMs, 'recordedAtMs'),
    evidence: normalizeEvidence(input.evidence),
  };
  if (input.causationId !== undefined) {
    event.causationId = normalizeUuid(input.causationId, 'causationId');
  }
  return freezeHealthEvent(event);
}

/**
 * Untrusted-boundary seam: persistence read-back, RPC, or any producer the
 * compiler did not check. Fails closed on unknown keys at every level, unknown
 * vocabulary members, malformed identifiers, and any evidence value that is not
 * a finite number or a boolean.
 */
export function validateHealthEvent(value: unknown): HealthEvent {
  if (!isRecord(value)) {
    throw invalid('event', 'must be an object');
  }
  rejectUnknownKeys(value, HEALTH_EVENT_KEYS, 'event');
  if (value.schemaVersion !== HEALTH_EVENT_SCHEMA_VERSION) {
    throw invalid('schemaVersion', `must be ${String(HEALTH_EVENT_SCHEMA_VERSION)}`);
  }
  if (!isHealthEventSeverity(value.severity)) {
    throw invalid('severity', `must be one of: ${HEALTH_EVENT_SEVERITIES.join(', ')}`);
  }
  if (!isHealthEventCode(value.code)) {
    throw invalid('code', `must be one of: ${HEALTH_EVENT_CODES.join(', ')}`);
  }
  return createHealthEvent({
    owner: normalizeOwner(value.owner),
    severity: value.severity,
    code: value.code,
    provenance: normalizeProvenance(value.provenance),
    observedAtMs: normalizeTimestampMs(value.firstObservedAtMs, 'firstObservedAtMs'),
    eventId: normalizeUuid(value.eventId, 'eventId'),
    correlationId: normalizeUuid(value.correlationId, 'correlationId'),
    ...(value.causationId === undefined
      ? {}
      : { causationId: normalizeUuid(value.causationId, 'causationId') }),
    occurrenceCount: normalizeOccurrenceCount(value.occurrenceCount, 'occurrenceCount'),
    lastObservedAtMs: normalizeTimestampMs(value.lastObservedAtMs, 'lastObservedAtMs'),
    recordedAtMs: normalizeTimestampMs(value.recordedAtMs, 'recordedAtMs'),
    evidence: normalizeEvidence(value.evidence),
  });
}

/**
 * A correlation id that names a standing CONDITION rather than one observation
 * of it (bead psfn-framework-yu03d).
 *
 * `createHealthEvent` mints a fresh `correlationId` when one is omitted, which
 * is right for an episode a detector opens and later closes: each episode is a
 * new incident. It is wrong for a condition that is simply true or false at
 * boot — a runtime with no configured operator alert sink is the same fault on
 * every restart, and a fresh id per boot turns a crash loop into one incident,
 * one alert, and one unresolved escalation row PER CYCLE.
 *
 * The id is derived from the condition's own closed-vocabulary identity, so it
 * is stable across processes and restarts and carries nothing else: a SHA-256
 * over the code and owner, laid out as a name-based (version 5) UUID. Two
 * runtimes observing the same condition for the same owner therefore agree on
 * the id without coordinating, and no caller can smuggle content into it —
 * every input is already a vocabulary member or a companion id.
 */
export function stableHealthConditionCorrelationId(
  code: HealthEventCode,
  owner: HealthEventOwner,
  subjectHash?: string,
): string {
  const normalized = normalizeOwner(owner);
  const identity: Array<string | null> = [
    'psfn.health.condition',
    code,
    normalized.kind,
    normalized.kind === 'companion' ? normalized.companionId : null,
  ];
  // A condition that exists once per SUBJECT (one per channel surface, say)
  // keys on that subject's digest too, so two subjects are two incidents.
  // Omitted, the identity is byte-identical to the subject-free form.
  if (subjectHash !== undefined) {
    if (!SHA256_HEX_PATTERN.test(subjectHash)) {
      throw invalid('subjectHash', 'must be a lowercase SHA-256 hex digest');
    }
    identity.push(subjectHash);
  }
  const digest = createHash('sha256')
    .update(JSON.stringify(identity), 'utf8')
    .digest('hex');
  // Version 5 (name-based) and the RFC-4122 variant, so the result satisfies
  // the same identifier contract every other correlation id here does.
  const version = `5${digest.slice(13, 16)}`;
  const variant = `${(((parseInt(digest.slice(16, 17), 16) & 0x3) | 0x8)).toString(16)}${digest.slice(17, 20)}`;
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${version}-${variant}-${digest.slice(20, 32)}`;
}

/**
 * The identity an emitter stamps on every event it publishes: whose runtime the
 * observation belongs to, and which process saw it. A component that runs in
 * more than one process (the scheduler, the detector cycle) knows neither, so
 * the entrypoint constructing it declares this once.
 */
export interface HealthEventSource {
  owner: HealthEventOwner;
  process: HealthEventProcess;
}

/**
 * Structural emitter port, mirroring `TurnPerformanceEventEmitter`. Taking the
 * narrow shape rather than the concrete `EventBus` keeps emitters testable and
 * keeps this contract free of a dependency on the bus module that registers it.
 */
export interface HealthEventPublisher {
  emit(
    event: 'runtime.health.event',
    data: { event: HealthEvent } & Partial<CorrelationMetadata>,
  ): Promise<void>;
}

/**
 * The single typed emit seam every producer uses. Correlation metadata rides
 * beside the envelope exactly as it does for every other bus event: it is
 * in-process routing context, and the persisting sink drops it — only `event`
 * reaches the stream.
 *
 * Async so a construction failure surfaces as a rejection rather than a throw
 * inside a caller's catch block; emitters in error paths attach a logged catch
 * instead of letting a telemetry fault mask the fault being reported.
 */
export async function emitHealthEvent(
  publisher: HealthEventPublisher,
  input: HealthEventInput,
  correlation: Partial<CorrelationMetadata> = {},
): Promise<void> {
  await publisher.emit('runtime.health.event', {
    ...correlation,
    event: createHealthEvent(input),
  });
}
