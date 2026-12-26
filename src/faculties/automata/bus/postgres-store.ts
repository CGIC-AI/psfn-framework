import type { Pool } from 'pg';

import {
  SENSITIVITY_LEVELS,
  sensitivityAtMost,
  type SensitivityLevel,
} from '../../../system/trust/types.js';
import { isRecord } from '../../../shared/utils/types.js';
import {
  AUTOMATA_BUS_SCHEMA_VERSION,
  AUTOMATA_BUS_SUPPORTED_FEATURES,
  automataBusSuccessionIssues,
  parseAutomataBusEvent,
  validateAutomataBusHistory,
  type AutomataBusEvent,
} from './contract.js';
import {
  projectAutomataBusCurrentState,
  type AutomataBusCurrentState,
  type AutomataBusEffectiveFinding,
} from './current-state.js';

export const AUTOMATA_BUS_AUDIENCES = ['eligible-automata', 'operator'] as const;
export type AutomataBusAudience = typeof AUTOMATA_BUS_AUDIENCES[number];

export interface AutomataBusSqlQueryResult<Row> {
  rows: Row[];
  rowCount: number | null;
}

export interface AutomataBusSqlQueryable {
  query<Row>(text: string, values?: unknown[]): Promise<AutomataBusSqlQueryResult<Row>>;
}

export interface AutomataBusSqlClient extends AutomataBusSqlQueryable {
  release(): void;
}

export interface AutomataBusSqlPool extends AutomataBusSqlQueryable {
  connect(): Promise<AutomataBusSqlClient>;
}

export interface AppendAutomataBusEventInput {
  companionId: string;
  event: unknown;
  audiences: readonly AutomataBusAudience[];
  sensitivity: SensitivityLevel;
}

export interface AppendAutomataBusEventResult {
  event: AutomataBusEvent;
  inserted: boolean;
}

export interface AppendAllocatedAutomataBusEventInput {
  companionId: string;
  eventId: string;
  createEvent(sequence: number): unknown;
  audiences: readonly AutomataBusAudience[];
  sensitivity: SensitivityLevel;
}

export interface PostgresAutomataBusStoreOptions {
  /** Called inside the append transaction, after an idempotent replay check. */
  authorizeAppend?: (event: AutomataBusEvent) => Promise<void> | void;
}

export interface AutomataBusReadScope {
  companionId: string;
  audience: AutomataBusAudience;
  maxSensitivity: SensitivityLevel;
}

/** Exact single-event read by primary key (companion_id, event_id). */
export interface AutomataBusEventReadScope extends AutomataBusReadScope {
  eventId: string;
}

export interface AutomataBusRunReadScope extends AutomataBusReadScope {
  runId: string;
}

/** Review outcomes are findings of one source whose claim is a JSON document about one cluster. */
export interface AutomataBusReviewOutcomeReadScope extends AutomataBusReadScope {
  source: string;
  /** The statuses an intact outcome can have. */
  statuses: readonly string[];
  /** Absent: the outcomes of every cluster. */
  clusterIds?: readonly string[];
}

export interface AutomataBusCurrentFindingReadScope extends AutomataBusReadScope {
  eventIds: readonly string[];
}

export interface PersistedAutomataBusCurrentFinding {
  effectiveFinding: AutomataBusEffectiveFinding;
  audiences: readonly AutomataBusAudience[];
  sensitivity: SensitivityLevel;
}

interface AutomataBusEventRow {
  companion_id: unknown;
  event_id: unknown;
  sequence: unknown;
  audiences: unknown;
  sensitivity: unknown;
  event_json: unknown;
}

interface ParsedAutomataBusEventRow {
  companionId: string;
  eventId: string;
  sequence: number;
  audiences: AutomataBusAudience[];
  sensitivity: SensitivityLevel;
  event: AutomataBusEvent;
}

