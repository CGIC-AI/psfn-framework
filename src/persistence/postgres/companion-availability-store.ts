import type { Pool, QueryResultRow } from 'pg';

import {
  QUEUED_MESSAGE_PHASES,
  type CompanionAvailabilitySnapshot,
  type CompanionAvailabilityState,
  type CompanionAvailabilityStorePort,
  type QueuedCompanionMessage,
  type QueuedMessageOrder,
} from '../../core/agent/companion-availability.js';
import type { SubstrateMessage } from '../../shared/contracts/runtime.js';
import { isRecord } from '../../shared/utils/types.js';
import {
  createPostgresPool,
  ensurePostgresSchema,
  queryOne,
  queryRows,
} from '../postgres.js';
import { POSTGRES_COMPANION_AVAILABILITY_MIGRATIONS } from './migrations.js';

interface AvailabilityRow extends QueryResultRow {
  state: string;
  since_ms: string | number;
  revision: string | number;
}

interface QueuedMessageRow extends QueryResultRow {
  sequence: string | number;
  enqueued_at_ms: string | number;
  message_json: unknown;
  phase: string;
  attempts: string | number;
  first_handled_at_ms: string | number | null;
}

const QUEUED_MESSAGE_COLUMNS =
  'sequence, enqueued_at_ms, message_json, phase, attempts, first_handled_at_ms';
/** Phases that wait for the drain. In the others an attempt of the current process holds the row. */
const PENDING_PHASES = "('waiting', 'interrupted', 'abandoned')";

function safeInteger(value: string | number, field: string): number {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error(`Companion availability ${field} must be a non-negative safe integer`);
  }
  return number;
}

function parseState(value: unknown): CompanionAvailabilityState {
  if (value !== 'available' && value !== 'idle' && value !== 'do_not_disturb') {
    throw new Error('Companion availability state row is invalid');
  }
  return value;
}

function parseMessage(value: unknown): SubstrateMessage {
  if (!isRecord(value)
    || typeof value.id !== 'string'
    || typeof value.channelId !== 'string'
    || typeof value.channelType !== 'string'
    || typeof value.authorId !== 'string'
    || typeof value.authorName !== 'string'
    || typeof value.content !== 'string'
    || typeof value.timestamp !== 'string') {
    throw new Error('Companion protected message row is invalid');
  }
  const timestamp = new Date(value.timestamp);
  if (!Number.isFinite(timestamp.getTime())) {
    throw new Error('Companion protected message timestamp is invalid');
  }
  return { ...(value as unknown as SubstrateMessage), timestamp };
}

function parseQueuedMessage(row: QueuedMessageRow): QueuedCompanionMessage {
  const phase = QUEUED_MESSAGE_PHASES.find(known => known === row.phase);
  if (!phase) throw new Error('Companion protected message phase is invalid');
  return {
    sequence: safeInteger(row.sequence, 'queue sequence'),
    enqueuedAtMs: safeInteger(row.enqueued_at_ms, 'enqueuedAtMs'),
    message: parseMessage(row.message_json),
    phase,
    attempts: safeInteger(row.attempts, 'attempts'),
    firstHandledAtMs: row.first_handled_at_ms === null
      ? null
      : safeInteger(row.first_handled_at_ms, 'firstHandledAtMs'),
  };
}

export class PostgresCompanionAvailabilityStore implements CompanionAvailabilityStorePort {
  private constructor(private readonly pool: Pool) {}

