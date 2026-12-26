export const POSTGRES_AUDIT_MIGRATIONS = [
  `
  CREATE TABLE IF NOT EXISTS gateway_audit (
    id BIGSERIAL PRIMARY KEY,
    timestamp BIGINT NOT NULL,
    method TEXT NOT NULL,
    decision TEXT NOT NULL,
    params_json TEXT,
    duration_ms BIGINT,
    error TEXT
  );
  `,
  `CREATE INDEX IF NOT EXISTS idx_gateway_audit_ts ON gateway_audit(timestamp);`,
  `CREATE INDEX IF NOT EXISTS idx_gateway_audit_method ON gateway_audit(method);`,
  `CREATE INDEX IF NOT EXISTS idx_gateway_audit_decision ON gateway_audit(decision);`,
  // psfn-framework-lef2o: the Buzz channel was removed. Its store-owned recovery
  // tables lived in this same gateway connection scope (gateway postgresSchema
  // and role), so the gateway audit chain retires them idempotently.
  `DROP TABLE IF EXISTS buzz_inbound_recovery;`,
  `DROP TABLE IF EXISTS buzz_replay_checkpoints;`,
  `DROP TABLE IF EXISTS buzz_room_memberships;`,
  `DROP TABLE IF EXISTS buzz_causal_events;`,
];