/** Where an event stands in the locked ledger: its own number, or the next free one. */
interface LockedAutomataBusPlace {
  sequence: number;
  stored?: ParsedAutomataBusEventRow;
}

interface AutomataBusAppend {
  companionId: string;
  event: AutomataBusEvent;
  audiences: AutomataBusAudience[];
  sensitivity: SensitivityLevel;
}

const APPEND_INPUT_KEYS = new Set(['companionId', 'event', 'audiences', 'sensitivity']);
const ALLOCATED_APPEND_INPUT_KEYS = new Set([
  'companionId',
  'eventId',
  'createEvent',
  'audiences',
  'sensitivity',
]);
const READ_SCOPE_KEYS = new Set(['companionId', 'audience', 'maxSensitivity']);
const CURRENT_FINDING_READ_SCOPE_KEYS = new Set([
  'companionId',
  'audience',
  'maxSensitivity',
  'eventIds',
]);
const EVENT_READ_SCOPE_KEYS = new Set([
  'companionId',
  'audience',
  'maxSensitivity',
  'eventId',
]);

function assertExactKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  const unknown = Object.keys(value).filter(key => !allowed.has(key)).sort();
  if (unknown.length > 0) throw new Error(`${label} contains unknown fields: ${unknown.join(', ')}`);
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function isAudience(value: unknown): value is AutomataBusAudience {
  return typeof value === 'string'
    && AUTOMATA_BUS_AUDIENCES.some(candidate => candidate === value);
}

function isSensitivity(value: unknown): value is SensitivityLevel {
  return typeof value === 'string'
    && SENSITIVITY_LEVELS.some(candidate => candidate === value);
}

function parseAudiences(value: unknown, label: string): AutomataBusAudience[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every(isAudience)) {
    throw new Error(`${label} must be a non-empty array of supported audiences`);
  }
  if (new Set(value).size !== value.length) throw new Error(`${label} must not contain duplicates`);
  return [...value].sort();
}

