import { describe, expect, it } from 'vitest';

import {
  POSTGRES_AUDIT_MIGRATIONS,
  POSTGRES_CONTACT_MIGRATIONS,
  POSTGRES_BACKGROUND_WORK_MIGRATIONS,
  POSTGRES_ENROLLMENT_MIGRATIONS,
  POSTGRES_INTENTION_MIGRATIONS,
  POSTGRES_INTROSPECTION_MIGRATIONS,
  POSTGRES_MEMORY_MIGRATIONS,
  POSTGRES_MODEL_USAGE_MIGRATIONS,
  POSTGRES_TRANSCRIPT_MIGRATIONS,
  POSTGRES_SHARED_ALL_MIGRATION_VERSIONS,
  POSTGRES_SHARED_BASE_MIGRATION_VERSIONS,
  POSTGRES_SHARED_MIGRATIONS,
  POSTGRES_SHARED_WIKI_MIGRATIONS,
  POSTGRES_PARTNER_AFFECT_SHADOW_MIGRATIONS,
  POSTGRES_ANALYSIS_WORKBENCH_TRACE_MIGRATIONS,
  POSTGRES_HEALTH_EVENT_MIGRATIONS,
  POSTGRES_HUMAN_ESCALATION_MIGRATIONS,
  POSTGRES_AUTOMATA_MIGRATIONS,
  POSTGRES_AUTOMATA_ROLLBACK_MIGRATIONS,
  POSTGRES_COGSEC_BLIND_REVIEW_MIGRATIONS,
} from './migrations.js';
import { MODEL_USAGE_RUNTIME_LANE_CLASSES } from '../../shared/telemetry/model-usage-attribution.js';
import { RUNTIME_LANE_CLASSES } from '../../shared/contracts/runtime-lanes.js';

function migrationSql(statements: readonly string[]): string {
  return statements.join('\n');
}