export const POSTGRES_TRANSCRIPT_MIGRATIONS = [
  `
  CREATE TABLE IF NOT EXISTS session_messages_projection (
    channel_id TEXT NOT NULL,
    message_id BIGINT NOT NULL,
    role TEXT NOT NULL,
    author_id TEXT,
    author_name TEXT,
    content TEXT NOT NULL,
    timestamp BIGINT NOT NULL,
    channel_visibility TEXT NOT NULL,
    search_vector tsvector GENERATED ALWAYS AS (
      to_tsvector('simple', coalesce(content, ''))
    ) STORED,
    PRIMARY KEY (channel_id, message_id)
  );
  `,
  `CREATE INDEX IF NOT EXISTS idx_session_messages_projection_channel_timestamp ON session_messages_projection(channel_id, timestamp DESC, message_id DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_session_messages_projection_search_vector ON session_messages_projection USING GIN(search_vector);`,
  `ALTER TABLE session_messages_projection ADD COLUMN IF NOT EXISTS metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb;`,
  `
  CREATE TABLE IF NOT EXISTS session_conversational_activity (
    logical_session_id TEXT NOT NULL,
    message_revision BIGINT NOT NULL,
    activity_kind TEXT NOT NULL CHECK (activity_kind IN (
      'direct_message',
      'group_conversation',
      'inter_companion',
      'experiential_free_time',
      'automation_scaffold',
      'journal',
      'health',
      'maintenance',
      'testing'
    )),
    processable BOOLEAN NOT NULL,
    occurred_at_ms BIGINT NOT NULL,
    PRIMARY KEY (logical_session_id, message_revision),
    CHECK (processable = (activity_kind IN (
      'direct_message',
      'group_conversation',
      'inter_companion',
      'experiential_free_time'
    )))
  );
  `,
  `CREATE INDEX IF NOT EXISTS idx_session_conversational_activity_workset
    ON session_conversational_activity(logical_session_id, message_revision DESC)
    WHERE processable = TRUE;`,
  `
  CREATE TABLE IF NOT EXISTS session_conversational_workset (
    purpose TEXT NOT NULL CHECK (purpose IN ('episodic_synthesis', 'sleeptime_consolidation')),
    logical_session_id TEXT NOT NULL,
    checkpoint_revision BIGINT NOT NULL DEFAULT 0 CHECK (checkpoint_revision >= 0),
    claimed_revision BIGINT,
    claimed_by TEXT,
    claimed_at_ms BIGINT,
    completed_stages JSONB NOT NULL DEFAULT '[]'::jsonb,
    failed_stage TEXT,
    failure_message TEXT,
    failed_at_ms BIGINT,
    updated_at_ms BIGINT NOT NULL,
    PRIMARY KEY (purpose, logical_session_id),
    CHECK (
      (claimed_revision IS NULL AND claimed_by IS NULL AND claimed_at_ms IS NULL)
      OR (claimed_revision > checkpoint_revision AND claimed_by <> '' AND claimed_at_ms >= 0)
    )
  );
  `,
  `ALTER TABLE session_conversational_workset ADD COLUMN IF NOT EXISTS completed_stages JSONB NOT NULL DEFAULT '[]'::jsonb;`,
  `ALTER TABLE session_conversational_workset ADD COLUMN IF NOT EXISTS failed_stage TEXT;`,
  `ALTER TABLE session_conversational_workset ADD COLUMN IF NOT EXISTS failure_message TEXT;`,
  `ALTER TABLE session_conversational_workset ADD COLUMN IF NOT EXISTS failed_at_ms BIGINT;`,
  `
  CREATE TABLE IF NOT EXISTS session_message_addressing_quarantine (
    channel_id TEXT NOT NULL,
    message_id BIGINT NOT NULL,
    reason TEXT NOT NULL,
    addressing_fingerprint TEXT NOT NULL,
    schema_version TEXT NOT NULL,
    PRIMARY KEY (channel_id, message_id)
  );
  `,
  `CREATE INDEX IF NOT EXISTS idx_session_message_addressing_quarantine_reason
    ON session_message_addressing_quarantine(reason, channel_id, message_id);`,
  `
  CREATE TABLE IF NOT EXISTS session_projection_drift (
    channel_id TEXT PRIMARY KEY,
    reason TEXT,
    marked_at BIGINT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'sync'
  );
  `,
  `CREATE INDEX IF NOT EXISTS idx_session_projection_drift_marked_at ON session_projection_drift(marked_at DESC, channel_id ASC);`,
  // Bead 6oott: distinguish best-effort 'sync' drift from fail-closed
  // 'redaction' drift (a redaction-carrying projection write failed, so the
  // projection may still hold content canon has redacted). Existing rows
  // backfill to 'sync', matching their pre-migration best-effort semantics.
  `ALTER TABLE session_projection_drift ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'sync';`,
  // psfn-framework-d5e0p.3: bounded per-session failure handling. A failing
  // claim counts its attempts, holds until `retry_after_ms`, and after the
  // owner-file cap is released into quarantine at its claimed revision without
  // advancing the checkpoint, so its unprocessed source is never discarded.
  // Additive with zero/NULL defaults: a claim already held before this column
  // existed reads as "no recorded attempts" and enters the bounded path on its
  // next failure.
  `ALTER TABLE session_conversational_workset ADD COLUMN IF NOT EXISTS failure_count INTEGER NOT NULL DEFAULT 0;`,
  `ALTER TABLE session_conversational_workset ADD COLUMN IF NOT EXISTS retry_after_ms BIGINT;`,
  `ALTER TABLE session_conversational_workset ADD COLUMN IF NOT EXISTS quarantined_revision BIGINT;`,
  `ALTER TABLE session_conversational_workset ADD COLUMN IF NOT EXISTS quarantined_at_ms BIGINT;`,
  `ALTER TABLE session_conversational_workset
    DROP CONSTRAINT IF EXISTS session_conversational_workset_failure_count_check;`,
  `ALTER TABLE session_conversational_workset
    ADD CONSTRAINT session_conversational_workset_failure_count_check
      CHECK (failure_count >= 0);`,
  `ALTER TABLE session_conversational_workset
    DROP CONSTRAINT IF EXISTS session_conversational_workset_quarantine_check;`,
  `ALTER TABLE session_conversational_workset
    ADD CONSTRAINT session_conversational_workset_quarantine_check
      CHECK (
        (quarantined_revision IS NULL AND quarantined_at_ms IS NULL)
        OR (
          quarantined_revision > checkpoint_revision
          AND quarantined_at_ms >= 0
          AND claimed_by IS NULL
        )
      );`,
  `CREATE TABLE IF NOT EXISTS host_room_observation_receipts (
    channel_id TEXT NOT NULL, source_hash TEXT NOT NULL, sequence BIGINT NOT NULL,
    event_hash TEXT NOT NULL, after_entry BIGINT NOT NULL, journal_entry BIGINT,
    PRIMARY KEY (channel_id, source_hash), UNIQUE (channel_id, sequence)
  );`,
  // What the files under _turn_records/ hold, minus the captured prompts, so that
  // nothing has to read them again. A row stands for one line; its text columns
  // hold a JSON string only where the chat does not say the same (`true`: it
  // does; NULL: the file has to be asked). A NULL record is a damaged line, a
  // NULL turn_id one that does not say whose it is.
  `
  CREATE TABLE IF NOT EXISTS session_turn_record_files (
    source_channel_id TEXT NOT NULL,
    segment BIGINT NOT NULL,
    inode TEXT NOT NULL,
    covered_bytes BIGINT NOT NULL,
    line_start BIGINT NOT NULL,
    modified_ns TEXT NOT NULL,
    tail TEXT NOT NULL,
    PRIMARY KEY (source_channel_id, segment)
  );
  `,
  `
  CREATE TABLE IF NOT EXISTS session_turn_records (
    source_channel_id TEXT NOT NULL,
    segment BIGINT NOT NULL,
    row_offset BIGINT NOT NULL,
    row_bytes BIGINT NOT NULL,
    turn_id TEXT,
    logical_session_id TEXT,
    completed_at DOUBLE PRECISION,
    record JSON,
    chat_channel_id TEXT,
    user_entry_id BIGINT,
    assistant_entry_id BIGINT,
    user_text JSON,
    assistant_text JSON,
    handoff_fingerprint TEXT,
    handoff_original_fingerprint TEXT,
    repaired_handoff JSON,
    PRIMARY KEY (source_channel_id, segment, row_offset)
  );
  `,
  `CREATE INDEX IF NOT EXISTS idx_session_turn_records_turn
    ON session_turn_records(source_channel_id, turn_id);`,
  `CREATE INDEX IF NOT EXISTS idx_session_turn_records_own_text
    ON session_turn_records(chat_channel_id)
    WHERE json_typeof(user_text) = 'string' OR json_typeof(assistant_text) = 'string';`,
];