  static async connect(
    databaseUrl: string,
    options: { schema?: string; role?: string } = {},
  ): Promise<PostgresCompanionAvailabilityStore> {
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'companion-availability',
      allowExitOnIdle: true,
      schema: options.schema,
      role: options.role,
    });
    await ensurePostgresSchema(pool, POSTGRES_COMPANION_AVAILABILITY_MIGRATIONS);
    return new PostgresCompanionAvailabilityStore(pool);
  }

  async readState(): Promise<CompanionAvailabilitySnapshot> {
    const row = await queryOne<AvailabilityRow>(this.pool, `
      SELECT state, since_ms, revision
      FROM companion_availability_state
      WHERE singleton_id = 1
    `);
    if (!row) throw new Error('Companion availability singleton row is missing');
    return {
      state: parseState(row.state),
      sinceMs: safeInteger(row.since_ms, 'sinceMs'),
      revision: safeInteger(row.revision, 'revision'),
    };
  }

  async writeState(snapshot: CompanionAvailabilitySnapshot): Promise<void> {
    const state = parseState(snapshot.state);
    const sinceMs = safeInteger(snapshot.sinceMs, 'sinceMs');
    const revision = safeInteger(snapshot.revision, 'revision');
    const result = await this.pool.query(`
      UPDATE companion_availability_state
      SET state = $1, since_ms = $2, revision = $3
      WHERE singleton_id = 1
        AND revision < $3
    `, [state, sinceMs, revision]);
    if (result.rowCount !== 1) throw new Error('Companion availability singleton update failed');
  }

  async enqueue(
    message: SubstrateMessage,
    enqueuedAtMs: number,
  ): Promise<'enqueued' | 'duplicate'> {
    const normalizedEnqueuedAtMs = safeInteger(enqueuedAtMs, 'enqueuedAtMs');
    const result = await this.pool.query(`
      INSERT INTO companion_protected_message_queue (
        channel_id, message_id, enqueued_at_ms, message_json
      ) VALUES ($1, $2, $3, $4::jsonb)
      ON CONFLICT (channel_id, message_id) DO NOTHING
      RETURNING sequence
    `, [message.channelId, message.id, normalizedEnqueuedAtMs, JSON.stringify(message)]);
    return result.rowCount === 1 ? 'enqueued' : 'duplicate';
  }

  async listPending(
    limit: number,
    heldChannelIds: readonly string[],
  ): Promise<QueuedCompanionMessage[]> {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error('Companion availability queue limit must be a positive integer');
    }
    const rows = await queryRows<QueuedMessageRow>(this.pool, `
      SELECT ${QUEUED_MESSAGE_COLUMNS}
      FROM companion_protected_message_queue
      WHERE phase IN ${PENDING_PHASES} AND NOT (channel_id = ANY($2::text[]))
      ORDER BY sequence ASC
      LIMIT $1
    `, [limit, heldChannelIds]);
    return rows.map(parseQueuedMessage);
  }

  async hasPendingAhead(channelId: string, order: QueuedMessageOrder): Promise<boolean> {
    const row = await queryOne<{ pending: boolean }>(this.pool, `
      SELECT EXISTS (
        SELECT 1 FROM companion_protected_message_queue
        WHERE phase IN ${PENDING_PHASES}
          AND (channel_id = $1 OR (
            attempts = 0
            AND enqueued_at_ms <= $2
            AND NOT (channel_id = ANY($3::text[]))
          ))
      ) AS pending
    `, [
      channelId,
      safeInteger(order.protectedUntilMs, 'protectedUntilMs'),
      order.heldChannelIds,
    ]);
    if (!row || typeof row.pending !== 'boolean') {
      throw new Error('Companion availability queue status row is invalid');
    }
    return row.pending;
  }

  async recoverInterrupted(): Promise<void> {
    await this.pool.query(`
      UPDATE companion_protected_message_queue
      SET phase = CASE phase WHEN 'reply_begun' THEN 'abandoned' ELSE 'interrupted' END
      WHERE phase IN ('handling', 'reply_begun')
    `);
  }

  async acceptHandling(
    message: SubstrateMessage,
    acceptedAtMs: number,
  ): Promise<QueuedCompanionMessage | null> {
    const row = await queryOne<QueuedMessageRow>(this.pool, `
      INSERT INTO companion_protected_message_queue (
        channel_id, message_id, enqueued_at_ms, message_json, phase, attempts, first_handled_at_ms
      ) VALUES ($1, $2, $3, $4::jsonb, 'handling', 1, $3)
      ON CONFLICT (channel_id, message_id) DO NOTHING
      RETURNING ${QUEUED_MESSAGE_COLUMNS}
    `, [
      message.channelId,
      message.id,
      safeInteger(acceptedAtMs, 'acceptedAtMs'),
      JSON.stringify(message),
    ]);
    return row ? parseQueuedMessage(row) : null;
  }

  async beginHandling(
    queued: QueuedCompanionMessage,
    begunAtMs: number,
  ): Promise<QueuedCompanionMessage | null> {
    const row = await queryOne<QueuedMessageRow>(this.pool, `
      UPDATE companion_protected_message_queue
      SET phase = 'handling',
        attempts = attempts + 1,
        first_handled_at_ms = COALESCE(first_handled_at_ms, $3),
        message_json = $4::jsonb
      WHERE sequence = $1 AND attempts = $2 AND phase IN ('waiting', 'interrupted')
      RETURNING ${QUEUED_MESSAGE_COLUMNS}
    `, [
      queued.sequence,
      queued.attempts,
      safeInteger(begunAtMs, 'begunAtMs'),
      JSON.stringify(queued.message),
    ]);
    return row ? parseQueuedMessage(row) : null;
  }

  async absorbHandling(
    kept: QueuedCompanionMessage,
    bundle: SubstrateMessage,
    absorbed: readonly QueuedCompanionMessage[],
  ): Promise<boolean> {
    const result = await this.pool.query(`
      WITH kept AS (
        UPDATE companion_protected_message_queue
        SET message_json = $3::jsonb
        WHERE sequence = $1 AND attempts = $2 AND phase = 'handling'
        RETURNING sequence
      ), absorbed AS (
        DELETE FROM companion_protected_message_queue
        WHERE sequence = ANY($4::bigint[]) AND EXISTS (SELECT 1 FROM kept)
      )
      SELECT sequence FROM kept
    `, [kept.sequence, kept.attempts, JSON.stringify(bundle), absorbed.map(entry => entry.sequence)]);
    return result.rowCount === 1;
  }

  async markReplyBegun(queued: QueuedCompanionMessage): Promise<boolean> {
    const result = await this.pool.query(`
      UPDATE companion_protected_message_queue
      SET phase = 'reply_begun'
      WHERE sequence = $1 AND attempts = $2 AND phase = 'handling'
    `, [queued.sequence, queued.attempts]);
    return result.rowCount === 1;
  }

  async releaseHandling(queued: QueuedCompanionMessage): Promise<void> {
    await this.pool.query(`
      UPDATE companion_protected_message_queue
      SET phase = 'interrupted'
      WHERE sequence = $1 AND attempts = $2 AND phase IN ('handling', 'reply_begun')
    `, [queued.sequence, queued.attempts]);
  }

  async remove(queued: QueuedCompanionMessage): Promise<boolean> {
    const result = await this.pool.query(
      'DELETE FROM companion_protected_message_queue WHERE sequence = $1 AND attempts = $2',
      [queued.sequence, queued.attempts],
    );
    return result.rowCount === 1;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