function expectAddColumn(sql: string, table: string, column: string): void {
  expect(sql).toContain(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column}`);
}

describe('Postgres live schema migrations', () => {
  it('persists resumable per-stage conversational maintenance checkpoints', () => {
    const sql = migrationSql(POSTGRES_TRANSCRIPT_MIGRATIONS);
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS session_conversational_workset');
    expect(sql).toContain("completed_stages JSONB NOT NULL DEFAULT '[]'::jsonb");
    expectAddColumn(sql, 'session_conversational_workset', 'completed_stages');
    expectAddColumn(sql, 'session_conversational_workset', 'failed_stage');
    expectAddColumn(sql, 'session_conversational_workset', 'failure_message');
    expectAddColumn(sql, 'session_conversational_workset', 'failed_at_ms');
    expectAddColumn(sql, 'session_conversational_workset', 'failure_count');
    expectAddColumn(sql, 'session_conversational_workset', 'retry_after_ms');
    expectAddColumn(sql, 'session_conversational_workset', 'quarantined_revision');
    expectAddColumn(sql, 'session_conversational_workset', 'quarantined_at_ms');
  });

  it('drops the retired Buzz recovery tables from the gateway schema idempotently', () => {
    const retiredTables = [
      'buzz_inbound_recovery',
      'buzz_replay_checkpoints',
      'buzz_room_memberships',
      'buzz_causal_events',
    ];
    const tail = POSTGRES_AUDIT_MIGRATIONS.slice(-retiredTables.length).map(statement => statement.trim());
    expect(tail).toEqual(retiredTables.map(table => `DROP TABLE IF EXISTS ${table};`));
    expect(migrationSql(POSTGRES_AUDIT_MIGRATIONS)).not.toContain('CASCADE');
  });

  it('keeps the combined shared-schema ledger unique and sequential across both chains', () => {
    const registeredVersions = [
      ...POSTGRES_SHARED_MIGRATIONS,
      ...POSTGRES_SHARED_WIKI_MIGRATIONS,
    ]
      .flatMap(statement => {
        const match = /INSERT INTO shared_schema_migrations[\s\S]*?VALUES \((\d+),/.exec(statement);
        return match?.[1] === undefined ? [] : [Number(match[1])];
      })
      .sort((left, right) => left - right);

    expect(registeredVersions).toEqual([...POSTGRES_SHARED_ALL_MIGRATION_VERSIONS]);
    // Strictly ascending with no repeats. Contiguity is deliberately NOT
    // asserted: concurrent lanes reserve version slots before they land, and a
    // gap is what a reservation looks like from the branch that did not take it
    // (version 20 is the ICP lifecycle lane's; 21 is this chain's fleet health
    // and escalation tables). What must never happen is two chains claiming the
    // same number — a ledger that records one applied version for two different
    // sets of DDL tells a deployment it is migrated when it is not — and that is
    // exactly what this checks.
    for (let index = 1; index < registeredVersions.length; index += 1) {
      expect(registeredVersions[index]).toBeGreaterThan(registeredVersions[index - 1]!);
    }
  });

  it('adds the Blind Reviewer gate-savings counter additively, after its table', () => {
    const sql = migrationSql(POSTGRES_COGSEC_BLIND_REVIEW_MIGRATIONS);

    expectAddColumn(
      sql,
      'cogsec_blind_review_state',
      'model_calls_avoided BIGINT NOT NULL DEFAULT 0',
    );
    expectAddColumn(
      sql,
      'cogsec_blind_review_state',
      'model_calls_avoided_at_ms BIGINT NOT NULL DEFAULT 0',
    );
    // A post-hoc CHECK is not idempotent on its own: `CREATE TABLE IF NOT
    // EXISTS` never revisits an existing table's constraints, so the floor is
    // dropped by name before it is added, exactly as the other alters here do.
    expect(sql).toContain(
      'DROP CONSTRAINT IF EXISTS cogsec_blind_review_state_model_calls_avoided_check',
    );
    expect(sql).toContain(
      'ADD CONSTRAINT cogsec_blind_review_state_model_calls_avoided_check\n      CHECK (model_calls_avoided >= 0)',
    );
    expect(sql).toContain(
      'DROP CONSTRAINT IF EXISTS cogsec_blind_review_state_model_calls_avoided_at_ms_check',
    );
    // A zero count can never carry a non-zero clock reading: the counter and
    // its "last avoided" timestamp start together.
    expect(sql).toContain('model_calls_avoided > 0 OR model_calls_avoided_at_ms = 0');

    // Ledger discipline for an unversioned companion chain: the column alters
    // must follow the CREATE TABLE they extend, or a fresh database applies
    // them against a table that does not exist yet.
    const createdAt = POSTGRES_COGSEC_BLIND_REVIEW_MIGRATIONS.findIndex(statement => (
      statement.includes('CREATE TABLE IF NOT EXISTS cogsec_blind_review_state')
    ));
    const alteredAt = POSTGRES_COGSEC_BLIND_REVIEW_MIGRATIONS.findIndex(statement => (
      statement.includes('ADD COLUMN IF NOT EXISTS model_calls_avoided ')
    ));
    const constrainedAt = POSTGRES_COGSEC_BLIND_REVIEW_MIGRATIONS.findIndex(statement => (
      statement.includes('ADD CONSTRAINT cogsec_blind_review_state_model_calls_avoided_check')
    ));
    expect(createdAt).toBeGreaterThanOrEqual(0);
    expect(alteredAt).toBeGreaterThan(createdAt);
    expect(constrainedAt).toBeGreaterThan(alteredAt);

    // The counter is columnar and cumulative, so nothing may backfill it: an
    // existing deployment upgrades in place with the zero default.
    expect(sql).not.toContain('UPDATE cogsec_blind_review_state');
  });

  it('retains social-desire settlement identities across desire deletion and recreation', () => {
    const sql = migrationSql(POSTGRES_INTENTION_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS social_desire_settlements');
    expect(sql).not.toContain(
      'contact_id TEXT NOT NULL REFERENCES social_desires(contact_id) ON DELETE CASCADE',
    );
    expect(sql).toContain(
      'DROP CONSTRAINT IF EXISTS social_desire_settlements_contact_id_fkey',
    );
  });

  it('keeps social-impulse choices content-free and limits durable dyads to companion DMs', () => {
    const sql = migrationSql(POSTGRES_INTENTION_MIGRATIONS);
    const tableSql = POSTGRES_INTENTION_MIGRATIONS.find(statement => (
      statement.includes('CREATE TABLE IF NOT EXISTS social_impulse_outreach_opportunities')
    ));

    expect(tableSql).toBeDefined();
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS social_impulse_outreach_opportunities');
    expect(sql).toContain("mode_at_creation IN ('off', 'shadow', 'on')");
    expect(sql).toContain("opportunity_id ~ '^felt-impulse:would_message:[0-9]+$'");
    expect(sql).toContain("destination_kind = 'open_companion_dyad'");
    expect(sql).toContain("channel_type IN ('discord', 'buzz')");
    expect(sql).toContain("'psfn-amica', 'companion', 'companion-ui'");
    expect(tableSql).not.toContain('private_intent');
    expect(tableSql).not.toContain('message_content');
  });

  it('creates a companion-private leased background-work queue with fail-closed states', () => {
    const sql = migrationSql(POSTGRES_BACKGROUND_WORK_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS agent_background_work_jobs');
    expect(sql).toContain('idempotency_key TEXT NOT NULL UNIQUE');
    expect(sql).toContain('payload_fingerprint TEXT NOT NULL');
    expect(sql).toContain("'emotion_appraisal'");
    expect(sql).toContain("'stale_discarded'");
    expect(sql).toContain("'effect_outcome_unknown'");
    expect(sql).toContain("'model_budget_refused'");
    expect(sql).toContain('deferred_from_available_at_ms BIGINT');
    expect(sql).toContain('lease_expiry_count INTEGER NOT NULL DEFAULT 0');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS agent_background_work_foreground_leases');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS agent_background_work_handoffs');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS agent_background_work_effect_receipts');
    expect(sql).toContain("state = 'running' AND lease_owner IS NOT NULL");
    expect(sql).toContain("state <> 'running' AND lease_owner IS NULL");
    expect(sql).toContain('idx_agent_background_work_one_running_per_session');
    expect(sql).toContain("WHERE state = 'running'");
    expect(sql).toContain('idx_agent_background_work_runnable');
    expect(sql).toContain('idx_agent_background_work_terminal_retention');
    expect(sql).toContain("WHERE state IN ('succeeded', 'failed', 'stale_discarded')");
  });

  it('creates append-only introspection landmark and audit-decision ledgers', () => {
    const sql = migrationSql(POSTGRES_INTROSPECTION_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS introspection_landmarks');
    expect(sql).toContain('UNIQUE (id, source_ref)');
    expect(sql).toContain("CHECK (divergence_type IN ('affective', 'substantive'))");
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS introspection_audit_decisions');
    expect(sql).toContain('source_ref TEXT PRIMARY KEY');
    expect(sql).toContain("CHECK (outcome IN ('no_divergence', 'below_confidence', 'landmark_created'))");
    expect(sql).toContain('FOREIGN KEY (landmark_id, source_ref)');
    expect(sql).toContain('REFERENCES introspection_landmarks(id, source_ref)');
    expect(sql).toContain("CHECK (provenance_json <> '{}'::jsonb)");
    expect(sql).toContain('CHECK (octet_length(provenance_json::text) <= 65536)');
    expect(sql).toContain('CREATE OR REPLACE FUNCTION reject_introspection_ledger_mutation()');
    expect(sql).toContain("IF TG_OP IN ('UPDATE', 'DELETE', 'TRUNCATE')");
    expect(sql).toContain('CREATE TRIGGER introspection_landmarks_append_only');
    expect(sql).toContain('CREATE TRIGGER introspection_landmarks_no_truncate');
    expect(sql).toContain('CREATE TRIGGER introspection_audit_decisions_append_only');
    expect(sql).toContain('CREATE TRIGGER introspection_audit_decisions_no_truncate');
  });

  it('installs the Automata Bus after the run registry with an explicit rollback contract', () => {
    const sql = migrationSql(POSTGRES_AUTOMATA_MIGRATIONS);

    expect(sql.indexOf("WHERE extension.extname = 'vector'")).toBeLessThan(
      sql.indexOf('CREATE TABLE IF NOT EXISTS automata_bus_finding_vectors'),
    );
    expect(sql.indexOf('CREATE TABLE IF NOT EXISTS automata_runs')).toBeLessThan(
      sql.indexOf('CREATE TABLE IF NOT EXISTS automata_bus_events'),
    );
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS automata_bus_current_findings');
    expect(sql).toContain('CREATE TRIGGER automata_bus_events_append_only');
    expect(sql).toContain('CREATE TRIGGER automata_bus_events_no_truncate');
    expect(POSTGRES_AUTOMATA_ROLLBACK_MIGRATIONS).toEqual([
      'DROP TABLE IF EXISTS automata_exact_session_purge_sagas',
      'DROP TABLE IF EXISTS automata_retention_audit_events',
      'DROP TABLE IF EXISTS automata_session_classifications',
      'DROP FUNCTION IF EXISTS reject_automata_retention_history_mutation()',
      'DROP TABLE IF EXISTS automata_bus_vector_lag',
      'DROP TABLE IF EXISTS automata_bus_finding_vectors',
      'DROP TABLE IF EXISTS automata_bus_vector_state',
      'DROP TABLE IF EXISTS automata_bus_current_findings',
      'DROP TABLE IF EXISTS automata_bus_events',
      'DROP FUNCTION IF EXISTS reject_automata_bus_event_mutation()',
    ]);
  });

  it('installs append-only retention history and restartable exact-purge recovery', () => {
    const sql = migrationSql(POSTGRES_AUTOMATA_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS automata_session_classifications');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS automata_retention_audit_events');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS automata_exact_session_purge_sagas');
    expect(sql).toContain('CREATE TRIGGER automata_session_classifications_append_only');
    expect(sql).toContain('CREATE TRIGGER automata_session_classifications_no_truncate');
    expect(sql).toContain('CREATE TRIGGER automata_retention_audit_events_append_only');
    expect(sql).toContain('CREATE TRIGGER automata_retention_audit_events_no_truncate');
  });

  it('upgrades existing l2 memory tables with scoped memory columns before indexed use', () => {
    const sql = migrationSql(POSTGRES_MEMORY_MIGRATIONS);

    for (const column of [
      'formation_vad',
      'scope_ref_kind',
      'scope_ref_id',
      'scope_ref_label',
      'scope_tags',
      'provenance_refs',
      'retention_class',
      'sensitivity',
      'consent_flags',
      'contact_id',
      'deleted_at',
      'deleted_by',
      'delete_reason',
    ]) {
      expectAddColumn(sql, 'l2_memories', column);
    }

    expect(sql.indexOf('ALTER TABLE l2_memories ADD COLUMN IF NOT EXISTS scope_ref_kind')).toBeLessThan(
      sql.indexOf('CREATE INDEX IF NOT EXISTS idx_l2_memories_scope_ref'),
    );
    expect(sql.indexOf('ALTER TABLE l2_memories ADD COLUMN IF NOT EXISTS contact_id')).toBeLessThan(
      sql.indexOf('CREATE INDEX IF NOT EXISTS idx_l2_memories_contact'),
    );
    expect(sql).toContain("scope_tags JSONB NOT NULL DEFAULT '[]'::jsonb");
    expect(sql).toContain("sensitivity TEXT NOT NULL DEFAULT 'personal'");
    expect(sql).toContain("consent_flags JSONB NOT NULL DEFAULT '{}'::jsonb");
  });

  it('cuts legacy contact profile prose over to versioned Recent Contact Shape rows', () => {
    const sql = migrationSql(POSTGRES_MEMORY_MIGRATIONS);

    expect(sql).toContain("to_regclass('contact_profiles')");
    expect(sql).toContain('ALTER TABLE contact_profiles RENAME TO recent_contact_shapes');
    expect(sql).toContain(
      'ADD COLUMN IF NOT EXISTS schema_version INTEGER NOT NULL DEFAULT 0',
    );
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS fresh_until BIGINT');
    expect(sql).toContain('SET fresh_until = updated_at');
    expect(sql).toContain('CHECK (schema_version IN (0, 1))');
  });

  it('creates the episode message-claim table with a one-live-claim-per-message unique index', () => {
    const sql = migrationSql(POSTGRES_MEMORY_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS l01_episode_message_claims');
    expect(sql).toContain('PRIMARY KEY (episode_id, claim_key)');
    expect(sql).toContain("CHECK (status IN ('active', 'transferred'))");
    expect(sql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_l01_episode_message_claims_active_key '
      + "ON l01_episode_message_claims(claim_key) WHERE status = 'active';",
    );
    // Claims reference episodes, so the episode table must be created first.
    expect(sql.indexOf('CREATE TABLE IF NOT EXISTS l01_episodes')).toBeLessThan(
      sql.indexOf('CREATE TABLE IF NOT EXISTS l01_episode_message_claims'),
    );
  });

  it('records episode first-person authorship without guessing legacy rows', () => {
    const sql = migrationSql(POSTGRES_MEMORY_MIGRATIONS);

    expectAddColumn(sql, 'l01_episodes', 'affect_authorship');
    expectAddColumn(sql, 'l01_episodes', 'meaning_authorship');
    expect(sql).toContain('l01_episodes_affect_authorship_check');
    expect(sql).toContain('l01_episodes_meaning_authorship_check');
    expect(sql).toContain("affect_authorship IN ('none', 'companion', 'companion_preserved')");
    expect(sql).toContain("meaning_authorship IN ('none', 'companion', 'companion_preserved')");
    expect(sql).not.toContain('UPDATE l01_episodes SET affect_authorship');
    expect(sql).not.toContain('UPDATE l01_episodes SET meaning_authorship');
  });

  it('records rebuildable episode embedding provenance and failure state', () => {
    const sql = migrationSql(POSTGRES_MEMORY_MIGRATIONS);

    for (const column of [
      'embedding_document_schema TEXT',
      'embedding_provider TEXT',
      'embedding_model TEXT',
      'embedding_dimensions INTEGER',
      'embedding_document_hash TEXT',
      'embedding_source_updated_at TIMESTAMPTZ',
      'embedding_indexed_at TIMESTAMPTZ',
      'embedding_attempted_at TIMESTAMPTZ',
      'embedding_last_error TEXT',
    ]) {
      expectAddColumn(sql, 'l01_episodes', column.split(' ')[0] ?? column);
      expect(sql).toContain(column);
    }
    expect(sql).toContain('l01_episodes_embedding_dimensions_check');
    expect(sql).toContain('l01_episodes_embedding_document_hash_check');
  });

  it('upgrades existing contact tables and creates social graph tables for companion DBs', () => {
    const sql = migrationSql(POSTGRES_CONTACT_MIGRATIONS);

    for (const column of [
      'nickname',
      'notes',
      'timezone',
      'channel_identities',
      'conversation_channels',
      'emotional_time_series',
      'is_machine_intelligence',
      'trust_version',
      'contact_authority_version',
      'contact_lifecycle_state',
      'contact_restore_state',
    ]) {
      expectAddColumn(sql, 'contacts', column);
    }

    for (const column of [
      'introduced_at_place_id',
      'introduced_at_world',
      'introduced_via',
    ]) {
      expectAddColumn(sql, 'contact_channel_ids', column);
    }

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS social_graph_entities');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS social_relationship_edges');
    expect(sql).toContain('contact_id TEXT UNIQUE');
    expect(sql).toContain('evidence_memory_ids JSONB NOT NULL DEFAULT');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS contact_lifecycle_intents');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS contact_lifecycle_target_locks');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS contact_lifecycle_results');
    expect(sql).toContain('identity_version BIGINT NOT NULL DEFAULT 1');
    expect(sql).toContain("ownership_state IN ('unverified', 'verified', 'deleted', 'quarantined')");
    expect(sql).toContain('verification_digest');
    expect(sql).toContain('idx_contact_lifecycle_active_target');
    expect(sql).toContain('committed_contact_version BIGINT');
    expect(sql).toContain("NEW.phase = 'gateway_finalize_pending'");
  });

  it('extends the shared chain with companion_presence as versioned migration 2 (W5a)', () => {
    const sql = migrationSql(POSTGRES_SHARED_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS companion_presence');
    expect(sql).toContain('companion_id UUID PRIMARY KEY');
    expect(sql).toContain("CHECK (kind IN ('physical', 'virtual'))");
    expect(sql).toContain('since TIMESTAMPTZ NOT NULL DEFAULT now()');
    expect(sql).toContain('updated_at TIMESTAMPTZ NOT NULL DEFAULT now()');
    // Co-presence read path is always keyed by (site_id, place_id).
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS idx_companion_presence_place');
    expect(sql).toContain('ON companion_presence (site_id, place_id)');

    // The versioned ledger chain stays intact: ledger first, then baseline,
    // then the presence version.
    expect(sql.indexOf('CREATE TABLE IF NOT EXISTS shared_schema_migrations')).toBeLessThan(
      sql.indexOf("VALUES (1, 'shared-schema-baseline')"),
    );
    expect(sql.indexOf("VALUES (1, 'shared-schema-baseline')")).toBeLessThan(
      sql.indexOf('CREATE TABLE IF NOT EXISTS companion_presence'),
    );
    expect(sql).toContain("VALUES (2, 'companion-presence')");
  });

  it('keeps fleet maintenance scheduling authority content-free in shared migration 17', () => {
    const sql = migrationSql(POSTGRES_SHARED_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS fleet_maintenance_baton');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS fleet_maintenance_demands');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS fleet_maintenance_checkpoints');
    expect(sql).toContain("scope = 'heavy_nighttime_maintenance'");
    expect(sql).toContain('fencing_token BIGINT NOT NULL');
    expect(sql).toContain('holder_instance_id UUID');
    expect(sql).toContain('lease_expires_at_ms BIGINT');
    expect(sql).toContain("VALUES (17, 'fleet-heavy-maintenance-baton')");
    expect(sql).toContain("VALUES (18, 'fleet-maintenance-process-fencing')");
    expect(sql).not.toContain('message_content');
    expect(sql).not.toContain('memory_content');
  });

  it('adds restart-durable ICP autonomy state without sharing private candidate text', () => {
    const sharedSql = migrationSql(POSTGRES_SHARED_MIGRATIONS);
    const localSql = migrationSql(POSTGRES_INTENTION_MIGRATIONS);

    for (const table of [
      'icp_autonomy_invalidation_fences',
      'icp_availability_leases',
      'icp_conversation_episodes',
      'icp_dyads',
      'icp_dyad_deliveries',
      'icp_initiation_permits',
      'icp_fatigue_turn_reservations',
      'companion_social_pot',
    ]) {
      expect(sharedSql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(sharedSql).toContain("VALUES (4, 'icp-autonomy-control-plane')");
    expect(sharedSql).toContain("VALUES (5, 'icp-autonomy-invalidation-fences')");
    expect(sharedSql).toContain("VALUES (6, 'icp-fatigue-turn-reservations')");
    expect(sharedSql).toContain("VALUES (7, 'icp-fatigue-delivery-fence')");
    expect(sharedSql).toContain("VALUES (9, 'companion-social-pot')");
    expect(sharedSql).toContain("'delivering'");
    expect(sharedSql).toContain('participant_companion_ids UUID[] NOT NULL');
    expect(sharedSql).toContain('UNIQUE (candidate_id)');
    expect(sharedSql).toContain('idx_icp_initiation_permits_outstanding_pair');
    expect(sharedSql).toContain("WHERE status = 'issued'");
    expect(sharedSql).not.toContain('reason_summary');
    expect(sharedSql).not.toContain('continuation_task_kind');

    expect(localSql).toContain('CREATE TABLE IF NOT EXISTS icp_initiation_candidates');
    expect(localSql).toContain('reason_summary TEXT NOT NULL');
    expect(localSql).toContain('continuation_task_kind TEXT');
    expect(localSql).toContain('peer_contact_id TEXT NOT NULL');
    expect(sharedSql).toContain("VALUES (13, 'icp-operator-test-initiation-source')");
    expect(sharedSql).toContain("VALUES (14, 'icp-durable-dyads')");
    expect(sharedSql).toContain("VALUES (15, 'icp-open-dyad-continuation')");
    expect(sharedSql).toContain("VALUES (16, 'icp-dyad-participant-lifecycle')");
    expect(sharedSql).toContain('dyad_lifecycle_revision');
    const firstStateDefault = sharedSql.search(
      /ALTER COLUMN first_state_updated_at_ms\s+SET DEFAULT/u,
    );
    const secondStateDefault = sharedSql.search(
      /ALTER COLUMN second_state_updated_at_ms\s+SET DEFAULT/u,
    );
    expect(firstStateDefault).toBeGreaterThanOrEqual(0);
    expect(secondStateDefault).toBeGreaterThanOrEqual(0);
    expect(sharedSql).toContain('EXTRACT(EPOCH FROM clock_timestamp())');
    expect(firstStateDefault).toBeLessThan(
      sharedSql.indexOf('ALTER COLUMN first_state_updated_at_ms SET NOT NULL'),
    );
    expect(secondStateDefault).toBeLessThan(
      sharedSql.indexOf('ALTER COLUMN second_state_updated_at_ms SET NOT NULL'),
    );
    expect(sharedSql).toContain('provenance_conversation_ids UUID[] NOT NULL');
    expect(sharedSql).toContain('ICP dyad backfill rejected ambiguous pair/channel ownership');
    expect(sharedSql).toContain('ADD COLUMN IF NOT EXISTS dyad_id UUID');
    expect(sharedSql).not.toContain('ALTER COLUMN dyad_id SET NOT NULL');
    expect(sharedSql).not.toMatch(/UPDATE\s+(?:[^;]*transcript|transcript[^;]*UPDATE)/iu);
    expect(sharedSql).toContain("'operator_test'");
    expect(localSql).toContain("'operator_test'");
  });

  it('adds the gateway speaking-arbiter state as shared migration 10 (jp36.5.1.1)', () => {
    const sharedSql = migrationSql(POSTGRES_SHARED_MIGRATIONS);

    for (const table of [
      'speaking_room_episodes',
      'speaking_episode_participation',
      'speaking_reservations',
      'speaking_egress_leases',
    ]) {
      expect(sharedSql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    // At most one OPEN room episode per channel: the arbitration context.
    expect(sharedSql).toContain(
      'idx_speaking_room_episodes_open_channel',
    );
    // The exclusivity fence: at most one HELD egress lease per triggering event —
    // two companions never both send for one trigger (bible §20.1).
    expect(sharedSql).toContain('idx_speaking_egress_leases_one_held');
    expect(sharedSql).toContain("ON speaking_egress_leases (channel_id, trigger_event_id) WHERE status = 'held'");
    // Dedup: one reservation per (channel, source event, companion) (bible §8.1).
    expect(sharedSql).toContain('UNIQUE (channel_id, trigger_event_id, companion_id)');
    // The monotonic fencing token that stops a revived crashed holder double-sending.
    expect(sharedSql).toContain('UNIQUE (channel_id, trigger_event_id, fencing_token)');
    expect(sharedSql).toContain('fencing_token BIGINT NOT NULL CHECK (fencing_token >= 1)');
    // Content-free: no message text ever lands in the shared arbiter state.
    expect(sharedSql).not.toContain('message_text');
    // Ledger discipline: tables before the version registration, then version 10.
    expect(sharedSql.indexOf('CREATE TABLE IF NOT EXISTS speaking_room_episodes')).toBeLessThan(
      sharedSql.indexOf("VALUES (10, 'speaking-arbiter')"),
    );
    expect(sharedSql).toContain("VALUES (10, 'speaking-arbiter')");
    // The base shared chain stays pgvector-free (the arbiter needs no vectors).
    expect(sharedSql).not.toMatch(/vector/i);
  });

  it('adds the bounded room-participation lease as shared migration 19 (jp36.5.5)', () => {
    const sharedSql = migrationSql(POSTGRES_SHARED_MIGRATIONS);

    expect(sharedSql).toContain('CREATE TABLE IF NOT EXISTS room_participation_leases');
    // One durable membership per (companion, room).
    expect(sharedSql).toContain('PRIMARY KEY (companion_id, channel_id)');
    // The context watermark: what makes a message considered at most once.
    expect(sharedSql).toContain('watermark_message_id TEXT NOT NULL');
    expect(sharedSql).toContain('watermark_timestamp_ms BIGINT NOT NULL');
    // Content-free: no room text ever lands in the shared arbiter state.
    expect(sharedSql).not.toContain('message_text');
    // Ledger discipline: the table precedes its version registration.
    expect(sharedSql.indexOf('CREATE TABLE IF NOT EXISTS room_participation_leases'))
      .toBeLessThan(sharedSql.indexOf("VALUES (19, 'room-participation-lease')"));
    expect(sharedSql).toContain("VALUES (19, 'room-participation-lease')");
  });

  it('adds the non-expiring ICP lifecycle admission fence as shared migration 20 (h248l.9)', () => {
    const sharedSql = migrationSql(POSTGRES_SHARED_MIGRATIONS);

    // Additive on the EXISTING fence row, not a parallel membership registry.
    expect(sharedSql).toContain(
      'ADD COLUMN IF NOT EXISTS lifecycle_fenced BOOLEAN NOT NULL DEFAULT false',
    );
    expect(sharedSql).not.toContain('CREATE TABLE IF NOT EXISTS icp_lifecycle_admission');
    // Safe on a live deployment: every existing row defaults to "admitted",
    // which is the pre-migration behavior exactly.
    expect(sharedSql.indexOf('CREATE TABLE IF NOT EXISTS icp_autonomy_invalidation_fences'))
      .toBeLessThan(sharedSql.indexOf('ADD COLUMN IF NOT EXISTS lifecycle_fenced'));
    // Non-expiring by construction: no TTL, expiry, or clearing timestamp.
    expect(sharedSql).not.toContain('lifecycle_fenced_expires_at_ms');
    expect(sharedSql).not.toContain('lifecycle_fence_ttl');
    // Every transition advances the generation, so a fenced row is never pristine.
    expect(sharedSql).toContain('CHECK (NOT lifecycle_fenced OR generation > 0)');
    // Re-runnable: the CHECK is dropped before it is added.
    expect(sharedSql.indexOf(
      'DROP CONSTRAINT IF EXISTS icp_autonomy_invalidation_fences_lifecycle_evidence_check',
    )).toBeLessThan(sharedSql.indexOf(
      'ADD CONSTRAINT icp_autonomy_invalidation_fences_lifecycle_evidence_check',
    ));
    // Ledger discipline: the column precedes its version registration.
    expect(sharedSql.indexOf('ADD COLUMN IF NOT EXISTS lifecycle_fenced'))
      .toBeLessThan(sharedSql.indexOf("VALUES (20, 'icp-lifecycle-admission-fence')"));
    expect(sharedSql).toContain("VALUES (20, 'icp-lifecycle-admission-fence')");
  });

  it('binds the funding charge to the egress lease as shared migration 11 (jp36.5.3)', () => {
    const sharedSql = migrationSql(POSTGRES_SHARED_MIGRATIONS);

    // The crash-recovery charge column: the fatigue draw is recorded on the
    // fenced, correlation-keyed lease so a crash between draw and delivery leaves
    // the debit reconcilable off the lease instead of leaked.
    expect(sharedSql).toContain(
      'ADD COLUMN IF NOT EXISTS charged_units DOUBLE PRECISION NOT NULL DEFAULT 0',
    );
    expect(sharedSql).toContain('CHECK (charged_units >= 0)');
    // Idempotent constraint (re)creation, mirroring the breaker-state migration.
    expect(sharedSql).toContain(
      'DROP CONSTRAINT IF EXISTS speaking_egress_leases_charged_units_check',
    );
    // Ledger discipline: the column alter precedes its version registration.
    expect(sharedSql.indexOf('ADD COLUMN IF NOT EXISTS charged_units')).toBeLessThan(
      sharedSql.indexOf("VALUES (11, 'speaking-arbiter-charge-association')"),
    );
    // It extends the existing lease table — no parallel fencing state.
    expect(sharedSql).toContain('ALTER TABLE speaking_egress_leases');
  });

  it('extends the shared ledger with shared_wiki_chunks as versioned migration 3 (s10f9)', () => {
    const sql = migrationSql(POSTGRES_SHARED_WIKI_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS shared_wiki_chunks');
    // Document ids repeat across sites (`site-overview`), so the key is
    // site-qualified — never (document_id, chunk_index) alone.
    expect(sql).toContain('PRIMARY KEY (site_id, document_id, chunk_index)');
    // Shape mirrors the per-companion wiki_document_chunks table (+ site_id)
    // so chunk query code stays uniform across both projections.
    for (const column of [
      'site_id TEXT NOT NULL',
      'document_id TEXT NOT NULL',
      'chunk_index INTEGER NOT NULL',
      'body_sha256 TEXT NOT NULL',
      'title TEXT NOT NULL',
      'body_path TEXT NOT NULL',
      'source_class TEXT NOT NULL',
      "sensitivity TEXT NOT NULL DEFAULT 'personal'",
      'scope TEXT NOT NULL',
      'chunk_text TEXT NOT NULL',
      'chunk_char_count INTEGER NOT NULL',
      'embedding VECTOR NOT NULL',
      'updated_at BIGINT NOT NULL',
    ]) {
      expect(sql).toContain(column);
    }
    // The DB itself refuses a personal-scoped (or cross-site mis-scoped) row:
    // scope is derived from site_id, closing the W5b leak surface in-schema.
    expect(sql).toContain("CHECK (scope = 'shared_world:' || site_id)");
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS idx_shared_wiki_chunks_site ON shared_wiki_chunks(site_id)');
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS idx_shared_wiki_chunks_scope ON shared_wiki_chunks(scope)');
    // Installed pgvector placement is authoritative across public and named
    // tenant search paths; unavailable pgvector names both accepted schemas.
    expect(sql).toContain("installed_schema NOT IN ('public', 'extensions')");
    expect(sql).toContain("'extensions' = ANY (current_schemas(false))");
    expect(sql).toContain('requires_extension_schema AND installed_schema = \'public\'');
    expect(sql).toContain('public or extensions');
    expect(sql).toContain("CREATE EXTENSION vector WITH SCHEMA %I");
    expect(sql).toContain('tenant migrations require extensions');
    // Ledger discipline: table before its version registration.
    expect(sql.indexOf('CREATE TABLE IF NOT EXISTS shared_wiki_chunks')).toBeLessThan(
      sql.indexOf("VALUES (3, 'shared-wiki-chunks')"),
    );
    expect(sql).toContain("VALUES (3, 'shared-wiki-chunks')");

    // The wiki chain is deliberately SEPARATE from the base shared chain: the
    // base chain must stay runnable on plain Postgres (no pgvector) for
    // pgvector-free shared consumers like companion_presence.
    const baseSql = migrationSql(POSTGRES_SHARED_MIGRATIONS);
    expect(baseSql).not.toMatch(/vector/i);
    expect(baseSql).not.toContain('shared_wiki_chunks');
  });

  it('adds the durable shared-world caretaker proposal state machine as shared migration 8', () => {
    const sql = migrationSql(POSTGRES_SHARED_WIKI_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS shared_wiki_proposals');
    expect(sql).toContain('UNIQUE (site_id, content_digest)');
    expect(sql).toContain("CHECK (review_state IN ('pending', 'approved', 'rejected'))");
    expect(sql).toContain("CHECK (apply_state IN ('unreviewed', 'ready', 'applying', 'retryable', 'applied', 'rejected'))");
    expect(sql).toContain("CHECK (sensitivity = 'public')");
    expect(sql).toContain('apply_lease_token UUID');
    expect(sql).toContain('projection_body_sha256 TEXT');
    expect(sql).toContain('idx_shared_wiki_proposals_review');
    expect(sql).toContain('idx_shared_wiki_proposals_apply');
    expect(sql).toContain('idx_shared_wiki_proposals_cleanup');
    expect(sql.indexOf('CREATE TABLE IF NOT EXISTS shared_wiki_proposals')).toBeLessThan(
      sql.indexOf("VALUES (8, 'shared-wiki-caretaker-proposals')"),
    );
  });

  it('creates the hub-identity enrollment binding + audit tables bound to contacts', () => {
    const sql = migrationSql(POSTGRES_ENROLLMENT_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS hub_identity_enrollments');
    expect(sql).toContain('hub_identity_id TEXT PRIMARY KEY');
    expect(sql).toContain('contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS hub_identity_enrollment_audit');

    for (const column of ['satellite_id', 'endpoint_id']) {
      expectAddColumn(sql, 'hub_identity_enrollments', column);
    }

    // The binding table must exist before its indexes are created.
    expect(sql.indexOf('CREATE TABLE IF NOT EXISTS hub_identity_enrollments')).toBeLessThan(
      sql.indexOf('CREATE INDEX IF NOT EXISTS idx_hub_identity_enrollments_contact'),
    );

    // No biometric/template column is ever declared — core stores only the handle.
    expect(sql).not.toMatch(/biometric|embedding|template|face_vector/i);
  });

  // mmo9.7.3 / d8vq.3: the runtime_lane_class CHECK enumerates lane values as a
  // literal SQL list, independent of the RUNTIME_LANE_CLASSES source of truth. This
  // static drift guard fails fast (no Postgres required) if a lane class is added to
  // worker-lanes.ts without extending the shipped CHECK, before the runtime insert
  // would otherwise fail closed against the constraint.
  it('keeps the model_usage_events runtime_lane_class CHECK in sync with the lane-class source of truth', () => {
    const sql = migrationSql(POSTGRES_MODEL_USAGE_MIGRATIONS);

    const checkMatch = sql.match(
      /CONSTRAINT model_usage_events_runtime_lane_class_check\s+CHECK \(runtime_lane_class IN \(([^)]*)\)\)/,
    );
    expect(checkMatch, 'runtime_lane_class CHECK constraint must exist in the model usage migrations')
      .not.toBeNull();

    const checkValues = new Set(
      (checkMatch?.[1] ?? '')
        .split(',')
        .map(value => value.trim().replace(/^'(.*)'$/, '$1'))
        .filter(value => value.length > 0),
    );

    // Every declared runtime lane class (and the 'unknown' sentinel) must be accepted
    // by the CHECK. MODEL_USAGE_RUNTIME_LANE_CLASSES = RUNTIME_LANE_CLASSES + 'unknown'.
    for (const laneClass of MODEL_USAGE_RUNTIME_LANE_CLASSES) {
      expect(
        checkValues.has(laneClass),
        `runtime_lane_class CHECK is missing lane class '${laneClass}'. `
          + 'Add it to the model_usage_events_runtime_lane_class_check list via an additive migration '
          + 'when extending RUNTIME_LANE_CLASSES.',
      ).toBe(true);
    }

    // The CHECK must not silently drift the other way either: every enumerated value is
    // a known lane class or the 'unknown' sentinel.
    const knownValues = new Set<string>(MODEL_USAGE_RUNTIME_LANE_CLASSES);
    for (const checkValue of checkValues) {
      expect(
        knownValues.has(checkValue),
        `runtime_lane_class CHECK enumerates unknown value '${checkValue}'.`,
      ).toBe(true);
    }

    // Sanity: the source-of-truth lane classes are present so the guard is non-vacuous.
    expect(Object.values(RUNTIME_LANE_CLASSES).length).toBeGreaterThan(0);
    for (const laneClass of Object.values(RUNTIME_LANE_CLASSES)) {
      expect(checkValues.has(laneClass)).toBe(true);
    }
  });

  it('keeps the canonical model-usage schema compatible with the pre-attribution rollback writer', () => {
    const sql = migrationSql(POSTGRES_MODEL_USAGE_MIGRATIONS);

    expect(sql).toContain('CREATE OR REPLACE FUNCTION psfn_model_usage_legacy_insert_bridge()');
    expect(sql).toContain("IF NULLIF(BTRIM(NEW.event_fingerprint), '') IS NULL THEN");
    expect(sql).toContain(
      "NEW.turn_id := COALESCE(NULLIF(BTRIM(NEW.turn_id), ''), 'unknown')",
    );
    expect(sql).toContain(
      "NEW.tool_name := COALESCE(NULLIF(BTRIM(NEW.tool_name), ''), 'unknown')",
    );
    expect(sql).toContain(
      "'legacy:rollback-writer:' || NEW.id",
    );
    expect(sql).toContain('CREATE TRIGGER psfn_model_usage_legacy_insert_bridge');
    expect(sql).toContain('BEFORE INSERT ON model_usage_events');
  });

  it('keeps model-budget operator-alert identity exact and delivery evidence append-only', () => {
    const sql = migrationSql(POSTGRES_MODEL_USAGE_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS model_budget_operator_alerts');
    expect(sql).toContain('PRIMARY KEY (companion_id, threshold_reason, window_key)');
    expect(sql).toContain("dispatch_state TEXT NOT NULL DEFAULT 'ready'");
    expect(sql).toContain('dispatch_attempt INTEGER NOT NULL DEFAULT 0');
    expect(sql).toContain(
      'dedupe_key = companion_id || \':\' || threshold_reason || \':\' || window_key',
    );
    expect(sql).toContain(
      'CREATE TABLE IF NOT EXISTS model_budget_operator_alert_delivery_events',
    );
    expect(sql).toContain('reject_model_budget_operator_alert_delivery_mutation()');
    expect(sql).toContain('BEFORE UPDATE OR DELETE ON model_budget_operator_alert_delivery_events');
    expect(sql).toContain('BEFORE TRUNCATE ON model_budget_operator_alert_delivery_events');
  });
});

describe('Partner affect shadow migrations (docs/partner-affect.md slice 1)', () => {
  it('creates the shadow observation table with the (source_id, observation_id) idempotency key', () => {
    const sql = migrationSql(POSTGRES_PARTNER_AFFECT_SHADOW_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS partner_affect_shadow_observations');
    expect(sql).toContain('UNIQUE (source_id, observation_id)');
    // Provenance is bounded jsonb handles only — never raw source content.
    expect(sql).toContain("CHECK (jsonb_typeof(provenance_json) = 'array')");
    expect(sql).toContain('octet_length(provenance_json::text) <= 16384');
    // Quality fields are range-checked in the schema itself (fail closed).
    expect(sql).toContain('CHECK (coverage >= 0 AND coverage <= 1)');
    expect(sql).toContain('CHECK (confidence >= 0 AND confidence <= 1)');
    expect(sql).toContain('CHECK (missingness >= 0 AND missingness <= 1)');
    expect(sql).toContain("CHECK (direction IN ('higher_supports_need', 'lower_supports_need', 'unknown'))");
    expect(sql).toContain("CHECK (assertion IN ('partner_asserted', 'model_inferred', 'sensor_summary', 'unverified'))");
    expect(sql).toContain('idx_partner_affect_shadow_obs_partner_observed');
  });

  it('creates the structural suppression audit table without content columns and scoped to a partner', () => {
    const sql = migrationSql(POSTGRES_PARTNER_AFFECT_SHADOW_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS partner_affect_shadow_suppressions');
    expect(sql).toContain("CHECK (jsonb_typeof(reasons_json) = 'array')");
    expect(sql).toContain('octet_length(detail) <= 4096');
    // Suppression rows carry the bound partner so the audit can be scoped and
    // survives a re-bind without leaking a prior partner's rows.
    expect(sql).toContain('partner_contact_id TEXT');
    expect(sql).toContain('idx_partner_affect_shadow_suppressions_received');
    expect(sql).toContain('ON partner_affect_shadow_suppressions(partner_contact_id, received_at_ms DESC, id DESC)');
    // Structural facts only: the table stores routing identity and reasons,
    // never a payload/value column that could retain rejected content.
    expect(sql).not.toContain('payload');
  });

  it('creates a content-free human escalation ledger keyed on condition and attempt', () => {
    const sql = migrationSql(POSTGRES_HUMAN_ESCALATION_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS human_escalations');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS human_escalation_attempts');
    // The condition a human resolves is unique; the attempt that may not be
    // dispatched twice is a primary key. Those two identities are the ledger.
    expect(sql).toContain('ON human_escalations(kind, dedupe_key)');
    expect(sql).toContain('idempotency_key TEXT PRIMARY KEY');
    expect(sql).toContain('REFERENCES human_escalations(escalation_id) ON DELETE CASCADE');
    // An escalation that left the queue always says why; an open one never
    // claims a reason it was never given.
    expect(sql).toContain("CHECK ((state = 'open') = (resolution_reason IS NULL))");
    expect(sql).toContain("CHECK ((owner_kind = 'companion') = (owner_companion_id IS NOT NULL))");
    expect(sql).toContain("CHECK (jsonb_typeof(labels_json) = 'array')");
    expect(sql).toContain("CHECK (detail_path ~ '^/[a-z0-9/-]*$')");
    expect(sql).toContain('ON human_escalations(state, last_raised_at_ms DESC, escalation_id DESC)');
    // The closed vocabularies stay in the TypeScript contract, for the same
    // reason the health stream's do: CREATE TABLE IF NOT EXISTS never updates
    // an existing constraint, so a DDL-pinned vocabulary silently drifts.
    expect(sql).not.toContain("CHECK (kind IN");
    expect(sql).not.toContain("CHECK (state IN");
    // Content-free: no column can hold narrative text.
    expect(sql).not.toContain('message');
    expect(sql).not.toContain('resolution_note');
    expect(sql).not.toContain('error');
  });

  it('creates a bounded runtime health-event stream with structural checks only', () => {
    const sql = migrationSql(POSTGRES_HEALTH_EVENT_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS runtime_health_events');
    expect(sql).toContain('correlation_id UUID NOT NULL');
    expect(sql).toContain('causation_id UUID');
    expect(sql).toContain('observer_id UUID NOT NULL');
    expect(sql).toContain('evidence_json JSONB NOT NULL');
    // System-owned rows carry no companion; companion-owned rows always do.
    expect(sql).toContain("CHECK ((owner_kind = 'companion') = (owner_companion_id IS NOT NULL))");
    expect(sql).toContain('CHECK (occurrence_count >= 1)');
    expect(sql).toContain('CHECK (last_observed_at_ms >= first_observed_at_ms)');
    expect(sql).toContain("CHECK (jsonb_typeof(evidence_json) = 'object')");
    // The ring prune and the newest-first read both rely on this index.
    expect(sql).toContain('ON runtime_health_events(recorded_at_ms DESC, event_id DESC)');
    expect(sql).toContain('ON runtime_health_events(correlation_id, recorded_at_ms DESC, event_id DESC)');
    // The closed code/severity vocabularies stay in the TypeScript contract:
    // pinning them into DDL would drift the moment a detector adds a code,
    // because CREATE TABLE IF NOT EXISTS never updates an existing constraint.
    expect(sql).not.toContain('scheduler_task_failed');
    expect(sql).not.toContain("CHECK (severity IN");
    // Content-free: the stream has no column that could hold narrative text.
    expect(sql).not.toContain('message');
    expect(sql).not.toContain('detail');
    expect(sql).not.toContain('error');
  });

  it('creates a companion-scoped analysis-workbench trace ring (vb11)', () => {
    const sql = migrationSql(POSTGRES_ANALYSIS_WORKBENCH_TRACE_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS analysis_workbench_traces');
    expect(sql).toContain('companion_id TEXT NOT NULL');
    expect(sql).toContain('recorded_at_ms BIGINT NOT NULL');
    expect(sql).toContain('trace_json JSONB NOT NULL');
    expect(sql).toContain("CHECK (jsonb_typeof(trace_json) = 'object')");
    // The retention pruning and newest-first read both rely on this index.
    expect(sql).toContain('idx_analysis_workbench_traces_companion_recorded');
    expect(sql).toContain('ON analysis_workbench_traces(companion_id, recorded_at_ms DESC, id DESC)');
  });

  it('creates durable memory deletion proposals and one proposal-linked audit chain', () => {
    const sql = migrationSql(POSTGRES_MEMORY_MIGRATIONS);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS memory_deletion_proposals');
    expect(sql).toContain("'pending_partner_alert', 'pending_operator_validation', 'approved', 'denied', 'restored'");
    expect(sql).toContain('memory_authorization_revision BIGINT NOT NULL');
    expect(sql).toContain('justification_category TEXT NOT NULL');
    expect(sql).toContain('explanation TEXT NOT NULL');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS memory_deletion_audit_events');
    expect(sql).toContain("'proposed', 'partner_alerted', 'approved', 'denied', 'deleted', 'restored'");
    expect(sql).toContain("actor_role TEXT NOT NULL CHECK (actor_role IN ('Companion', 'Partner', 'Operator'))");
    expect(sql).toContain('ALTER TABLE l2_memory_delete_versions ADD COLUMN IF NOT EXISTS proposal_id');
    expect(sql).toContain('idx_l2_memory_delete_versions_proposal');
  });

});

// ── Shared-chain declaration invariant (bead psfn-framework-2xt9c) ──
//
// Three declarations describe one chain and can disagree in silence:
// POSTGRES_SHARED_MIGRATIONS and POSTGRES_SHARED_WIKI_MIGRATIONS are the DDL a
// deployment runs, while POSTGRES_SHARED_BASE_MIGRATION_VERSIONS and
// POSTGRES_SHARED_ALL_MIGRATION_VERSIONS are what every shared store's
// readiness proof demands. Only the UNION of the two version arrays was tested
// against the statement lists, so the split between them was unchecked: BASE
// carrying a wiki-chain version would fail readiness on every deployment that
// runs the base chain alone, and BASE missing a base-chain version would admit
// a runtime whose tables were never created. Both are quiet until a fleet boots.
//
// Contiguity is deliberately NOT asserted here either, for the reason the
// combined-ledger test above states: a gap is what a version slot reserved by a
// concurrent lane looks like from the branch that did not take it.
function registeredSharedVersions(
  statements: readonly string[],
): Array<{ version: number; name: string }> {
  return statements.flatMap((statement) => {
    const match = /INSERT INTO shared_schema_migrations[\s\S]*?VALUES \((\d+),\s*'([^']+)'/
      .exec(statement);
    return match?.[1] === undefined || match[2] === undefined
      ? []
      : [{ version: Number(match[1]), name: match[2] }];
  });
}

describe('shared-schema migration declarations', () => {
  it('registers exactly the base ledger versions the readiness proof demands', () => {
    const registered = registeredSharedVersions(POSTGRES_SHARED_MIGRATIONS);

    expect(registered.map(entry => entry.version).sort((a, b) => a - b))
      .toEqual([...POSTGRES_SHARED_BASE_MIGRATION_VERSIONS]);
  });

  it('registers the wiki chain as exactly the versions the base chain does not', () => {
    const wikiVersions = registeredSharedVersions(POSTGRES_SHARED_WIKI_MIGRATIONS)
      .map(entry => entry.version)
      .sort((a, b) => a - b);
    const baseVersions = new Set<number>(POSTGRES_SHARED_BASE_MIGRATION_VERSIONS);

    // Disjoint, and together the whole ledger: a version claimed by both chains
    // would let one chain's ledger row certify the other chain's DDL.
    expect(wikiVersions.filter(version => baseVersions.has(version))).toEqual([]);
    expect([...POSTGRES_SHARED_BASE_MIGRATION_VERSIONS, ...wikiVersions].sort((a, b) => a - b))
      .toEqual([...POSTGRES_SHARED_ALL_MIGRATION_VERSIONS]);
  });

  it('keeps both version arrays strictly ascending, and BASE a subsequence of ALL', () => {
    for (const versions of [
      [...POSTGRES_SHARED_BASE_MIGRATION_VERSIONS],
      [...POSTGRES_SHARED_ALL_MIGRATION_VERSIONS],
    ]) {
      expect(versions).toEqual([...versions].sort((a, b) => a - b));
      expect(new Set(versions).size).toBe(versions.length);
    }
    const all = [...POSTGRES_SHARED_ALL_MIGRATION_VERSIONS];
    expect([...POSTGRES_SHARED_BASE_MIGRATION_VERSIONS].filter(v => all.includes(v)))
      .toEqual([...POSTGRES_SHARED_BASE_MIGRATION_VERSIONS]);
  });

  it('gives every registered version a distinct non-empty ledger name', () => {
    const registered = [
      ...registeredSharedVersions(POSTGRES_SHARED_MIGRATIONS),
      ...registeredSharedVersions(POSTGRES_SHARED_WIKI_MIGRATIONS),
    ];
    const names = registered.map(entry => entry.name);

    expect(names.every(name => name.trim().length > 0)).toBe(true);
    expect(new Set(names).size).toBe(names.length);
    // A version is registered once. Two INSERTs for one version would make the
    // ledger's PRIMARY KEY the thing that fails a deployment, mid-chain.
    expect(new Set(registered.map(entry => entry.version)).size).toBe(registered.length);
  });

  it('creates the DDL a registered version claims before registering it', () => {
    for (const [label, statements] of [
      ['base', POSTGRES_SHARED_MIGRATIONS],
      ['wiki', POSTGRES_SHARED_WIKI_MIGRATIONS],
    ] as const) {
      const registrationIndexes = statements
        .map((statement, index) => ({ statement, index }))
        .filter(({ statement }) => statement.includes('INSERT INTO shared_schema_migrations'))
        .map(({ index }) => index);

      // Every chain opens by creating its ledger table and closes no later than
      // its last registration, so a registration can never be statement zero.
      expect(registrationIndexes.length, label).toBeGreaterThan(0);
      expect(Math.min(...registrationIndexes), label).toBeGreaterThan(0);
    }
  });
});