export const POSTGRES_INTERNAL_STATE_MIGRATIONS = [
  `
  CREATE TABLE IF NOT EXISTS internal_state_snapshots (
    id TEXT PRIMARY KEY,
    state JSONB NOT NULL,
    snapshot_ref TEXT NOT NULL,
    metacognitive_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
    saved_at TEXT NOT NULL
  );
  `,
];

export const POSTGRES_PARTICIPANT_TREND_MIGRATIONS = [
  `
  CREATE TABLE IF NOT EXISTS participant_emotion_trends (
    room_key TEXT NOT NULL,
    participant_key TEXT NOT NULL,
    vad JSONB NOT NULL,
    discrete JSONB NOT NULL DEFAULT '{}'::jsonb,
    interaction_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (room_key, participant_key)
  );
  `,
  `
  CREATE INDEX IF NOT EXISTS participant_emotion_trends_updated_at_idx
    ON participant_emotion_trends (updated_at);
  `,
];

export const POSTGRES_REFLECTION_MIGRATIONS = [
  `
  CREATE TABLE IF NOT EXISTS reflections (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    template_id TEXT,
    template_name TEXT,
    execution_source TEXT,
    initiator_surface TEXT NOT NULL,
    initiated_by TEXT NOT NULL,
    reason TEXT,
    channel_id TEXT,
    send_to_discord_effective BOOLEAN,
    mode TEXT,
    internal_state_snapshot_ref TEXT,
    metacognitive_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
    reflection_journal_entry_id TEXT,
    daily_journal_entry_id TEXT,
    process_id TEXT,
    mutation_before JSONB,
    mutation_after JSONB,
    prompt TEXT,
    reflection TEXT,
    deliberation JSONB,
    substrate_boundary TEXT,
    substrate_provenance_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
    payload JSONB NOT NULL,
    mirrored_at TEXT NOT NULL
  );
  `,
  `CREATE INDEX IF NOT EXISTS idx_reflections_occurred_at ON reflections(occurred_at DESC, id DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_reflections_kind ON reflections(kind, occurred_at DESC, id DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_reflections_template ON reflections(template_id, occurred_at DESC, id DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_reflections_process ON reflections(process_id, occurred_at DESC, id DESC);`,
];
