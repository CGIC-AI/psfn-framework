import type { Pool } from 'pg';
import {
  createPostgresPool,
  ensurePostgresSchema,
  executeQuery,
  queryOne,
  queryRows,
} from '../postgres.js';
import { POSTGRES_REFLECTION_MIGRATIONS } from '../postgres/migrations.js';
import type {
  RecentReflectionRun,
  ReflectionActivity,
  ReflectionMetacognitionJournalEntry,
  ReflectionMetacognitionMirrorStore,
} from '../journals/reflection-metacognition-journal.js';

/** jsonb refuses NUL characters and half surrogate pairs; both can occur in what a model wrote. */
function toJson(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, item: unknown) => (
    typeof item === 'string' ? item.replaceAll('\u0000', '').toWellFormed() : item
  ));
}

const JOURNAL_ID_COLUMNS = {
  daily: 'daily_journal_entry_id',
  reflection: 'reflection_journal_entry_id',
} as const;

export class PostgresReflectionMetacognitionMirrorStore implements ReflectionMetacognitionMirrorStore {
  private constructor(private readonly pool: Pool) {}

  static async connect(
    databaseUrl: string,
    options: { schema?: string; role?: string } = {},
  ): Promise<PostgresReflectionMetacognitionMirrorStore> {
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'psfn-reflections',
      allowExitOnIdle: true,
      schema: options.schema,
      role: options.role,
    });
    return await PostgresReflectionMetacognitionMirrorStore.fromPool(pool);
  }

  static async fromPool(pool: Pool): Promise<PostgresReflectionMetacognitionMirrorStore> {
    await ensurePostgresSchema(pool, POSTGRES_REFLECTION_MIGRATIONS);
    return new PostgresReflectionMetacognitionMirrorStore(pool);
  }

  async mirrorEntry(entry: ReflectionMetacognitionJournalEntry): Promise<void> {
    await executeQuery(this.pool, `
      INSERT INTO reflections (
        id,
        kind,
        occurred_at,
        template_id,
        template_name,
        execution_source,
        initiator_surface,
        initiated_by,
        reason,
        channel_id,
        send_to_discord_effective,
        mode,
        internal_state_snapshot_ref,
        metacognitive_flags,
        reflection_journal_entry_id,
        daily_journal_entry_id,
        process_id,
        mutation_before,
        mutation_after,
        prompt,
        reflection,
        deliberation,
        substrate_boundary,
        substrate_provenance_refs,
        payload,
        mirrored_at
      ) VALUES (
        $1,
        $2,
        $3,
        $4,
        $5,
        $6,
        $7,
        $8,
        $9,
        $10,
        $11,
        $12,
        $13,
        $14::jsonb,
        $15,
        $16,
        $17,
        $18::jsonb,
        $19::jsonb,
        $20,
        $21,
        $22::jsonb,
        $23,
        $24::jsonb,
        $25::jsonb,
        $26
      )
      ON CONFLICT (id) DO UPDATE SET
        kind = excluded.kind,
        occurred_at = excluded.occurred_at,
        template_id = excluded.template_id,
        template_name = excluded.template_name,
        execution_source = excluded.execution_source,
        initiator_surface = excluded.initiator_surface,
        initiated_by = excluded.initiated_by,
        reason = excluded.reason,
        channel_id = excluded.channel_id,
        send_to_discord_effective = excluded.send_to_discord_effective,
        mode = excluded.mode,
        internal_state_snapshot_ref = excluded.internal_state_snapshot_ref,
        metacognitive_flags = excluded.metacognitive_flags,
        reflection_journal_entry_id = excluded.reflection_journal_entry_id,
        daily_journal_entry_id = excluded.daily_journal_entry_id,
        process_id = excluded.process_id,
        mutation_before = excluded.mutation_before,
        mutation_after = excluded.mutation_after,
        prompt = excluded.prompt,
        reflection = excluded.reflection,
        deliberation = excluded.deliberation,
        substrate_boundary = excluded.substrate_boundary,
        substrate_provenance_refs = excluded.substrate_provenance_refs,
        payload = excluded.payload,
        mirrored_at = excluded.mirrored_at
    `, [
      entry.id,
      entry.kind,
      entry.occurredAt,
      entry.templateId ?? null,
      entry.templateName ?? null,
      entry.executionSource ?? null,
      entry.initiatorSurface,
      entry.initiatedBy,
      entry.reason ?? null,
      entry.channelId ?? null,
      entry.sendToDiscordEffective ?? null,
      entry.mode ?? null,
      entry.internalStateSnapshotRef ?? null,
      toJson(entry.metacognitiveFlags ?? []),
      entry.reflectionJournalEntryId ?? null,
      entry.dailyJournalEntryId ?? null,
      entry.processId ?? null,
      toJson(entry.mutationBefore),
      toJson(entry.mutationAfter),
      entry.prompt ?? null,
      entry.reflection ?? null,
      toJson(entry.deliberation),
      entry.substrateBoundary ?? null,
      toJson(entry.substrateProvenanceRefs ?? []),
      toJson(entry),
      new Date().toISOString(),
    ]);
  }

  async findMirroredIds(ids: readonly string[]): Promise<Set<string>> {
    const rows = await queryRows<{ id: string }>(
      this.pool,
      'SELECT id FROM reflections WHERE id = ANY($1::text[])',
      [ids],
    );
    return new Set(rows.map(row => row.id));
  }

  async listRecentRuns(
    journal: 'daily' | 'reflection',
    limit: number,
  ): Promise<RecentReflectionRun[]> {
    const idColumn = JOURNAL_ID_COLUMNS[journal];
    return await queryRows<RecentReflectionRun>(this.pool, `
      SELECT
        ${idColumn} AS id,
        template_id AS "templateId",
        channel_id AS "channelId",
        mode,
        execution_source AS "executionSource",
        occurred_at AS "createdAt",
        reflection
      FROM reflections
      WHERE ${idColumn} IS NOT NULL
      ORDER BY occurred_at DESC, id DESC
      LIMIT $1
    `, [limit]);
  }

  async readLastRunTimes(): Promise<Map<string, number>> {
    const rows = await queryRows<{ template_id: string; last_run_at: string }>(this.pool, `
      SELECT template_id, max(occurred_at) AS last_run_at
      FROM reflections
      WHERE kind = 'reflection_run'
      GROUP BY template_id
    `);
    return new Map(rows.map(row => [row.template_id, Date.parse(row.last_run_at)]));
  }

  async readActivity(): Promise<ReflectionActivity> {
    const row = await queryOne<{
      metacognition_count: string;
      metacognition_latest_at: string | null;
      daily_count: string;
      daily_latest_at: string | null;
      reflection_count: string;
      reflection_latest_at: string | null;
    }>(this.pool, `
      SELECT
        count(*) AS metacognition_count,
        max(occurred_at) AS metacognition_latest_at,
        count(daily_journal_entry_id) AS daily_count,
        max(occurred_at) FILTER (WHERE daily_journal_entry_id IS NOT NULL) AS daily_latest_at,
        count(reflection_journal_entry_id) AS reflection_count,
        max(occurred_at) FILTER (WHERE reflection_journal_entry_id IS NOT NULL) AS reflection_latest_at
      FROM reflections
    `);
    if (!row) throw new Error('The reflections table returned no activity row');
    return {
      metacognition: {
        count: Number(row.metacognition_count),
        latestAt: row.metacognition_latest_at,
      },
      daily: { count: Number(row.daily_count), latestAt: row.daily_latest_at },
      reflection: { count: Number(row.reflection_count), latestAt: row.reflection_latest_at },
    };
  }
}