function positiveSafeInteger(value: unknown, label: string): number {
  const parsed = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${label} must be a positive safe integer`);
  }
  return parsed;
}

function acceptedEvent(value: unknown, label: string): AutomataBusEvent {
  const parsed = parseAutomataBusEvent(value);
  if (parsed.status !== 'accepted') {
    throw new Error(`${label} ${parsed.status}: ${parsed.issues.join('; ')}`);
  }
  return parsed.value;
}

function parseEventRow(value: unknown): ParsedAutomataBusEventRow {
  if (!isRecord(value)) throw new Error('Invalid Automata Bus event row');
  const row = value as unknown as AutomataBusEventRow;
  const companionId = requireNonEmptyString(row.companion_id, 'Automata Bus row companion_id');
  const eventId = requireNonEmptyString(row.event_id, 'Automata Bus row event_id');
  const sequence = positiveSafeInteger(row.sequence, 'Automata Bus row sequence');
  const audiences = parseAudiences(row.audiences, 'Automata Bus row audiences');
  if (!isSensitivity(row.sensitivity)) throw new Error('Invalid Automata Bus row sensitivity');
  const event = acceptedEvent(row.event_json, 'Invalid persisted Automata Bus event');
  if (
    event.companionId !== companionId
    || event.eventId !== eventId
    || event.sequence !== sequence
  ) {
    throw new Error('Automata Bus row authority columns disagree with event_json');
  }
  return { companionId, eventId, sequence, audiences, sensitivity: row.sensitivity, event };
}

function parseAppendInput(input: AppendAutomataBusEventInput): AutomataBusAppend {
  if (!isRecord(input)) throw new Error('Automata Bus append input must be an object');
  assertExactKeys(input, APPEND_INPUT_KEYS, 'Automata Bus append input');
  const companionId = requireNonEmptyString(input.companionId, 'companionId');
  const event = acceptedEvent(input.event, 'Automata Bus event');
  if (event.companionId !== companionId) {
    throw new Error('Automata Bus event companionId does not match the append scope');
  }
  const audiences = parseAudiences(input.audiences, 'audiences');
  if (!isSensitivity(input.sensitivity)) throw new Error('sensitivity must be a supported level');
  return { companionId, event, audiences, sensitivity: input.sensitivity };
}

function parseAllocatedAppendInput(input: AppendAllocatedAutomataBusEventInput): {
  companionId: string;
  eventId: string;
  createEvent: (sequence: number) => unknown;
  audiences: AutomataBusAudience[];
  sensitivity: SensitivityLevel;
} {
  if (!isRecord(input)) throw new Error('Automata Bus allocated append input must be an object');
  assertExactKeys(input, ALLOCATED_APPEND_INPUT_KEYS, 'Automata Bus allocated append input');
  const companionId = requireNonEmptyString(input.companionId, 'companionId');
  const eventId = requireNonEmptyString(input.eventId, 'eventId');
  if (typeof input.createEvent !== 'function') throw new Error('createEvent must be a function');
  const audiences = parseAudiences(input.audiences, 'audiences');
  if (!isSensitivity(input.sensitivity)) throw new Error('sensitivity must be a supported level');
  return {
    companionId,
    eventId,
    createEvent: input.createEvent,
    audiences,
    sensitivity: input.sensitivity,
  };
}

function parseReadScope(input: AutomataBusReadScope): AutomataBusReadScope {
  if (!isRecord(input)) throw new Error('Automata Bus read scope must be an object');
  assertExactKeys(input, READ_SCOPE_KEYS, 'Automata Bus read scope');
  const companionId = requireNonEmptyString(input.companionId, 'companionId');
  if (!isAudience(input.audience)) throw new Error('audience must be supported');
  if (!isSensitivity(input.maxSensitivity)) throw new Error('maxSensitivity must be supported');
  return { companionId, audience: input.audience, maxSensitivity: input.maxSensitivity };
}

function parseCurrentFindingReadScope(
  input: AutomataBusCurrentFindingReadScope,
): AutomataBusCurrentFindingReadScope {
  if (!isRecord(input)) throw new Error('Automata Bus current-finding read scope must be an object');
  assertExactKeys(input, CURRENT_FINDING_READ_SCOPE_KEYS, 'Automata Bus current-finding read scope');
  const companionId = requireNonEmptyString(input.companionId, 'companionId');
  if (!isAudience(input.audience)) throw new Error('audience must be supported');
  if (!isSensitivity(input.maxSensitivity)) throw new Error('maxSensitivity must be supported');
  if (!Array.isArray(input.eventIds)) throw new Error('eventIds must be an array');
  const eventIds = input.eventIds.map((eventId, index) => (
    requireNonEmptyString(eventId, `eventIds[${index}]`)
  ));
  if (new Set(eventIds).size !== eventIds.length) throw new Error('eventIds must not contain duplicates');
  return {
    companionId,
    audience: input.audience,
    maxSensitivity: input.maxSensitivity,
    eventIds: [...eventIds].sort(),
  };
}

function parseEventReadScope(input: AutomataBusEventReadScope): AutomataBusEventReadScope {
  if (!isRecord(input)) throw new Error('Automata Bus event read scope must be an object');
  assertExactKeys(input, EVENT_READ_SCOPE_KEYS, 'Automata Bus event read scope');
  const companionId = requireNonEmptyString(input.companionId, 'companionId');
  if (!isAudience(input.audience)) throw new Error('audience must be supported');
  if (!isSensitivity(input.maxSensitivity)) throw new Error('maxSensitivity must be supported');
  return {
    companionId,
    audience: input.audience,
    maxSensitivity: input.maxSensitivity,
    eventId: requireNonEmptyString(input.eventId, 'eventId'),
  };
}

function samePersistedEvent(
  row: ParsedAutomataBusEventRow,
  event: AutomataBusEvent,
  audiences: readonly AutomataBusAudience[],
  sensitivity: SensitivityLevel,
): boolean {
  return JSON.stringify(row.event) === JSON.stringify(event)
    && JSON.stringify(row.audiences) === JSON.stringify(audiences)
    && row.sensitivity === sensitivity;
}

async function withTransaction<T>(
  pool: AutomataBusSqlPool,
  operation: (client: AutomataBusSqlClient) => Promise<T>,
  beginStatement = 'BEGIN',
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(beginStatement);
    const value = await operation(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        'Automata Bus append failed and transaction rollback also failed',
      );
    }
    throw error;
  } finally {
    client.release();
  }
}

function effectiveFindingFromProjectionRow(row: ParsedAutomataBusEventRow): AutomataBusEffectiveFinding {
  const { event } = row;
  if (event.type === 'finding') {
    return {
      eventId: event.eventId,
      companionId: event.companionId,
      sequence: event.sequence,
      occurredAt: event.occurredAt,
      context: event.context,
      body: event.body,
      sourceEventType: 'finding',
    };
  }
  if (event.body.relation === 'retracts' || event.body.replacement === undefined) {
    throw new Error('Automata Bus current projection contains a relation without a replacement finding');
  }
  return {
    eventId: event.eventId,
    companionId: event.companionId,
    sequence: event.sequence,
    occurredAt: event.occurredAt,
    context: event.context,
    body: event.body.replacement,
    sourceEventType: 'relation',
  };
}

function assertProjectionMatches(
  persisted: readonly AutomataBusEffectiveFinding[],
  reconstructed: readonly AutomataBusEffectiveFinding[],
): void {
  if (JSON.stringify(persisted) !== JSON.stringify(reconstructed)) {
    throw new Error('Automata Bus current projection does not match immutable history');
  }
}

function assertRowWithinScope(
  row: ParsedAutomataBusEventRow,
  scope: AutomataBusReadScope,
): void {
  if (
    row.companionId !== scope.companionId
    || !row.audiences.includes(scope.audience)
    || !sensitivityAtMost(row.sensitivity, scope.maxSensitivity)
  ) {
    throw new Error('Automata Bus database returned a row outside the requested visibility scope');
  }
}

/**
 * Written by a newer release: a later schema generation, or a feature this
 * release does not know. An event without a list of features asks for none.
 */
const NOT_UNDERSTOOD_SQL = `(
  schema_version > ${AUTOMATA_BUS_SCHEMA_VERSION}
  OR NOT (
    COALESCE(event_json -> 'mustUnderstand', '[]'::jsonb)
      <@ '${JSON.stringify(AUTOMATA_BUS_SUPPORTED_FEATURES)}'::jsonb
  )
)`;

/**
 * The ledger events a scope may see, in ledger order. `condition` narrows them
 * further; its parameters start at $4.
 */
async function readVisibleEvents(
  queryable: AutomataBusSqlQueryable,
  scope: AutomataBusReadScope,
  condition = 'TRUE',
  parameters: readonly unknown[] = [],
): Promise<AutomataBusEvent[]> {
  const allowedSensitivities = SENSITIVITY_LEVELS.filter(level => (
    sensitivityAtMost(level, scope.maxSensitivity)
  ));
  const rows = await queryable.query<AutomataBusEventRow & { run_id: unknown }>(`
    SELECT companion_id, event_id, sequence, run_id, audiences, sensitivity, event_json
    FROM automata_bus_events
    WHERE companion_id = $1
      AND $2 = ANY(audiences)
      AND sensitivity = ANY($3::text[])
      AND ${condition}
    ORDER BY sequence ASC
  `, [scope.companionId, scope.audience, allowedSensitivities, ...parameters]);
  return rows.rows.map(stored => {
    const row = parseEventRow(stored);
    // The events of a run are found by this column. An event filed under
    // another run is missed there, so whoever does read it stops, above all
    // the custody check before a purge.
    if (stored.run_id !== row.event.context.runId) {
      throw new Error('Automata Bus row authority columns disagree with event_json');
    }
    assertRowWithinScope(row, scope);
    return row.event;
  });
}

export class PostgresAutomataBusStore {
  /** The last sequence, per companion, up to which every stored event was found understandable. */
  private readonly understoodThrough = new Map<string, number>();

  constructor(
    private readonly pool: AutomataBusSqlPool,
    private readonly options: PostgresAutomataBusStoreOptions = {},
  ) {}

  async append(input: AppendAutomataBusEventInput): Promise<AppendAutomataBusEventResult> {
    const append = parseAppendInput(input);
    return withTransaction(this.pool, async (client) => {
      const place = await this.lockPlace(client, append.companionId, append.event.eventId);
      return await this.appendLocked(client, append, place);
    });
  }

  /**
   * Allocates the canonical sequence and constructs the event while holding the
   * same companion-scoped database lock used for validation and persistence.
   */
  async appendAllocated(
    input: AppendAllocatedAutomataBusEventInput,
  ): Promise<AppendAutomataBusEventResult> {
    const { companionId, eventId, createEvent, audiences, sensitivity } =
      parseAllocatedAppendInput(input);
    return withTransaction(this.pool, async (client) => {
      const place = await this.lockPlace(client, companionId, eventId);
      const event = acceptedEvent(createEvent(place.sequence), 'Automata Bus allocated event');
      if (
        event.companionId !== companionId
        || event.eventId !== eventId
        || event.sequence !== place.sequence
      ) {
        throw new Error('Automata Bus allocated event identity does not match its locked allocation');
      }
      return await this.appendLocked(client, { companionId, event, audiences, sensitivity }, place);
    });
  }

  /**
   * Takes the companion lock, which alone orders all writers of the ledger, and
   * finds the place of the event.
   */
  private async lockPlace(
    client: AutomataBusSqlClient,
    companionId: string,
    eventId: string,
  ): Promise<LockedAutomataBusPlace> {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [companionId]);
    const stored = await this.readStoredEvent(client, companionId, eventId);
    if (stored) return { sequence: stored.sequence, stored };
    const next = await client.query<{ next_sequence: unknown }>(`
      SELECT (COALESCE(MAX(sequence), 0) + 1)::bigint AS next_sequence
      FROM automata_bus_events
      WHERE companion_id = $1
    `, [companionId]);
    return {
      sequence: positiveSafeInteger(next.rows[0]?.next_sequence, 'Automata Bus next sequence'),
    };
  }

  private async readStoredEvent(
    queryable: AutomataBusSqlQueryable,
    companionId: string,
    eventId: string,
  ): Promise<ParsedAutomataBusEventRow | undefined> {
    const rows = await queryable.query<AutomataBusEventRow>(`
      SELECT companion_id, event_id, sequence, audiences, sensitivity, event_json
      FROM automata_bus_events
      WHERE companion_id = $1 AND event_id = $2
    `, [companionId, eventId]);
    return rows.rows[0] && parseEventRow(rows.rows[0]);
  }

  private async appendLocked(
    client: AutomataBusSqlClient,
    append: AutomataBusAppend,
    place: LockedAutomataBusPlace,
  ): Promise<AppendAutomataBusEventResult> {
    const { companionId, event, audiences, sensitivity } = append;
    if (place.stored) {
      if (!samePersistedEvent(place.stored, event, audiences, sensitivity)) {
        throw new Error(`Automata Bus eventId ${event.eventId} was reused with different content`);
      }
      return { event: place.stored.event, inserted: false };
    }

    await this.options.authorizeAppend?.(event);
    const lastSequence = place.sequence - 1;
    await this.assertLedgerUnderstood(client, companionId, lastSequence);
    await this.assertSuccession(client, append, lastSequence);

    const inserted = await client.query<AutomataBusEventRow>(`
      INSERT INTO automata_bus_events (
        companion_id, event_id, sequence, schema_version, occurred_at, event_type,
        automaton_class, run_id, task_id, parent_run_id, audiences, sensitivity, event_json
      ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7, $8, $9, $10, $11::text[], $12, $13::jsonb)
      RETURNING companion_id, event_id, sequence, audiences, sensitivity, event_json
    `, [
      companionId,
      event.eventId,
      event.sequence,
      event.schemaVersion,
      event.occurredAt,
      event.type,
      event.context.automatonClass,
      event.context.runId,
      event.context.taskId,
      event.context.parentRunId ?? null,
      audiences,
      sensitivity,
      event,
    ]);
    if (inserted.rowCount !== 1 || inserted.rows.length !== 1) {
      throw new Error('Automata Bus append did not insert exactly one event');
    }
    if (event.type === 'relation') {
      const deleted = await client.query<AutomataBusEventRow>(`
        DELETE FROM automata_bus_current_findings
        WHERE companion_id = $1 AND event_id = $2
        RETURNING companion_id, event_id, sequence, audiences, sensitivity, event_json
      `, [companionId, event.body.targetEventId]);
      if (deleted.rowCount !== 1) {
        throw new Error('Automata Bus current projection target was not current');
      }
    }
    if (event.type === 'finding' || event.body.relation !== 'retracts') {
      const current = await client.query<AutomataBusEventRow>(`
        INSERT INTO automata_bus_current_findings (
          companion_id, event_id, sequence, audiences, sensitivity, event_json
        ) VALUES ($1, $2, $3, $4::text[], $5, $6::jsonb)
        RETURNING companion_id, event_id, sequence, audiences, sensitivity, event_json
      `, [companionId, event.eventId, event.sequence, audiences, sensitivity, event]);
      if (current.rowCount !== 1) {
        throw new Error('Automata Bus append did not materialize exactly one current finding');
      }
    }
    return { event: parseEventRow(inserted.rows[0]).event, inserted: true };
  }

  /**
   * Nothing is written behind an event of a newer release: it may have changed
   * the lineage in a way this release cannot see. No index answers this, so
   * asking about the whole ledger reads all of it. Stored events never change:
   * each is asked about once.
   */
  private async assertLedgerUnderstood(
    client: AutomataBusSqlClient,
    companionId: string,
    lastSequence: number,
  ): Promise<void> {
    const known = this.understoodThrough.get(companionId) ?? 0;
    const newer = await client.query<AutomataBusEventRow>(`
      SELECT companion_id, event_id, sequence, audiences, sensitivity, event_json
      FROM automata_bus_events
      WHERE companion_id = $1 AND sequence > $2 AND ${NOT_UNDERSTOOD_SQL}
      ORDER BY sequence ASC
      LIMIT 1
    `, [
      companionId,
      // A number past the end was taken before the ledger was put back to an earlier state.
      known <= lastSequence ? known : 0,
    ]);
    if (newer.rows.length > 0) {
      // Parsing refuses first and says what is not understood.
      const { eventId } = parseEventRow(newer.rows[0]);
      throw new Error(`Automata Bus event ${eventId} is not understood by this release`);
    }
    this.understoodThrough.set(companionId, lastSequence);
  }

  /** Asks the rules of the contract's history validation of the rows they need. */
  private async assertSuccession(
    client: AutomataBusSqlClient,
    { companionId, event, audiences, sensitivity }: AutomataBusAppend,
    lastSequence: number,
  ): Promise<void> {
    const target = event.type === 'relation'
      ? await this.readLineageEnd(client, companionId, event.body.targetEventId)
      : undefined;
    const issues = automataBusSuccessionIssues(event, lastSequence, target !== undefined);
    if (issues.length > 0) {
      const stored = await client.query<{ events: unknown }>(`
        SELECT COUNT(*)::int AS events
        FROM automata_bus_events
        WHERE companion_id = $1
      `, [companionId]);
      const position = `events[${String(stored.rows[0]?.events)}]`;
      throw new Error(
        `Automata Bus append rejected: ${issues.map(issue => `${position}: ${issue}`).join('; ')}`,
      );
    }
    if (target && (
      target.sensitivity !== sensitivity
      || JSON.stringify(target.audiences) !== JSON.stringify(audiences)
    )) {
      throw new Error('Automata Bus relation visibility must exactly match its target');
    }
  }

  /** The stored event, unless it is a retraction or another relation already replaced it. */
  private async readLineageEnd(
    client: AutomataBusSqlClient,
    companionId: string,
    eventId: string,
  ): Promise<ParsedAutomataBusEventRow | undefined> {
    const rows = await client.query<AutomataBusEventRow>(`
      SELECT companion_id, event_id, sequence, audiences, sensitivity, event_json
      FROM automata_bus_events target
      WHERE companion_id = $1 AND event_id = $2
        AND event_json #>> '{body,relation}' IS DISTINCT FROM 'retracts'
        AND NOT EXISTS (
          SELECT 1
          FROM automata_bus_events relation
          WHERE relation.companion_id = target.companion_id
            AND relation.event_type = 'relation'
            AND relation.event_json #>> '{body,targetEventId}' = target.event_id
        )
    `, [companionId, eventId]);
    return rows.rows[0] && parseEventRow(rows.rows[0]);
  }

  async readHistory(input: AutomataBusReadScope): Promise<AutomataBusEvent[]> {
    const scope = parseReadScope(input);
    return this.readHistoryFrom(this.pool, scope);
  }

  private async readHistoryFrom(
    queryable: AutomataBusSqlQueryable,
    scope: AutomataBusReadScope,
  ): Promise<AutomataBusEvent[]> {
    const events = await readVisibleEvents(queryable, scope);
    const validated = validateAutomataBusHistory(events);
    if (validated.status !== 'accepted') {
      throw new Error(`Invalid persisted Automata Bus history (${validated.status}): ${validated.issues.join('; ')}`);
    }
    return events;
  }

  /**
   * The events of one run. A relation may replace an event of another run, so
   * the lineage cannot be checked here.
   */
  async readRunHistory(input: AutomataBusRunReadScope): Promise<AutomataBusEvent[]> {
    const { runId, ...scope } = input;
    requireNonEmptyString(runId, 'runId');
    return await readVisibleEvents(
      this.pool, parseReadScope(scope), 'run_id = $4', [runId],
    );
  }

  /**
   * The outcomes of the asked clusters. The reviewer stops at a damaged outcome
   * document of any cluster and at any event of a newer release, so those come
   * along.
   */
  async readReviewOutcomes(input: AutomataBusReviewOutcomeReadScope): Promise<AutomataBusEvent[]> {
    const { source, statuses, clusterIds, ...scope } = input;
    // OFFSET 0 keeps the claim from being parsed again for every field.
    return await readVisibleEvents(this.pool, parseReadScope(scope), `(
      ${NOT_UNDERSTOOD_SQL}
      OR (
        event_type = 'finding'
        AND event_json #>> '{body,source}' = $4
        AND CASE WHEN pg_input_is_valid(event_json #>> '{body,claim}', 'jsonb') THEN (
          SELECT $6::text[] IS NULL
            OR outcome ->> 'clusterId' = ANY($6::text[])
            OR (
              outcome ->> 'status' = ANY($5::text[])
              AND jsonb_typeof(outcome -> 'eventIds') = 'array'
              AND jsonb_typeof(outcome -> 'evidenceRefs') = 'array'
            ) IS NOT TRUE
          FROM (SELECT (event_json #>> '{body,claim}')::jsonb AS outcome OFFSET 0) claim
        ) ELSE TRUE END
      )
    )`, [source, statuses, clusterIds ?? null]);
  }

  /**
   * Exact primary-key read of one persisted ledger event, or null.
   *
   * Reads the immutable event ledger, not the current-finding projection: a
   * superseded or retracted event must still be recoverable, because this is
   * the path a replaying writer uses to re-read what it already committed
   * instead of recomputing it (psfn-framework-8n40k).
   */
  async readEventById(input: AutomataBusEventReadScope): Promise<AutomataBusEvent | null> {
    const scope = parseEventReadScope(input);
    const stored = await this.readStoredEvent(this.pool, scope.companionId, scope.eventId);
    if (!stored) return null;
    assertRowWithinScope(stored, scope);
    if (stored.eventId !== scope.eventId) {
      throw new Error('Automata Bus database returned an unrequested event');
    }
    return stored.event;
  }

  /**
   * One event for a reader that may not see every event: null also when it
   * exists out of the reader's sight, where `readEventById` refuses.
   */
  async readVisibleEventById(input: AutomataBusEventReadScope): Promise<AutomataBusEvent | null> {
    const scope = parseEventReadScope(input);
    const [event] = await readVisibleEvents(
      this.pool, scope, 'event_id = $4', [scope.eventId],
    );
    return event ?? null;
  }

  async readCurrentFindingsByEventIds(
    input: AutomataBusCurrentFindingReadScope,
  ): Promise<PersistedAutomataBusCurrentFinding[]> {
    const scope = parseCurrentFindingReadScope(input);
    if (scope.eventIds.length === 0) return [];
    const allowedSensitivities = SENSITIVITY_LEVELS.filter(level => (
      sensitivityAtMost(level, scope.maxSensitivity)
    ));
    const rows = await this.pool.query<AutomataBusEventRow>(`
      SELECT companion_id, event_id, sequence, audiences, sensitivity, event_json
      FROM automata_bus_current_findings
      WHERE companion_id = $1
        AND event_id = ANY($2::text[])
        AND $3 = ANY(audiences)
        AND sensitivity = ANY($4::text[])
      ORDER BY sequence ASC
    `, [scope.companionId, scope.eventIds, scope.audience, allowedSensitivities]);
    return rows.rows.map(parseEventRow).map(row => {
      assertRowWithinScope(row, scope);
      if (!scope.eventIds.includes(row.eventId)) {
        throw new Error('Automata Bus database returned an unrequested current finding');
      }
      return {
        effectiveFinding: effectiveFindingFromProjectionRow(row),
        audiences: row.audiences,
        sensitivity: row.sensitivity,
      };
    });
  }

  async readCurrentState(input: AutomataBusReadScope): Promise<AutomataBusCurrentState> {
    const scope = parseReadScope(input);
    const allowedSensitivities = SENSITIVITY_LEVELS.filter(level => (
      sensitivityAtMost(level, scope.maxSensitivity)
    ));
    return withTransaction(this.pool, async (client) => {
      const history = await this.readHistoryFrom(client, scope);
      const currentRows = await client.query<AutomataBusEventRow>(`
        SELECT companion_id, event_id, sequence, audiences, sensitivity, event_json
        FROM automata_bus_current_findings
        WHERE companion_id = $1
          AND $2 = ANY(audiences)
          AND sensitivity = ANY($3::text[])
        ORDER BY sequence ASC
      `, [scope.companionId, scope.audience, allowedSensitivities]);
      const reconstructed = projectAutomataBusCurrentState(history);
      const persistedRows = currentRows.rows.map(parseEventRow);
      persistedRows.forEach(row => assertRowWithinScope(row, scope));
      const persisted = persistedRows.map(effectiveFindingFromProjectionRow);
      assertProjectionMatches(persisted, reconstructed.effectiveFindings);
      return { ...reconstructed, effectiveFindings: persisted };
    }, 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  }
}

export function createPostgresAutomataBusStore(pool: Pool): PostgresAutomataBusStore {
  return new PostgresAutomataBusStore(pool);
}
