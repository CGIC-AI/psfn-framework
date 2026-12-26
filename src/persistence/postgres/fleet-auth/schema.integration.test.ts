import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../../test-support/postgres-test-harness.js';
import { recordStatements } from '../../../test-support/recorded-statements.js';
import { createPostgresPool, PostgresPoolOwner, runWithPostgresPoolOwner } from '../../postgres.js';
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FleetAuthAuthorityFloorStore } from './authority-floor.js';
import {
  FLEET_AUTH_SCHEMA_NAME,
  assertFleetAuthBackupRestorePrivileges,
  assertFleetAuthRuntimePrivileges,
  hasDurableFleetAuthAuthority,
  migrateFleetAuthSchema,
  type FleetAuthDatabaseRoles,
  type FleetAuthFamilyDatabaseRoles,
} from './schema.js';
import {
  createGatewayProviderRevocationAuthorityPort,
  reconcileFleetAuthAuthorityState,
} from './gateway-persistence.js';
import { recordAdminTokenLifecycleApproval } from './admin-token-lifecycle-approval.js';
import {
  executeOperatorAccountAction,
  type OperatorAccountRequest,
} from './operator-account-authority.js';
import { FleetAuthLifecycleWitnessStore } from './lifecycle-witness.js';
import { PostgresFleetAuthBrokerStore } from './oauth-session-store.js';
import { PostgresHubDeviceAssertionReplayStore } from './hub-device-assertion-replay.js';
import { PostgresRequestCapabilityReplayStore } from './request-capability-replay.js';
import { PostgresChildAssertionAuthority } from './child-assertion-authority.js';
import { compileGatewayGardenRequestTarget } from '../../../boundary/fleet-auth/request-capability-target.js';
import { createCompanionId } from '../../../shared/routing/companion-id.js';
import type { ProviderRevocationAuthorityPort } from './provider-revocation-authority.js';
import { FLEET_AUTH_MIGRATIONS } from './migrations.js';
import { FLEET_AUTH_RECONCILE_FUNCTION_NAME } from './authority-reconciliation-sql.js';
import {
  FLEET_AUTH_CONSUME_HUB_REPLAY_FUNCTION_NAME,
  FLEET_AUTH_IMPORT_HUB_REPLAY_AUDIT_FUNCTION_NAME,
} from './hub-device-assertion-replay-sql.js';
import {
  FLEET_AUTH_IMPORT_RESTORED_COMPANION_FUNCTION_ARG_TYPES,
  FLEET_AUTH_IMPORT_RESTORED_COMPANION_FUNCTION_NAME,
} from './companion-restore-sql.js';
import { PostgresDiscordEvidenceStore } from './discord-evidence-store.js';
import { digestDiscordEvidence } from '../../../boundary/fleet-auth/discord-evidence-types.js';
import {
  runFleetAuthConsistentBackup as runFleetAuthConsistentBackupProduction,
  verifyFleetAuthBackupManifest,
} from '../../backups/fleet-auth-coordinator.js';
import {
  restoreVerifiedFleetAuthSnapshot,
  type VerifiedFleetAuthRestoreOptions,
} from '../../backups/fleet-auth-restore.js';

const TIMEOUT_MS = 120_000;
const ROLES: FleetAuthDatabaseRoles = {
  runtime: 'fleet_auth_runtime',
  migration: 'fleet_auth_migration',
  backupRestore: 'fleet_auth_backup',
};
const COMPANION_ROLE = 'companion_runtime';
const FAMILY_ROLES: FleetAuthFamilyDatabaseRoles = {
  ...ROLES,
  sharedMigration: 'shared_schema_migration',
};
const PASSWORDS = {
  fleet_auth_runtime: 'runtime-password',
  fleet_auth_migration: 'migration-password',
  fleet_auth_backup: 'backup-password',
  companion_runtime: 'companion-password',
} as const;

let harness: PostgresTestHarness | null = null;

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function roleUrl(databaseUrl: string, role: keyof typeof PASSWORDS): string {
  const url = new URL(databaseUrl);
  url.username = role;
  url.password = PASSWORDS[role];
  return url.toString();
}

function requirePostgresClients() {
  if (!harness) throw new Error('Postgres integration harness is not available');
  return harness.clientBinaries;
}

function writeFleetAuthTestConfig(systemDataDir: string): void {
  const seed = JSON.parse(readFileSync(
    join(process.cwd(), 'config', 'fleet-auth.seed.json'),
    'utf8',
  )) as {
    verifierKeys: Array<{ kid: string; publicKeyPem: string }>;
    hubDeviceAssertions: { keys: Array<{ kid: string; publicKeyPem: string }> };
  };
  const publicKeyPem = (): string => generateKeyPairSync('ed25519').publicKey.export({
    type: 'spki',
    format: 'pem',
  }).toString();
  seed.verifierKeys[0]!.kid = 'schema-test-verifier';
  seed.verifierKeys[0]!.publicKeyPem = publicKeyPem();
  seed.hubDeviceAssertions.keys[0]!.kid = 'schema-test-hub';
  seed.hubDeviceAssertions.keys[0]!.publicKeyPem = publicKeyPem();
  writeFileSync(
    join(systemDataDir, 'fleet-auth.json'),
    `${JSON.stringify(seed, null, 2)}\n`,
    'utf8',
  );
}

function runFleetAuthConsistentBackup(
  options: Parameters<typeof runFleetAuthConsistentBackupProduction>[0],
) {
  const clients = requirePostgresClients();
  return runFleetAuthConsistentBackupProduction({
    ...options,
    pgDumpBinary: clients.pgDumpBinary,
  });
}

async function restoreFleetAuthSnapshot(
  options: Omit<VerifiedFleetAuthRestoreOptions, 'manifest'>,
) {
  return await restoreVerifiedFleetAuthSnapshot({
    ...options,
    manifest: await verifyFleetAuthBackupManifest(options.manifestPath),
  });
}

beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: DEFAULT_POSTGRES_TEST_IMAGE });
  const admin = createPostgresPool(harness.adminDatabaseUrl, { max: 1 });
  try {
    for (const role of [...Object.values(ROLES), COMPANION_ROLE]) {
      await admin.query(
        `CREATE ROLE ${quoteIdentifier(role)} LOGIN NOINHERIT CONNECTION LIMIT 16 PASSWORD '${PASSWORDS[role as keyof typeof PASSWORDS]}'`,
      );
    }
  } finally {
    await admin.end();
  }
}, TIMEOUT_MS);

afterAll(async () => {
  await harness?.stop();
}, TIMEOUT_MS);

/** Record the gateway's exact ADMIN_TOKEN approval, then run the bounded procedure. */
async function operatorAccountAction(
  pool: import('pg').Pool,
  request: OperatorAccountRequest,
): Promise<{ approvalEventId: string; result: Awaited<ReturnType<typeof executeOperatorAccountAction>> }> {
  const auditEventId = randomUUID();
  const approval = await recordAdminTokenLifecycleApproval(pool, {
    decisionId: auditEventId,
    ceremonyId: randomUUID(),
    companionId: request.companionId,
    lifecycleAction: request.action,
  });
  const result = await executeOperatorAccountAction(pool, {
    request,
    approvalEventId: approval.authorizationEventId,
    auditEventId,
  });
  return { approvalEventId: approval.authorizationEventId, result };
}

async function seedLiveSession(
  pool: import('pg').Pool,
  principalId: string,
  subjectId: string,
): Promise<string> {
  const sessionId = randomUUID();
  const epoch = await pool.query<{ global_auth_epoch: string }>(
    `SELECT global_auth_epoch FROM ${FLEET_AUTH_SCHEMA_NAME}.authority_state WHERE singleton = TRUE`,
  );
  await pool.query(`
    INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.browser_sessions
      (record_id, token_digest, csrf_digest, principal_id, provider,
       provider_subject_id, audience, assurance, authn_version, authz_version,
       binding_version, grant_version, policy_version, global_auth_epoch,
       idle_expires_at, absolute_expires_at)
    VALUES ($1, $2, $3, $4, 'discord', $5, 'fleet', 'oauth', 1, 1, 1, 1, 1, $6,
            clock_timestamp() + interval '5 minutes', clock_timestamp() + interval '1 hour')
  `, [
    sessionId,
    createHash('sha256').update(`session:${sessionId}`).digest('hex'),
    createHash('sha256').update(`csrf:${sessionId}`).digest('hex'),
    principalId,
    subjectId,
    epoch.rows[0]?.global_auth_epoch,
  ]);
  return sessionId;
}

async function freshDatabase() {
  if (!harness) throw new Error('Postgres harness unavailable');
  const database = await harness.createDatabase();
  const admin = createPostgresPool(harness.adminDatabaseUrl, { max: 1 });
  try {
    await admin.query(
      `GRANT CREATE, CONNECT ON DATABASE ${quoteIdentifier(database.databaseName)} TO ${quoteIdentifier(ROLES.migration)}`,
    );
  } finally {
    await admin.end();
  }
  return {
    adminUrl: database.databaseUrl,
    migrationUrl: roleUrl(database.databaseUrl, ROLES.migration),
    runtimeUrl: roleUrl(database.databaseUrl, ROLES.runtime),
    backupUrl: roleUrl(database.databaseUrl, ROLES.backupRestore),
    companionUrl: roleUrl(database.databaseUrl, COMPANION_ROLE),
  };
}

async function reconcileThroughCoordinator(
  backupUrl: string,
  floor: Parameters<typeof reconcileFleetAuthAuthorityState>[1],
): Promise<void> {
  const backup = createPostgresPool(backupUrl, { max: 1 });
  try {
    await reconcileFleetAuthAuthorityState(backup, floor, randomUUID());
  } finally {
    await backup.end();
  }
}

describe('fleet_auth Postgres authority boundary', () => {
  it('serializes replica migrations and records one checksummed ledger', async () => {
    const db = await freshDatabase();
    await Promise.all(Array.from({ length: 8 }, () => migrateFleetAuthSchema({
      databaseUrl: db.migrationUrl,
      roles: ROLES,
    })));

    const migration = createPostgresPool(db.migrationUrl, { max: 1 });
    try {
      const ledger = await migration.query<{ version: number; checksum: string }>(
        `SELECT version, checksum FROM ${FLEET_AUTH_SCHEMA_NAME}.schema_migrations ORDER BY version`,
      );
      expect(ledger.rows.map(row => row.version)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28,
        29, 30,
      ]);
      expect(ledger.rows.every(row => /^[0-9a-f]{64}$/.test(row.checksum))).toBe(true);

      const tables = await migration.query<{ table_name: string }>(`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = '${FLEET_AUTH_SCHEMA_NAME}'
        ORDER BY table_name
      `);
      expect(tables.rows.map(row => row.table_name)).toEqual(expect.arrayContaining([
        'authority_state',
        'authorization_audit_events',
        'browser_sessions',
        'companion_authority_state',
        'discord_evidence_lifecycle_fences',
        'discord_evidence_snapshots',
        'human_principals',
        'escalation_grants',
        'hub_device_assertion_replays',
        'lifecycle_decision_receipts',
        'oauth_transactions',
        'principal_contact_bindings',
        'principal_merge_aliases',
        'principal_role_grants',
        'provider_subject_history',
        'provider_subject_tombstones',
        'provider_subjects',
        'request_capability_consumptions',
        'primary_embodiment_authority',
        'primary_embodiment_handoff_decisions',
        'schema_migrations',
      ]));
      // The passkey/JIT step-up stack is gone, not merely unused.
      expect(tables.rows.map(row => row.table_name)).toEqual(expect.not.arrayContaining([
        'jit_authorization_grants',
        'passkey_credentials',
        'step_up_challenges',
      ]));
    } finally {
      await migration.end();
    }
  }, TIMEOUT_MS);

  it('canonicalizes an existing v16 Hub replay audit before enforcing the v17 constraint', async () => {
    const db = await freshDatabase();
    const migration = createPostgresPool(db.migrationUrl, { max: 1 });
    const oldCorrelation = 'a'.repeat(64);
    const context = {
      schemaVersion: 1,
      issuerDigest: '1'.repeat(64),
      keyIdDigest: '2'.repeat(64),
      audienceDigest: '3'.repeat(64),
      companionIdDigest: '4'.repeat(64),
      deviceIdDigest: '5'.repeat(64),
      sessionIdDigest: '6'.repeat(64),
      enrollmentVersionDigest: '7'.repeat(64),
      jtiDigest: '8'.repeat(64),
      acceptedAssertionDigest: '9'.repeat(64),
      mutatedAssertionDigest: 'b'.repeat(64),
    };
    try {
      await migration.query('BEGIN');
      await migration.query(`CREATE SCHEMA ${FLEET_AUTH_SCHEMA_NAME}`);
      await migration.query(`SET LOCAL search_path TO ${FLEET_AUTH_SCHEMA_NAME}, public`);
      await migration.query(`
        CREATE TABLE schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          checksum TEXT NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
        )
      `);
      for (const entry of FLEET_AUTH_MIGRATIONS.filter(entry => entry.version <= 16)) {
        await migration.query(entry.sql);
        await migration.query(
          'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
          [entry.version, entry.name, createHash('sha256').update(entry.sql).digest('hex')],
        );
      }
      await migration.query(`
        INSERT INTO authorization_audit_events
          (event_id, actor_context, action, resource, decision, reason_code,
           authority_generation, global_auth_epoch, correlation_id, decision_context)
        VALUES ($1, '{"kind":"hub_device_assertion"}'::jsonb,
                'hub_device_assertion.verify', 'hub-device-assertion-replay',
                'deny', 'mutated_replay', 1, 1, $2, $3::jsonb)
      `, [randomUUID(), oldCorrelation, JSON.stringify(context)]);
      await migration.query('COMMIT');

      await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
      const upgraded = await migration.query<{ correlation_id: string }>(`
        SELECT correlation_id
        FROM ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
        WHERE action = 'hub_device_assertion.verify'
      `);
      expect(upgraded.rows).toHaveLength(1);
      expect(upgraded.rows[0]?.correlation_id).toMatch(/^[0-9a-f]{64}$/);
      expect(upgraded.rows[0]?.correlation_id).not.toBe(oldCorrelation);
    } catch (error) {
      await migration.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await migration.end();
    }
  }, TIMEOUT_MS);

  it('persists and loads only exact, current, positive Discord evidence', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const runtime = createPostgresPool(db.runtimeUrl, { max: 1, allowExitOnIdle: true });
    const principalId = randomUUID();
    const companionId = randomUUID();
    const providerSubjectId = '123456789012345678';
    const guildId = '223456789012345678';
    const channelId = '323456789012345678';
    const lifecycleId = randomUUID();
    const permissionInputs = {
      oauthGuildMembership: { guildId, roleIds: [], observedAt: '2026-07-16T12:00:00.000Z' },
      observation: { status: 'observed', botUserId: '423456789012345678' },
      target: { status: 'current' },
    };
    const inputDigest = digestDiscordEvidence(permissionInputs);
    const configDigest = 'a'.repeat(64);
    const fetchedAt = new Date('2026-07-16T12:00:00.000Z');
    const expiresAt = new Date('2026-07-16T12:05:00.000Z');
    try {
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.human_principals
           (principal_id, status, authority_generation)
         VALUES ($1, 'active', 1)`,
        [principalId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
           (provider, subject_id, principal_id, state, authority_generation)
         VALUES ('discord', $1, $2, 'active', 1)`,
        [providerSubjectId, principalId],
      );
      const store = new PostgresDiscordEvidenceStore(runtime, {
        sessionAuthorityGenerationIsCurrent: generation => generation === 1,
      });
      await store.activatePrincipalEvidenceLifecycle({
        principalId,
        providerSubjectId,
        lifecycleId,
      });
      await store.replacePrincipalEvidence({
        principalId,
        providerSubjectId,
        mutation: { lifecycleId, generation: 1 },
        snapshots: [{
          evidenceId: randomUUID(),
          principalId,
          provider: 'discord',
          providerSubjectId,
          companionId,
          guildId,
          channelId,
          permissionInputs,
          discordPermissionResult: true,
          memberSpecificDenyVeto: false,
          psfnEvidenceResult: true,
          inputDigest,
          configDigest,
          mappingConfigVersion: 1,
          provenance: {
            source: 'discord_oauth_and_bot_observation',
            provider: 'discord',
            providerSubjectId,
            observationStatus: 'observed',
            observedAt: fetchedAt.toISOString(),
            oauthObservedAt: fetchedAt.toISOString(),
            observationId: 'integration-observation',
            botUserId: '423456789012345678',
          },
          fetchedAt,
          expiresAt,
        }],
      });
      const lookup = {
        principalId,
        providerSubjectId,
        companionId,
        guildId,
        channelId,
        expectedInputDigest: inputDigest,
        expectedConfigDigest: configDigest,
        expectedMappingConfigVersion: 1,
        now: new Date('2026-07-16T12:04:59.999Z'),
      };
      await expect(store.loadUsablePositiveEvidence(lookup)).resolves.toMatchObject({
        providerSubjectId,
        companionId,
        permissionInputs,
        provenance: { source: 'discord_oauth_and_bot_observation' },
        fetchedAt,
        expiresAt,
      });
      await expect(store.loadUsablePositiveEvidence({
        ...lookup,
        expectedInputDigest: 'b'.repeat(64),
      })).resolves.toBeUndefined();
      await expect(store.loadUsablePositiveEvidence({
        ...lookup,
        now: expiresAt,
      })).resolves.toBeUndefined();
    } finally {
      await runtime.end();
    }
  }, TIMEOUT_MS);

  it('atomically consumes request capabilities and durably returns the first exact result', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const runtime = createPostgresPool(db.runtimeUrl, { max: 8, allowExitOnIdle: true });
    const backup = createPostgresPool(db.backupUrl, { max: 1, allowExitOnIdle: true });
    const store = new PostgresRequestCapabilityReplayStore(runtime);
    const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
    const companionId = '11111111-1111-4111-8111-111111111111';
    const audience = `operator:${companionId}`;
    const decisionId = randomUUID();
    const expiresAt = new Date((Math.floor(Date.now() / 1_000) + 30) * 1_000);
    const consumeResult = {
      schemaVersion: 1 as const,
      decision: 'allow' as const,
      requestId: randomUUID(),
      decisionId,
      targetDigest: 'b'.repeat(64),
      audience,
      companionId,
      parentDigest: 'e'.repeat(64),
      authorityVersionsDigest: 'f'.repeat(64),
      expiresAt: Math.floor(expiresAt.getTime() / 1_000),
    };
    const input = {
      issuer: 'fleet-auth',
      jti: randomUUID(),
      capabilityDigest: 'a'.repeat(64),
      targetDigest: consumeResult.targetDigest,
      bodyDigest: 'c'.repeat(64),
      audienceDigest: hash(audience),
      companionDigest: hash(companionId),
      actionDigest: hash('garden.read'),
      resourceDigest: 'd'.repeat(64),
      parentDigest: consumeResult.parentDigest,
      decisionDigest: hash(decisionId),
      authorityVersionsDigest: consumeResult.authorityVersionsDigest,
      expiresAt,
      consumeResult,
    };
    try {
      const outcomes = await Promise.all(Array.from({ length: 8 }, () => store.consume(input)));
      expect(outcomes.filter(outcome => outcome.outcome === 'consumed')).toHaveLength(1);
      expect(outcomes.filter(outcome => outcome.outcome === 'replayed')).toHaveLength(7);
      expect(outcomes.map(outcome => 'result' in outcome ? outcome.result : undefined))
        .toEqual(Array.from({ length: 8 }, () => consumeResult));

      const retryWithDifferentProposedResult = await store.consume({
        ...input,
        consumeResult: { ...consumeResult, requestId: randomUUID() },
      });
      expect(retryWithDifferentProposedResult).toEqual({
        outcome: 'replayed',
        result: consumeResult,
      });

      const mutatedAudience = `agent:${companionId}`;
      const mutated = {
        ...input,
        capabilityDigest: '9'.repeat(64),
        audienceDigest: hash(mutatedAudience),
        consumeResult: { ...consumeResult, audience: mutatedAudience },
      };
      await expect(store.consume(mutated)).resolves.toEqual({ outcome: 'mismatch' });
      const audit = await runtime.query<{
        actor_context: Record<string, unknown>;
        decision: string;
        reason_code: string;
        decision_context: Record<string, unknown>;
        replay_count: string;
        mismatch_count: string;
      }>(`
        SELECT audit.actor_context, audit.decision, audit.reason_code,
               audit.decision_context, replay.replay_count, replay.mismatch_count
        FROM ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events AS audit
        JOIN ${FLEET_AUTH_SCHEMA_NAME}.request_capability_consumptions AS replay
          ON replay.issuer = $1 AND replay.jti = $2
        WHERE audit.action = 'request_capability.consume'
          AND audit.reason_code = 'request_capability_mutated_replay'
      `, [input.issuer, input.jti]);
      expect(audit.rows).toEqual([expect.objectContaining({
        actor_context: { kind: 'request_capability' },
        decision: 'deny',
        reason_code: 'request_capability_mutated_replay',
        replay_count: '8',
        mismatch_count: '1',
        decision_context: expect.objectContaining({
          schemaVersion: 1,
          acceptedAudienceDigest: input.audienceDigest,
          mutatedAudienceDigest: mutated.audienceDigest,
          acceptedCapabilityDigest: input.capabilityDigest,
          mutatedCapabilityDigest: mutated.capabilityDigest,
        }),
      })]);
      expect(JSON.stringify(audit.rows)).not.toContain(audience);
      expect(JSON.stringify(audit.rows)).not.toContain(mutatedAudience);

      for (const authority of [runtime, backup]) {
        await expect(authority.query(`
          INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.request_capability_consumptions
            (issuer, jti, capability_digest, target_digest, body_digest,
             audience_digest, companion_digest, action_digest, resource_digest,
             parent_digest, decision_digest, authority_versions_digest,
             consume_result, expires_at)
          VALUES ('forged', 'forged', $1, $1, $1, $1, $1, $1, $1, $1, $1, $1,
                  '{}'::jsonb, clock_timestamp() + interval '1 minute')
        `, ['0'.repeat(64)])).rejects.toThrow(/permission denied/);
        await expect(authority.query(`
          DELETE FROM ${FLEET_AUTH_SCHEMA_NAME}.request_capability_consumptions
          WHERE issuer = $1 AND jti = $2
        `, [input.issuer, input.jti])).rejects.toThrow(/permission denied/);
      }
    } finally {
      await Promise.all([runtime.end(), backup.end()]);
    }
  }, TIMEOUT_MS);

  it('atomically consumes exact trusted-host recovery capabilities and fences authority advances', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const runtime = createPostgresPool(db.runtimeUrl, { max: 8, allowExitOnIdle: true });
    const backup = createPostgresPool(db.backupUrl, { max: 1, allowExitOnIdle: true });
    const store = new PostgresRequestCapabilityReplayStore(runtime);
    const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
    const companionId = '11111111-1111-4111-8111-111111111111';
    const audience = `recovery:${companionId}` as const;
    const decisionId = randomUUID();
    const expiresAt = new Date((Math.floor(Date.now() / 1_000) + 30) * 1_000);
    const consumeResult = {
      schemaVersion: 1 as const,
      kind: 'trusted_host_garden_recovery_receipt' as const,
      decision: 'allow' as const,
      outcome: 'recovery_ready' as const,
      requestId: randomUUID(),
      decisionId,
      targetDigest: '2'.repeat(64),
      audience,
      companionId,
      action: 'recovery.begin' as const,
      resourceDigest: '3'.repeat(64),
      reasonDigest: '4'.repeat(64),
      credentialId: '5'.repeat(64),
      authorityFloorDigest: '6'.repeat(64),
      expiresAt: Math.floor(expiresAt.getTime() / 1_000),
    };
    const input = {
      issuer: 'fleet-auth',
      jti: randomUUID(),
      capabilityDigest: '1'.repeat(64),
      targetDigest: consumeResult.targetDigest,
      bodyDigest: '7'.repeat(64),
      audienceDigest: hash(audience),
      companionDigest: hash(companionId),
      actionDigest: hash('recovery.begin'),
      resourceDigest: consumeResult.resourceDigest,
      parentDigest: hash('trusted_host_garden_recovery:v1'),
      decisionDigest: hash(decisionId),
      authorityVersionsDigest: consumeResult.authorityFloorDigest,
      authorityFloor: {
        authorityGeneration: 1,
        activationGeneration: 1,
        restoreCheckpoint: 0,
      },
      expiresAt,
      consumeResult,
    };
    try {
      const outcomes = await Promise.all(
        Array.from({ length: 8 }, () => store.consumeRecovery(input)),
      );
      expect(outcomes.filter(outcome => outcome.outcome === 'consumed')).toHaveLength(1);
      expect(outcomes.filter(outcome => outcome.outcome === 'replayed')).toHaveLength(7);
      expect(outcomes.map(outcome => 'result' in outcome ? outcome.result : undefined))
        .toEqual(Array.from({ length: 8 }, () => consumeResult));

      await expect(store.consumeRecovery({
        ...input,
        bodyDigest: '8'.repeat(64),
      })).resolves.toEqual({ outcome: 'mismatch' });

      await backup.query(`
        UPDATE ${FLEET_AUTH_SCHEMA_NAME}.authority_state
        SET authority_generation = authority_generation + 1,
            global_auth_epoch = global_auth_epoch + 1
        WHERE singleton = TRUE
      `);
      await expect(store.consumeRecovery({
        ...input,
        jti: randomUUID(),
        capabilityDigest: '9'.repeat(64),
      })).resolves.toEqual({ outcome: 'authority_changed' });

      const audit = await runtime.query<{
        reason_code: string;
        decision_context: Record<string, unknown>;
      }>(`
        SELECT reason_code, decision_context
        FROM ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
        WHERE action = 'trusted_host_recovery.consume'
        ORDER BY occurred_at
      `);
      expect(audit.rows).toHaveLength(10);
      expect(audit.rows.map(row => row.reason_code)).toEqual([
        'trusted_host_recovery_consumed',
        ...Array.from({ length: 7 }, () => 'trusted_host_recovery_replayed'),
        'trusted_host_recovery_mismatch',
        'trusted_host_recovery_authority_changed',
      ]);
      expect(audit.rows.at(-1)?.decision_context).toEqual(expect.objectContaining({
        action: 'recovery.begin',
        outcome: 'authority_changed',
        targetDigest: input.targetDigest,
        resourceDigest: input.resourceDigest,
        reasonDigest: consumeResult.reasonDigest,
        credentialId: consumeResult.credentialId,
        authorityFloorDigest: input.authorityVersionsDigest,
      }));
      expect(JSON.stringify(audit.rows)).not.toContain('trusted-host-independent-recovery-secret');
    } finally {
      await Promise.all([runtime.end(), backup.end()]);
    }
  }, TIMEOUT_MS);

  it('freshly reauthorizes child assertions against the exact parent and current authority', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const runtime = createPostgresPool(db.runtimeUrl, { max: 2, allowExitOnIdle: true });
    const migration = createPostgresPool(db.migrationUrl, { max: 1, allowExitOnIdle: true });
    const companionId = createCompanionId('11111111-1111-4111-8111-111111111111');
    const principalId = randomUUID();
    const parentDecisionId = randomUUID();
    const now = new Date('2030-01-01T00:00:00.000Z');
    const versions = {
      authorityGeneration: 1,
      globalAuthEpoch: 1,
      sessionAuthnVersion: 1,
      sessionAuthzVersion: 1,
      bindingVersion: 1,
      grantVersion: 1,
      policyVersion: 1,
    };
    const parentTarget = compileGatewayGardenRequestTarget({
      rawTarget: '/api/admin/images/generated?q=cat',
      method: 'GET',
      companionId,
      body: Buffer.alloc(0),
    });
    const childTarget = compileGatewayGardenRequestTarget({
      rawTarget: '/api/admin/images/generated/image-a',
      method: 'PATCH',
      companionId,
      body: Buffer.from('{"favorite":true}'),
      headers: { 'content-type': 'application/json' },
    });
    const providerAuthority: ProviderRevocationAuthorityPort = {
      sessionAuthorityGenerationIsCurrent: generation => generation === 1,
      fence: async () => {
        throw new Error('not used');
      },
    };
    const authority = new PostgresChildAssertionAuthority(runtime, {
      rolePolicy: {
        disabledActionsByRole: { owner: [], admin: [], member: [], guest: [] },
      },
    }, providerAuthority, () => now);
    const input = {
      operator: {
        kind: 'operator_process' as const,
        operatorId: `operator:${companionId}` as const,
        companionId,
      },
      parent: {
        issuer: 'fleet-auth',
        keyId: 'active',
        audience: `operator:${companionId}` as const,
        companionId,
        requestId: randomUUID(),
        decisionId: parentDecisionId,
        jti: randomUUID(),
        action: parentTarget.action,
        bodyDigest: parentTarget.bodyDigest,
        resourceDigest: parentTarget.resourceDigest,
        versions,
        targetDigest: parentTarget.targetDigest,
        issuedAt: Math.floor(now.getTime() / 1_000),
        notBefore: Math.floor(now.getTime() / 1_000),
        expiresAt: Math.floor(now.getTime() / 1_000) + 30,
      },
      parentTarget,
      childTarget,
    };
    try {
      await migration.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.human_principals
          (principal_id, status, authn_version, authz_version, binding_version,
           grant_version, policy_version, authority_generation, restore_state)
        VALUES ($1, 'active', 1, 1, 1, 1, 1, 1, 'live')
      `, [principalId]);
      await migration.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
          (provider, subject_id, principal_id, state, authority_generation, restore_state)
        VALUES ('discord', '123456789012345678', $1, 'active', 1, 'live')
      `, [principalId]);
      await migration.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state
          (companion_id, lifecycle, version, authority_generation, restore_state)
        VALUES ($1, 'active', 1, 1, 'live')
      `, [companionId]);
      await migration.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings
          (binding_id, principal_id, companion_id, contact_id, state,
           verification_provenance, version, authority_generation, restore_state)
        VALUES ($1, $2, $3, 'contact-1', 'active', '{}'::jsonb, 1, 1, 'live')
      `, [randomUUID(), principalId, companionId]);
      await migration.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_role_grants
          (grant_id, principal_id, companion_id, role, lifecycle, version,
           authority_generation, restore_state)
        VALUES ($1, $2, $3, 'owner', 'active', 1, 1, 'live')
      `, [randomUUID(), principalId, companionId]);
      await migration.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.browser_sessions
          (record_id, token_digest, csrf_digest, principal_id, audience, assurance,
           authn_version, authz_version, binding_version, grant_version, policy_version,
           global_auth_epoch, idle_expires_at, absolute_expires_at, provider,
           provider_subject_id)
        VALUES ($1, $2, $3, $4, 'fleet', 'oauth', 1, 1, 1, 1, 1, 1,
                $5, $6, 'discord', '123456789012345678')
      `, [
        randomUUID(),
        'a'.repeat(64),
        'b'.repeat(64),
        principalId,
        new Date(now.getTime() + 60_000),
        new Date(now.getTime() + 120_000),
      ]);
      await migration.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
          (event_id, actor_context, action, resource, decision, reason_code,
           companion_id, principal_id, authority_generation, global_auth_epoch,
           occurred_at)
        VALUES ($1, '{"kind":"browser_session"}'::jsonb, $2, $3, 'allow',
                'role_action_allowed', $4, $5, 1, 1, $6)
      `, [
        parentDecisionId,
        parentTarget.action,
        `companion:${companionId}`,
        companionId,
        principalId,
        now,
      ]);

      const allowed = await authority.reauthorize(input);
      expect(allowed).toMatchObject({ decision: 'allow', versions });
      if (allowed.decision !== 'allow') throw new Error('child authority fixture was denied');
      expect(allowed.decisionId).toMatch(/^[0-9a-f-]{36}$/u);

      await migration.query(`
        UPDATE ${FLEET_AUTH_SCHEMA_NAME}.human_principals
        SET policy_version = 2
        WHERE principal_id = $1
      `, [principalId]);
      await expect(authority.reauthorize(input)).resolves.toEqual({ decision: 'deny' });
      const audits = await runtime.query<{ decision: string; reason_code: string }>(`
        SELECT decision, reason_code
        FROM ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
        WHERE actor_context->>'kind' = 'operator_process'
        ORDER BY occurred_at, event_id
      `);
      expect(audits.rows).toEqual(expect.arrayContaining([
        { decision: 'allow', reason_code: 'child_authority_reauthorized' },
        { decision: 'deny', reason_code: 'child_authority_denied' },
      ]));
    } finally {
      await Promise.all([runtime.end(), migration.end()]);
    }
  }, TIMEOUT_MS);

  it('keeps one sanitized durable audit after mutated Hub replay expiry cleanup', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const pool = createPostgresPool(db.runtimeUrl, { max: 8, allowExitOnIdle: true });
    const migration = createPostgresPool(db.migrationUrl, { max: 1, allowExitOnIdle: true });
    const backup = createPostgresPool(db.backupUrl, { max: 1, allowExitOnIdle: true });
    const store = new PostgresHubDeviceAssertionReplayStore(pool);
    const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
    const context = {
      keyId: 'hub-2026-07',
      audience: 'https://fleet.example.test',
      companionId: '11111111-1111-4111-8111-111111111111',
      sessionId: 'realtime:office-device:session',
    };
    const jti = randomUUID();
    const input = {
      issuer: 'psfn-satellite-hub',
      jti,
      assertionDigest: 'a'.repeat(64),
      deviceId: 'office-device',
      enrollmentVersion: 7,
      expiresAt: new Date(Date.now() + 30_000),
      auditContext: {
        issuerDigest: digest('psfn-satellite-hub'),
        keyIdDigest: digest(context.keyId),
        audienceDigest: digest(context.audience),
        companionIdDigest: digest(context.companionId),
        deviceIdDigest: digest('office-device'),
        sessionIdDigest: digest(context.sessionId),
        enrollmentVersionDigest: digest('7'),
        jtiDigest: digest(jti),
      },
    };
    try {
      const outcomes = await Promise.all(Array.from({ length: 8 }, () => store.consume(input)));
      expect(outcomes.filter(result => result.outcome === 'consumed')).toHaveLength(1);
      expect(outcomes.filter(result => result.outcome === 'replayed')).toHaveLength(7);
      const exactRetryAudit = await pool.query<{ count: string }>(`
        SELECT COUNT(*)::text AS count
        FROM ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
        WHERE action = 'hub_device_assertion.verify'
      `);
      expect(exactRetryAudit.rows[0]?.count).toBe('0');

      const mutated = { ...input, assertionDigest: 'b'.repeat(64) };
      const mutatedOutcomes = await Promise.all(
        Array.from({ length: 8 }, () => store.consume(mutated)),
      );
      expect(mutatedOutcomes).toEqual(
        Array.from({ length: 8 }, () => ({ outcome: 'mismatch' })),
      );
      await expect(store.consume(mutated)).resolves.toEqual({ outcome: 'mismatch' });
      const audit = await pool.query<{
        assertion_digest: string;
        replay_count: string;
        last_replayed_at: Date | null;
        mismatch_count: string;
        last_mismatch_digest: string | null;
        last_mismatch_at: Date | null;
      }>(`
        SELECT assertion_digest, replay_count, last_replayed_at,
               mismatch_count, last_mismatch_digest, last_mismatch_at
        FROM ${FLEET_AUTH_SCHEMA_NAME}.hub_device_assertion_replays
        WHERE issuer = $1 AND jti = $2
      `, [input.issuer, input.jti]);
      expect(audit.rows).toEqual([expect.objectContaining({
        assertion_digest: input.assertionDigest,
        replay_count: '7',
        last_replayed_at: expect.any(Date),
        mismatch_count: '9',
        last_mismatch_digest: 'b'.repeat(64),
        last_mismatch_at: expect.any(Date),
      })]);

      await migration.query(`
        UPDATE ${FLEET_AUTH_SCHEMA_NAME}.hub_device_assertion_replays
        SET consumed_at = clock_timestamp() - interval '2 seconds',
            expires_at = clock_timestamp() - interval '1 second'
        WHERE issuer = $1 AND jti = $2
      `, [input.issuer, input.jti]);
      const cleanupJti = randomUUID();
      await store.consume({
        ...input,
        jti: cleanupJti,
        assertionDigest: 'c'.repeat(64),
        expiresAt: new Date(Date.now() + 30_000),
        auditContext: {
          ...input.auditContext,
          jtiDigest: digest(cleanupJti),
        },
      });

      const durableAudit = await pool.query<{
        actor_context: Record<string, unknown>;
        action: string;
        resource: string;
        decision: string;
        reason_code: string;
        companion_id: string | null;
        principal_id: string | null;
        authority_generation: string;
        global_auth_epoch: string;
        correlation_id: string;
        decision_context: Record<string, unknown>;
        replay_count: string;
      }>(`
        SELECT audit.actor_context, audit.action, audit.resource, audit.decision,
               audit.reason_code, audit.companion_id, audit.principal_id,
               audit.authority_generation, audit.global_auth_epoch,
               audit.correlation_id, audit.decision_context,
               (SELECT COUNT(*)::text
                FROM ${FLEET_AUTH_SCHEMA_NAME}.hub_device_assertion_replays
                WHERE issuer = $1 AND jti = $2) AS replay_count
        FROM ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events AS audit
        WHERE audit.action = 'hub_device_assertion.verify'
          AND audit.reason_code = 'mutated_replay'
      `, [input.issuer, input.jti]);
      expect(durableAudit.rows).toEqual([{
        actor_context: { kind: 'hub_device_assertion' },
        action: 'hub_device_assertion.verify',
        resource: 'hub-device-assertion-replay',
        decision: 'deny',
        reason_code: 'mutated_replay',
        companion_id: null,
        principal_id: null,
        authority_generation: '1',
        global_auth_epoch: '1',
        correlation_id: expect.stringMatching(/^[0-9a-f]{64}$/),
        decision_context: {
          schemaVersion: 1,
          issuerDigest: digest(input.issuer),
          keyIdDigest: digest(context.keyId),
          audienceDigest: digest(context.audience),
          companionIdDigest: digest(context.companionId),
          deviceIdDigest: digest(input.deviceId),
          sessionIdDigest: digest(context.sessionId),
          enrollmentVersionDigest: digest(String(input.enrollmentVersion)),
          jtiDigest: digest(input.jti),
          acceptedAssertionDigest: input.assertionDigest,
          mutatedAssertionDigest: mutated.assertionDigest,
        },
        replay_count: '0',
      }]);
      expect(JSON.stringify(durableAudit.rows)).not.toContain(input.deviceId);
      expect(JSON.stringify(durableAudit.rows)).not.toContain(context.sessionId);

      const durableEvent = durableAudit.rows.at(0);
      if (!durableEvent) throw new Error('Durable Hub replay audit fixture is unavailable');
      for (const authority of [pool, backup]) {
        await expect(authority.query(`
          INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.hub_device_assertion_replays
            (issuer, jti, assertion_digest, device_id, enrollment_version, expires_at,
             key_id_digest, audience_digest, companion_id_digest, session_id_digest)
          VALUES ('forged-hub', $1, $2, 'forged-device', 1,
                  clock_timestamp() + interval '1 minute', $2, $2, $2, $2)
        `, [randomUUID(), 'f'.repeat(64)])).rejects.toThrow(/permission denied/);
        await expect(authority.query(`
          UPDATE ${FLEET_AUTH_SCHEMA_NAME}.hub_device_assertion_replays
          SET mismatch_count = mismatch_count + 1
          WHERE issuer = $1 AND jti = $2
        `, [mutated.issuer, mutated.jti])).rejects.toThrow(/permission denied/);
        await expect(authority.query(`
          DELETE FROM ${FLEET_AUTH_SCHEMA_NAME}.hub_device_assertion_replays
          WHERE issuer = $1 AND jti = $2
        `, [mutated.issuer, mutated.jti])).rejects.toThrow(/permission denied/);
        await expect(authority.query(`
          INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
            (event_id, actor_context, action, resource, decision, reason_code,
             authority_generation, global_auth_epoch, correlation_id, decision_context)
          VALUES ($1, '{"kind":"hub_device_assertion"}'::jsonb,
                  'hub_device_assertion.verify', 'hub-device-assertion-replay',
                  'deny', 'mutated_replay', 1, 1, $2, $3::jsonb)
        `, [
          randomUUID(),
          durableEvent.correlation_id,
          JSON.stringify(durableEvent.decision_context),
        ])).rejects.toThrow(/bounded fleet_auth procedure/);
      }
      await expect(backup.query(`
        SELECT ${FLEET_AUTH_CONSUME_HUB_REPLAY_FUNCTION_NAME}(
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10, $11, $12, $13, $14
        )
      `, [
        input.issuer, input.jti, input.assertionDigest, input.deviceId,
        input.enrollmentVersion, input.expiresAt,
        ...Object.values(input.auditContext),
      ])).rejects.toThrow(/permission denied/);
      await expect(pool.query(`
        SELECT ${FLEET_AUTH_IMPORT_HUB_REPLAY_AUDIT_FUNCTION_NAME}(
          $1, 1, 1, clock_timestamp(), $2::jsonb
        )
      `, [
        randomUUID(),
        JSON.stringify(durableEvent.decision_context),
      ])).rejects.toThrow(/permission denied/);

      await expect(migration.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
          (event_id, actor_context, action, resource, decision, reason_code,
           authority_generation, global_auth_epoch, correlation_id, decision_context)
        VALUES ($1, '{"kind":"hub_device_assertion"}'::jsonb,
                'hub_device_assertion.verify', 'hub-device-assertion-replay',
                'deny', 'mutated_replay', 1, 1, NULL, $2::jsonb)
      `, [
        randomUUID(),
        JSON.stringify(durableEvent.decision_context),
      ])).rejects.toThrow(/authorization_audit_hub_mutated_replay_canonical/);
      await expect(migration.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
          (event_id, actor_context, action, resource, decision, reason_code,
           authority_generation, global_auth_epoch, correlation_id, decision_context)
        VALUES ($1, '{"kind":"hub_device_assertion"}'::jsonb,
                'hub_device_assertion.verify', 'hub-device-assertion-replay',
                'deny', 'mutated_replay', 1, 1, $2, $3::jsonb)
      `, [
        randomUUID(),
        durableEvent.correlation_id,
        JSON.stringify(durableEvent.decision_context),
      ])).rejects.toThrow(/authorization_audit_hub_mutated_replay_unique/);

      const rejectedJti = randomUUID();
      const rejectedInput = {
        ...input,
        jti: rejectedJti,
        assertionDigest: 'd'.repeat(64),
        auditContext: {
          ...input.auditContext,
          jtiDigest: digest(rejectedJti),
        },
      };
      await store.consume(rejectedInput);
      await migration.query(`
        CREATE FUNCTION ${FLEET_AUTH_SCHEMA_NAME}.reject_hub_mutated_replay_audit_insert()
        RETURNS trigger
        LANGUAGE plpgsql
        AS $$
        BEGIN
          IF NEW.action = 'hub_device_assertion.verify' THEN
            RAISE EXCEPTION 'forced mutated-replay audit failure' USING ERRCODE = '42501';
          END IF;
          RETURN NEW;
        END;
        $$;
        CREATE TRIGGER reject_hub_mutated_replay_audit_insert
          BEFORE INSERT ON ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
          FOR EACH ROW EXECUTE FUNCTION ${FLEET_AUTH_SCHEMA_NAME}.reject_hub_mutated_replay_audit_insert();
      `);
      await expect(store.consume({ ...rejectedInput, assertionDigest: 'e'.repeat(64) }))
        .rejects.toThrow(/forced mutated-replay audit failure/);
      const failedAudit = await pool.query<{
        mismatch_count: string;
        audit_count: string;
      }>(`
        SELECT replay.mismatch_count,
               (SELECT COUNT(*)::text
                FROM ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
                WHERE decision_context->>'jtiDigest' = $2) AS audit_count
        FROM ${FLEET_AUTH_SCHEMA_NAME}.hub_device_assertion_replays AS replay
        WHERE replay.issuer = $1 AND replay.jti = $3
      `, [rejectedInput.issuer, rejectedInput.auditContext.jtiDigest, rejectedInput.jti]);
      expect(failedAudit.rows).toEqual([{ mismatch_count: '0', audit_count: '0' }]);
    } finally {
      await Promise.all([pool.end(), migration.end(), backup.end()]);
    }
  }, TIMEOUT_MS);

  it('rejects every dangerous PostgreSQL role attribute on runtime, migration, and backup authorities before schema/data work', async () => {
    if (!harness) throw new Error('Postgres harness unavailable');
    const db = await freshDatabase();
    const probeRoles: FleetAuthDatabaseRoles = {
      runtime: 'probe_fleet_runtime',
      migration: 'probe_fleet_migration',
      backupRestore: 'probe_fleet_backup',
    };
    const probePassword = 'probe-password';
    const probeUrl = (role: keyof FleetAuthDatabaseRoles): string => {
      const url = new URL(db.adminUrl);
      url.username = probeRoles[role];
      url.password = probePassword;
      return url.toString();
    };
    const authorities: Array<{
      role: keyof FleetAuthDatabaseRoles;
      run: () => Promise<unknown>;
    }> = [
      {
        role: 'migration',
        run: () => migrateFleetAuthSchema({ databaseUrl: probeUrl('migration'), roles: probeRoles }),
      },
      {
        role: 'runtime',
        run: () => assertFleetAuthRuntimePrivileges(probeUrl('runtime'), probeRoles),
      },
      {
        role: 'backupRestore',
        run: () => assertFleetAuthBackupRestorePrivileges(probeUrl('backupRestore'), probeRoles),
      },
    ];
    const forbiddenAttributes = [
      'SUPERUSER',
      'CREATEROLE',
      'CREATEDB',
      'REPLICATION',
      'BYPASSRLS',
    ] as const;
    const admin = createPostgresPool(harness.adminDatabaseUrl, { max: 1 });
    try {
      for (const role of Object.values(probeRoles)) {
        await admin.query(
          `CREATE ROLE ${quoteIdentifier(role)} LOGIN NOINHERIT CONNECTION LIMIT 16 PASSWORD '${probePassword}'`,
        );
      }
      // A least-privilege LOGIN role with none of the forbidden attributes must
      // still reach the normal preflight (and fail only later on the missing
      // fleet_auth schema/privileges), proving the attribute gate does not
      // over-reject valid roles.
      await expect(assertFleetAuthRuntimePrivileges(probeUrl('runtime'), probeRoles))
        .rejects.toThrow(/least-privilege boundary|fleet_auth/i);

      for (const attribute of forbiddenAttributes) {
        for (const { role, run } of authorities) {
          await admin.query(
            `ALTER ROLE ${quoteIdentifier(probeRoles[role])} WITH ${attribute}`,
          );
          try {
            await expect(run()).rejects.toThrow(
              new RegExp(`must not hold cluster authority attributes: [A-Z, ]*${attribute}`),
            );
          } finally {
            await admin.query(
              `ALTER ROLE ${quoteIdentifier(probeRoles[role])} WITH NO${attribute}`,
            );
          }
        }
      }
    } finally {
      for (const role of Object.values(probeRoles)) {
        await admin.query(`DROP ROLE IF EXISTS ${quoteIdentifier(role)}`).catch(() => undefined);
      }
      await admin.end();
    }
  }, TIMEOUT_MS);

  it('denies a REPLICATION runtime role that can otherwise create a physical replication slot', async () => {
    if (!harness) throw new Error('Postgres harness unavailable');
    const db = await freshDatabase();
    const probeRoles: FleetAuthDatabaseRoles = {
      runtime: 'probe_repl_runtime',
      migration: 'probe_repl_migration',
      backupRestore: 'probe_repl_backup',
    };
    const probePassword = 'probe-password';
    const runtimeUrl = (() => {
      const url = new URL(db.adminUrl);
      url.username = probeRoles.runtime;
      url.password = probePassword;
      return url.toString();
    })();
    const admin = createPostgresPool(harness.adminDatabaseUrl, { max: 1 });
    const slotName = `probe_slot_${randomUUID().replaceAll('-', '')}`;
    try {
      for (const role of Object.values(probeRoles)) {
        await admin.query(
          `CREATE ROLE ${quoteIdentifier(role)} LOGIN NOINHERIT REPLICATION CONNECTION LIMIT 16 PASSWORD '${probePassword}'`,
        );
      }
      // The preflight must reject the REPLICATION runtime credential before any
      // schema/data work.
      await expect(assertFleetAuthRuntimePrivileges(runtimeUrl, probeRoles))
        .rejects.toThrow(/must not hold cluster authority attributes: [A-Z, ]*REPLICATION/);

      // Prove the danger the gate blocks is real: the same REPLICATION login
      // role can create a physical replication slot (WAL disclosure and
      // storage-exhaustion vector) once it is allowed to connect and act.
      const replica = createPostgresPool(runtimeUrl, { max: 1 });
      try {
        await replica.query('SELECT pg_create_physical_replication_slot($1)', [slotName]);
        const slots = await replica.query<{ slot_name: string }>(
          `SELECT slot_name FROM pg_replication_slots WHERE slot_name = $1`,
          [slotName],
        );
        expect(slots.rows.map(row => row.slot_name)).toEqual([slotName]);
      } finally {
        await replica.query('SELECT pg_drop_replication_slot($1)', [slotName]).catch(() => undefined);
        await replica.end();
      }
    } finally {
      for (const role of Object.values(probeRoles)) {
        await admin.query(`DROP ROLE IF EXISTS ${quoteIdentifier(role)}`).catch(() => undefined);
      }
      await admin.end();
    }
  }, TIMEOUT_MS);

  it('rejects unsafe login posture and target-database ownership for every authority role', async () => {
    if (!harness) throw new Error('Postgres harness unavailable');
    const db = await freshDatabase();
    const databaseName = decodeURIComponent(new URL(db.adminUrl).pathname.slice(1));
    const probeRoles: FleetAuthDatabaseRoles = {
      runtime: 'probe_posture_runtime',
      migration: 'probe_posture_migration',
      backupRestore: 'probe_posture_backup',
    };
    const probePassword = 'probe-password';
    const probeUrl = (role: keyof FleetAuthDatabaseRoles): string => {
      const url = new URL(db.adminUrl);
      url.username = probeRoles[role];
      url.password = probePassword;
      return url.toString();
    };
    const authorities: Array<{
      role: keyof FleetAuthDatabaseRoles;
      run: () => Promise<unknown>;
    }> = [
      {
        role: 'migration',
        run: () => migrateFleetAuthSchema({ databaseUrl: probeUrl('migration'), roles: probeRoles }),
      },
      {
        role: 'runtime',
        run: () => assertFleetAuthRuntimePrivileges(probeUrl('runtime'), probeRoles),
      },
      {
        role: 'backupRestore',
        run: () => assertFleetAuthBackupRestorePrivileges(probeUrl('backupRestore'), probeRoles),
      },
    ];
    const unsafePostures = [
      {
        unsafe: 'INHERIT',
        reset: 'NOINHERIT',
        expected: /must be NOINHERIT, credential-valid, finite CONNECTION LIMIT >= 1/,
      },
      {
        unsafe: "VALID UNTIL '2000-01-01'",
        reset: "VALID UNTIL 'infinity'",
        expected: /credential-valid|password authentication failed/,
      },
      {
        unsafe: 'CONNECTION LIMIT -1',
        reset: 'CONNECTION LIMIT 16',
        expected: /must be NOINHERIT, credential-valid, finite CONNECTION LIMIT >= 1/,
      },
      {
        unsafe: 'CONNECTION LIMIT 0',
        reset: 'CONNECTION LIMIT 16',
        expected: /finite CONNECTION LIMIT|too many connections for role/,
      },
    ] as const;
    const admin = createPostgresPool(harness.adminDatabaseUrl, { max: 1 });
    try {
      for (const role of Object.values(probeRoles)) {
        await admin.query(
          `CREATE ROLE ${quoteIdentifier(role)} LOGIN NOINHERIT CONNECTION LIMIT 16 PASSWORD '${probePassword}'`,
        );
      }
      for (const { role, run } of authorities) {
        for (const posture of unsafePostures) {
          await admin.query(
            `ALTER ROLE ${quoteIdentifier(probeRoles[role])} WITH ${posture.unsafe}`,
          );
          try {
            await expect(run()).rejects.toThrow(posture.expected);
          } finally {
            await admin.query(
              `ALTER ROLE ${quoteIdentifier(probeRoles[role])} WITH ${posture.reset}`,
            );
          }
        }

        await admin.query(
          `ALTER DATABASE ${quoteIdentifier(databaseName)} OWNER TO ${quoteIdentifier(probeRoles[role])}`,
        );
        try {
          await expect(run()).rejects.toThrow(/must not own the target database/);
        } finally {
          await admin.query(
            `ALTER DATABASE ${quoteIdentifier(databaseName)} OWNER TO postgres`,
          );
        }
      }
    } finally {
      await admin.query(
        `ALTER DATABASE ${quoteIdentifier(databaseName)} OWNER TO postgres`,
      ).catch(() => undefined);
      for (const role of Object.values(probeRoles)) {
        await admin.query(`DROP ROLE IF EXISTS ${quoteIdentifier(role)}`).catch(() => undefined);
      }
      await admin.end();
    }
  }, TIMEOUT_MS);

  it('rejects a pre-created fleet_auth schema owned outside migration authority', async () => {
    const db = await freshDatabase();
    const admin = createPostgresPool(db.adminUrl, { max: 1 });
    try {
      await admin.query(
        `CREATE SCHEMA ${FLEET_AUTH_SCHEMA_NAME} AUTHORIZATION ${quoteIdentifier(COMPANION_ROLE)}`,
      );
    } finally {
      await admin.end();
    }
    await expect(migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES }))
      .rejects.toThrow(/schema must be owned by the configured migration role/);
  }, TIMEOUT_MS);

  it('gives broker runtime DML but no DDL/ledger access and denies the companion role', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    await expect(assertFleetAuthRuntimePrivileges(db.runtimeUrl, ROLES)).resolves.toBeUndefined();

    const runtime = createPostgresPool(db.runtimeUrl, { max: 1 });
    const companion = createPostgresPool(db.companionUrl, { max: 1 });
    const principalId = randomUUID();
    try {
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.human_principals
          (principal_id, status, authority_generation)
         VALUES ($1, 'pending', 1)`,
        [principalId],
      );
      expect(await hasDurableFleetAuthAuthority(runtime)).toBe(true);
      await expect(runtime.query(
        `CREATE TABLE ${FLEET_AUTH_SCHEMA_NAME}.runtime_escape (id integer)`,
      )).rejects.toThrow(/permission denied/);
      await expect(runtime.query(
        `SELECT * FROM ${FLEET_AUTH_SCHEMA_NAME}.schema_migrations`,
      )).rejects.toThrow(/permission denied/);
      await expect(runtime.query(
        `UPDATE ${FLEET_AUTH_SCHEMA_NAME}.authority_state
         SET authority_generation = authority_generation + 1 WHERE singleton = TRUE`,
      )).rejects.toThrow(/permission denied/);
      await expect(runtime.query(
        `DELETE FROM ${FLEET_AUTH_SCHEMA_NAME}.authority_state WHERE singleton = TRUE`,
      )).rejects.toThrow(/permission denied/);
      await expect(runtime.query(
        `SELECT * FROM ${FLEET_AUTH_RECONCILE_FUNCTION_NAME}($1, 1000, 1000, 1, $2)`,
        ['a'.repeat(64), randomUUID()],
      )).rejects.toThrow(/permission denied/);
      await expect(companion.query(
        `SELECT * FROM ${FLEET_AUTH_SCHEMA_NAME}.human_principals`,
      )).rejects.toThrow(/permission denied/);
    } finally {
      await runtime.end();
      await companion.end();
    }
  }, TIMEOUT_MS);

  it('gives the coordinator backup/restore DML but no DDL or migration authority', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    await expect(assertFleetAuthBackupRestorePrivileges(db.backupUrl, ROLES))
      .resolves.toBeUndefined();
    const backup = createPostgresPool(db.backupUrl, { max: 1 });
    try {
      await backup.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.human_principals
          (principal_id, status, authority_generation, restore_state)
         VALUES ($1, 'quarantined', 2, 'quarantined')`,
        [randomUUID()],
      );
      await expect(backup.query(
        `CREATE TABLE ${FLEET_AUTH_SCHEMA_NAME}.backup_escape (id integer)`,
      )).rejects.toThrow(/permission denied/);
      await expect(backup.query(
        `DELETE FROM ${FLEET_AUTH_SCHEMA_NAME}.schema_migrations`,
      )).rejects.toThrow(/permission denied/);
    } finally {
      await backup.end();
    }
  }, TIMEOUT_MS);

  it('rejects cross-role membership that could SET ROLE into migration authority', async () => {
    if (!harness) throw new Error('Postgres harness unavailable');
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const admin = createPostgresPool(harness.adminDatabaseUrl, { max: 1 });
    try {
      await admin.query(
        `GRANT ${quoteIdentifier(ROLES.migration)} TO ${quoteIdentifier(ROLES.runtime)}`,
      );
      await expect(assertFleetAuthRuntimePrivileges(db.runtimeUrl, ROLES))
        .rejects.toThrow(/must have no role memberships or SET ROLE targets/);
    } finally {
      await admin.query(
        `REVOKE ${quoteIdentifier(ROLES.migration)} FROM ${quoteIdentifier(ROLES.runtime)}`,
      );
      await admin.end();
    }
  }, TIMEOUT_MS);

  it('rejects direct and transitive membership in external roles, including server-program authority', async () => {
    if (!harness) throw new Error('Postgres harness unavailable');
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const admin = createPostgresPool(harness.adminDatabaseUrl, { max: 1 });
    const bridgeRole = `probe_bridge_${randomUUID().replaceAll('-', '')}`;
    try {
      await admin.query(`CREATE ROLE ${quoteIdentifier(bridgeRole)} NOLOGIN`);
      await admin.query(
        `GRANT pg_execute_server_program TO ${quoteIdentifier(bridgeRole)}`,
      );
      await admin.query(
        `GRANT ${quoteIdentifier(bridgeRole)} TO ${quoteIdentifier(ROLES.runtime)}`,
      );
      await expect(assertFleetAuthRuntimePrivileges(db.runtimeUrl, ROLES))
        .rejects.toThrow(/must have no role memberships.*pg_execute_server_program/i);
    } finally {
      await admin.query(
        `REVOKE ${quoteIdentifier(bridgeRole)} FROM ${quoteIdentifier(ROLES.runtime)}`,
      ).catch(() => undefined);
      await admin.query(
        `REVOKE pg_execute_server_program FROM ${quoteIdentifier(bridgeRole)}`,
      ).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS ${quoteIdentifier(bridgeRole)}`).catch(() => undefined);
      await admin.end();
    }
  }, TIMEOUT_MS);

  it('rejects every inverse membership into protected authorities, including the companion role', async () => {
    if (!harness) throw new Error('Postgres harness unavailable');
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const admin = createPostgresPool(harness.adminDatabaseUrl, { max: 1 });
    const protectedRoles = Object.values(ROLES);
    const memberships = protectedRoles.flatMap(protectedRole => [
      ...protectedRoles
        .filter(memberRole => memberRole !== protectedRole)
        .map(memberRole => ({ protectedRole, memberRole })),
      { protectedRole, memberRole: COMPANION_ROLE },
    ]);
    try {
      for (const { protectedRole, memberRole } of memberships) {
        await admin.query(
          `GRANT ${quoteIdentifier(protectedRole)} TO ${quoteIdentifier(memberRole)}`,
        );
        await expect(migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES }))
          .rejects.toThrow(/no role memberships|unexpected role membership.*fleet auth authority/i);
        await admin.query(
          `REVOKE ${quoteIdentifier(protectedRole)} FROM ${quoteIdentifier(memberRole)}`,
        );
      }
    } finally {
      for (const { protectedRole, memberRole } of memberships) {
        await admin.query(
          `REVOKE ${quoteIdentifier(protectedRole)} FROM ${quoteIdentifier(memberRole)}`,
        ).catch(() => undefined);
      }
      await admin.end();
    }
  }, TIMEOUT_MS);

  it('rejects privilege drift and migration restores the exact runtime/backup matrix', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const migration = createPostgresPool(db.migrationUrl, { max: 1 });
    try {
      for (const role of [ROLES.runtime, ROLES.backupRestore]) {
        await migration.query(
          `GRANT TRUNCATE, REFERENCES, TRIGGER
             ON ${FLEET_AUTH_SCHEMA_NAME}.human_principals TO ${quoteIdentifier(role)}`,
        );
        await migration.query(
          `GRANT UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
             ON ${FLEET_AUTH_SCHEMA_NAME}.provider_subject_tombstones TO ${quoteIdentifier(role)}`,
        );
      }
      await expect(assertFleetAuthRuntimePrivileges(db.runtimeUrl, ROLES))
        .rejects.toThrow(/exact DML privileges/i);
      await expect(assertFleetAuthBackupRestorePrivileges(db.backupUrl, ROLES))
        .rejects.toThrow(/exact DML privileges/i);

      await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
      await expect(assertFleetAuthRuntimePrivileges(db.runtimeUrl, ROLES)).resolves.toBeUndefined();
      await expect(assertFleetAuthBackupRestorePrivileges(db.backupUrl, ROLES))
        .resolves.toBeUndefined();

      const boundaryBackup = createPostgresPool(db.backupUrl, { max: 1 });
      const boundaryRuntime = createPostgresPool(db.runtimeUrl, { max: 1 });
      try {
        const backupBoundary = await boundaryBackup.query<{
          can_insert: boolean;
          can_update: boolean;
          can_delete: boolean;
          can_import: boolean;
        }>(`
          SELECT
            has_table_privilege(current_user,
              '${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state', 'INSERT') AS can_insert,
            has_table_privilege(current_user,
              '${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state', 'UPDATE') AS can_update,
            has_table_privilege(current_user,
              '${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state', 'DELETE') AS can_delete,
            has_function_privilege(current_user,
              '${FLEET_AUTH_IMPORT_RESTORED_COMPANION_FUNCTION_NAME}(${FLEET_AUTH_IMPORT_RESTORED_COMPANION_FUNCTION_ARG_TYPES})',
              'EXECUTE') AS can_import
        `);
        expect(backupBoundary.rows[0]).toEqual({
          can_insert: false,
          can_update: true,
          can_delete: false,
          can_import: true,
        });
        const runtimeBoundary = await boundaryRuntime.query<{ can_import: boolean }>(`
          SELECT has_function_privilege(current_user,
            '${FLEET_AUTH_IMPORT_RESTORED_COMPANION_FUNCTION_NAME}(${FLEET_AUTH_IMPORT_RESTORED_COMPANION_FUNCTION_ARG_TYPES})',
            'EXECUTE') AS can_import
        `);
        expect(runtimeBoundary.rows[0]?.can_import).toBe(false);
      } finally {
        await Promise.all([boundaryBackup.end(), boundaryRuntime.end()]);
      }

      const runtime = createPostgresPool(db.runtimeUrl, { max: 1 });
      const backup = createPostgresPool(db.backupUrl, { max: 1 });
      try {
        await expect(runtime.query(
          `DELETE FROM ${FLEET_AUTH_SCHEMA_NAME}.provider_subject_tombstones`,
        )).rejects.toThrow(/permission denied/);
        await expect(runtime.query(
          `TRUNCATE ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events`,
        )).rejects.toThrow(/permission denied/);
        await expect(backup.query(
          `UPDATE ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
           SET action = 'rewritten'`,
        )).rejects.toThrow(/permission denied/);
        await expect(backup.query(
          `DELETE FROM ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events`,
        )).rejects.toThrow(/permission denied/);
      } finally {
        await Promise.all([runtime.end(), backup.end()]);
      }
    } finally {
      await migration.end();
    }
  }, TIMEOUT_MS);

  it('rejects drifted fleet_auth grants to a companion role', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const migration = createPostgresPool(db.migrationUrl, { max: 1 });
    try {
      await migration.query(
        `GRANT SELECT ON ${FLEET_AUTH_SCHEMA_NAME}.human_principals TO ${quoteIdentifier(COMPANION_ROLE)}`,
      );
      await expect(assertFleetAuthRuntimePrivileges(db.runtimeUrl, ROLES))
        .rejects.toThrow(/unexpected fleet_auth grantees.*companion_runtime/);
    } finally {
      await migration.query(
        `REVOKE ALL ON ${FLEET_AUTH_SCHEMA_NAME}.human_principals FROM ${quoteIdentifier(COMPANION_ROLE)}`,
      );
      await migration.end();
    }
  }, TIMEOUT_MS);

  it('enforces immutable history/audit and keeps the passkey authority tables dropped', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const runtime = createPostgresPool(db.runtimeUrl, { max: 1 });
    const principalId = randomUUID();
    try {
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.human_principals
          (principal_id, status, authority_generation)
         VALUES ($1, 'pending', 1)`,
        [principalId],
      );
      const auditId = randomUUID();
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
          (event_id, actor_context, action, resource, decision, authority_generation, global_auth_epoch)
         VALUES ($1, '{"kind":"system"}'::jsonb, 'startup', 'fleet_auth', 'allow', 1, 1)`,
        [auditId],
      );
      await expect(runtime.query(
        `UPDATE ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
         SET action = 'rewritten' WHERE event_id = $1`,
        [auditId],
      )).rejects.toThrow(/permission denied|append-only/);
      await expect(runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
          (event_id, actor_context, action, resource, decision, reason_code,
           authority_generation, global_auth_epoch, correlation_id, decision_context)
         VALUES ($1, '{"kind":"browser"}'::jsonb, 'hub_device_assertion.verify',
                 'raw-assertion', 'deny', 'mutated_replay', 1, 1, $2, '{}'::jsonb)`,
        [randomUUID(), 'c'.repeat(64)],
      )).rejects.toThrow(/bounded fleet_auth procedure|authorization_audit_hub_mutated_replay_shape/);

      // D2 dropped the WebAuthn authority tables outright: no residual row can
      // be written into fleet_auth at all, valid shape or not.
      for (const table of ['passkey_credentials', 'step_up_challenges', 'jit_authorization_grants']) {
        await expect(runtime.query(
          `SELECT 1 FROM ${FLEET_AUTH_SCHEMA_NAME}.${table} LIMIT 1`,
        )).rejects.toThrow(/does not exist/);
      }
      // The surviving escalation grant table refuses an unknown assurance tier.
      await expect(runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.escalation_grants
          (grant_id, principal_id, browser_session_id, companion_id, action, route_id,
           scope_digest, reason_digest, assurance_requirement, exact_origin,
           authz_version, binding_version, grant_version, policy_version,
           global_auth_epoch, created_at, expires_at)
         VALUES ($1, $2, $3, $4, 'memory.reveal', 'POST /api/admin/memory/:id/reveal',
                 $5, $6, 'webauthn_uv', 'https://fleet.example.test', 1, 1, 1, 1, 1,
                 clock_timestamp(), clock_timestamp() + interval '5 minutes')`,
        [randomUUID(), principalId, randomUUID(), randomUUID(), 'a'.repeat(64), 'b'.repeat(64)],
      )).rejects.toThrow(/check constraint|violates/);
    } finally {
      await runtime.end();
    }
  }, TIMEOUT_MS);

  it('preserves history-only provider ownership when the backup role restores immutable history', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const backup = createPostgresPool(db.backupUrl, { max: 1 });
    const runtime = createPostgresPool(db.runtimeUrl, { max: 1 });
    const historicalPrincipalId = randomUUID();
    const replacementPrincipalId = randomUUID();
    const subjectId = '123456789012345680';
    try {
      await backup.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.provider_subject_history
          (event_id, provider, subject_id, principal_id, state, event_type,
           authority_generation, payload)
         VALUES ($1, 'discord', $2, $3, 'revoked', 'unlinked', 1, '{}')`,
        [randomUUID(), subjectId, historicalPrincipalId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.human_principals
          (principal_id, status, authority_generation)
         VALUES ($1, 'pending', 1)`,
        [replacementPrincipalId],
      );
      await expect(runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
          (provider, subject_id, principal_id, state, authority_generation)
         VALUES ('discord', $1, $2, 'pending', 1)`,
        [subjectId, replacementPrincipalId],
      )).rejects.toThrow(/permanently bound to another principal/);
    } finally {
      await backup.end();
      await runtime.end();
    }
  }, TIMEOUT_MS);

  it('permanently fences provider subjects and serializes competing contact claims across replicas', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const replicaA = createPostgresPool(db.runtimeUrl, { max: 1 });
    const replicaB = createPostgresPool(db.runtimeUrl, { max: 1 });
    const principalA = randomUUID();
    const principalB = randomUUID();
    const companionId = randomUUID();
    const providerSubject = '123456789012345679';
    try {
      await replicaA.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.human_principals
          (principal_id, status, authority_generation)
         VALUES ($1, 'pending', 1), ($2, 'pending', 1)`,
        [principalA, principalB],
      );

      const providerRace = await Promise.allSettled([
        replicaA.query(
          `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
            (provider, subject_id, principal_id, state, authority_generation)
           VALUES ('discord', $1, $2, 'pending', 1)`,
          [providerSubject, principalA],
        ),
        replicaB.query(
          `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
            (provider, subject_id, principal_id, state, authority_generation)
           VALUES ('discord', $1, $2, 'pending', 1)`,
          [providerSubject, principalB],
        ),
      ]);
      expect(providerRace.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      const winner = await replicaA.query<{ principal_id: string }>(
        `SELECT principal_id FROM ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
         WHERE provider = 'discord' AND subject_id = $1`,
        [providerSubject],
      );
      const winnerId = winner.rows[0]!.principal_id;
      await expect(replicaA.query(
        `DELETE FROM ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
         WHERE provider = 'discord' AND subject_id = $1`,
        [providerSubject],
      )).rejects.toThrow(/must be permanently tombstoned/i);
      await replicaA.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.provider_subject_tombstones
          (provider, subject_id, prior_principal_id, authority_generation, revoked_at, reason_digest)
         VALUES ('discord', $1, $2, 2, clock_timestamp(), $3)`,
        [providerSubject, winnerId, 'a'.repeat(64)],
      );
      await replicaA.query(
        `DELETE FROM ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
         WHERE provider = 'discord' AND subject_id = $1`,
        [providerSubject],
      );
      await expect(replicaB.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
          (provider, subject_id, principal_id, state, authority_generation)
         VALUES ('discord', $1, $2, 'pending', 2)`,
        [providerSubject, winnerId === principalA ? principalB : principalA],
      )).rejects.toThrow(/permanently bound|tombstoned/i);

      const contactRace = await Promise.allSettled([
        replicaA.query(
          `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings
            (binding_id, principal_id, companion_id, contact_id, state,
             verification_provenance, authority_generation)
           VALUES ($1, $2, $3, 'same-contact', 'pending', '{"kind":"race-a"}', 2)`,
          [randomUUID(), principalA, companionId],
        ),
        replicaB.query(
          `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings
            (binding_id, principal_id, companion_id, contact_id, state,
             verification_provenance, authority_generation)
           VALUES ($1, $2, $3, 'same-contact', 'active', '{"kind":"race-b"}', 2)`,
          [randomUUID(), principalB, companionId],
        ),
      ]);
      expect(contactRace.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      const bindings = await replicaA.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings
         WHERE companion_id = $1 AND contact_id = 'same-contact'
           AND state IN ('active', 'pending')`,
        [companionId],
      );
      expect(bindings.rows[0]?.count).toBe('1');
    } finally {
      await replicaA.end();
      await replicaB.end();
    }
  }, TIMEOUT_MS);

  it('fences every ephemeral authority on same-generation disable/re-enable but not ordinary restart', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const runtime = createPostgresPool(db.runtimeUrl, { max: 1 });
    // The runtime role can no longer mint trusted-host ceremonies; the schema
    // owner (migration role) authors this fixture ceremony instead.
    const migration = createPostgresPool(db.migrationUrl, { max: 1 });
    const principalId = randomUUID();
    const ownerPrincipalId = randomUUID();
    const sessionId = randomUUID();
    const companionId = randomUUID();
    const ownerCompanionId = randomUUID();
    const floorRoot = mkdtempSync(join(tmpdir(), 'psfn-fleet-auth-reenable-'));
    chmodSync(floorRoot, 0o700);
    try {
      const floors = new FleetAuthAuthorityFloorStore(floorRoot);
      const lifecycle = new FleetAuthLifecycleWitnessStore(floorRoot);
      const initialFloor = floors.open({ activationGeneration: 1, databaseHasDurableAuthority: false });
      lifecycle.publishEnabled(
        lifecycle.prepareEnable(),
        initialFloor.trustedHost.lineageId,
        null,
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.human_principals
          (principal_id, status, authority_generation)
         VALUES ($1, 'active', 1)`,
        [principalId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
          (provider, subject_id, principal_id, state, authority_generation)
         VALUES ('discord', '123456789012345678', $1, 'active', 1)`,
        [principalId],
      );
      await migration.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state
          (companion_id, lifecycle, authority_generation)
         VALUES ($1, 'active', 1)`,
        [companionId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings
          (binding_id, principal_id, companion_id, contact_id, state,
           verification_provenance, authority_generation)
         VALUES ($1, $2, $3, 'member-contact', 'active', '{"kind":"verified"}', 1)`,
        [randomUUID(), principalId, companionId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_role_grants
          (grant_id, principal_id, companion_id, role, lifecycle, authority_generation)
         VALUES ($1, $2, $3, 'member', 'active', 1)`,
        [randomUUID(), principalId, companionId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.human_principals
          (principal_id, status, authority_generation)
         VALUES ($1, 'active', 1)`,
        [ownerPrincipalId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
          (provider, subject_id, principal_id, state, authority_generation)
         VALUES ('discord', '223456789012345678', $1, 'active', 1)`,
        [ownerPrincipalId],
      );
      await migration.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state
          (companion_id, lifecycle, authority_generation)
         VALUES ($1, 'active', 1)`,
        [ownerCompanionId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings
          (binding_id, principal_id, companion_id, contact_id, state,
           verification_provenance, authority_generation)
         VALUES ($1, $2, $3, 'owner-contact', 'active', '{"kind":"verified"}', 1)`,
        [randomUUID(), ownerPrincipalId, ownerCompanionId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_role_grants
          (grant_id, principal_id, companion_id, role, lifecycle, authority_generation)
         VALUES ($1, $2, $3, 'owner', 'active', 1)`,
        [randomUUID(), ownerPrincipalId, ownerCompanionId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.browser_sessions
          (record_id, token_digest, csrf_digest, principal_id, audience, assurance,
           authn_version, authz_version, provider, provider_subject_id,
           global_auth_epoch, idle_expires_at, absolute_expires_at)
         VALUES ($1, $2, $3, $4, 'garden', 'oauth', 1, 1,
                 'discord', '123456789012345678', 1,
                 clock_timestamp() + interval '5 minutes', clock_timestamp() + interval '1 hour')`,
        [sessionId, '1'.repeat(64), '2'.repeat(64), principalId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.oauth_transactions
          (transaction_id, state_digest, initiating_browser_digest, pkce_verifier_digest,
           callback_uri, return_path, global_auth_epoch, expires_at)
         VALUES ($1, $2, $3, $4, 'https://fleet.example.test/oauth/callback', '/garden', 1,
                 clock_timestamp() + interval '5 minutes')`,
        [randomUUID(), '3'.repeat(64), '4'.repeat(64), '5'.repeat(64)],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.provider_token_custody
          (custody_id, principal_id, provider_subject_id, encrypted_token,
           key_version, global_auth_epoch, expires_at)
         VALUES ($1, $2, '123456789012345678', decode('aa', 'hex'), 1, 1,
                 clock_timestamp() + interval '5 minutes')`,
        [randomUUID(), principalId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.discord_evidence_snapshots
          (evidence_id, principal_id, provider_subject_id, companion_id, guild_id,
           permission_inputs, discord_permission_result, member_specific_deny_veto,
           psfn_evidence_result, input_digest, config_digest, provenance, global_auth_epoch,
           fetched_at, expires_at)
         VALUES ($1, $2, '123456789012345678', $3, '223456789012345678',
                 '{"oauthGuildMembership":{},"observation":{},"target":{}}', TRUE,
                 FALSE, TRUE, $4, $5,
                 '{"source":"discord_oauth_and_bot_observation","provider":"discord","providerSubjectId":"123456789012345678","observationStatus":"observed","observedAt":"2026-07-16T12:00:00.000Z","oauthObservedAt":"2026-07-16T12:00:00.000Z","observationId":"fixture","botUserId":"423456789012345678"}',
                 1, clock_timestamp(),
                 clock_timestamp() + interval '5 minutes')`,
        [randomUUID(), principalId, companionId, '5'.repeat(64), '6'.repeat(64)],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.escalation_grants
          (grant_id, principal_id, browser_session_id, companion_id, action, route_id,
           scope_digest, reason_digest, assurance_requirement, exact_origin,
           authz_version, binding_version, grant_version, policy_version,
           global_auth_epoch, created_at, expires_at)
         VALUES ($1, $2, $3, $4, 'memory.reveal', 'POST /api/admin/memory/:id/reveal',
                 $5, $6, 'escalated', 'https://fleet.example.test', 1, 1, 1, 1, 1,
                 clock_timestamp(), clock_timestamp() + interval '5 minutes')`,
        [randomUUID(), principalId, sessionId, companionId, '9'.repeat(64), '7'.repeat(64)],
      );
      await migration.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.trusted_host_ceremonies
          (ceremony_id, nonce_digest, kind, expected_provider_subject_id, exact_scope,
           global_auth_epoch, expires_at)
         VALUES ($1, $2, 'account_reapproval', '123456789012345678', '{}', 1,
                 clock_timestamp() + interval '5 minutes')`,
        [randomUUID(), 'a'.repeat(64)],
      );

      expect(lifecycle.prepareEnable(initialFloor.trustedHost.lineageId).lifecycleTransitionId)
        .toBeUndefined();
      const ordinaryRestart = floors.open({
        activationGeneration: 1,
        databaseHasDurableAuthority: true,
      });
      await reconcileThroughCoordinator(db.backupUrl, ordinaryRestart);
      const beforeDisable = await runtime.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM ${FLEET_AUTH_SCHEMA_NAME}.browser_sessions`,
      );
      expect(beforeDisable.rows[0]?.count).toBe('1');

      lifecycle.recordDisabledIfPresent();
      const lifecyclePreparation = lifecycle.prepareEnable(initialFloor.trustedHost.lineageId);
      const { lifecycleTransitionId } = lifecyclePreparation;
      expect(lifecycleTransitionId).toMatch(/^[0-9a-f]{64}$/);
      if (!lifecycleTransitionId) throw new Error('disable transition was not recorded');
      const reenabled = floors.open({
        activationGeneration: 1,
        databaseHasDurableAuthority: true,
        lifecycleTransitionId,
      });
      await reconcileThroughCoordinator(db.backupUrl, reenabled);
      lifecycle.publishEnabled(
        lifecyclePreparation,
        reenabled.trustedHost.lineageId,
        reenabled.trustedHost.lastLifecycleTransitionId,
      );

      const state = await runtime.query<{
        authority_generation: string;
        global_auth_epoch: string;
        activation_generation: string;
      }>(`SELECT authority_generation, global_auth_epoch, activation_generation
          FROM ${FLEET_AUTH_SCHEMA_NAME}.authority_state`);
      expect(state.rows[0]).toMatchObject({
        authority_generation: '2',
        global_auth_epoch: '2',
        activation_generation: '1',
      });
      const regularAuthority = await runtime.query<{
        principal_status: string;
        principal_restore_state: string;
        provider_state: string;
        provider_restore_state: string;
        companion_lifecycle: string;
        companion_restore_state: string;
        binding_state: string;
        binding_restore_state: string;
        grant_lifecycle: string;
        grant_restore_state: string;
      }>(`
        SELECT principal.status AS principal_status,
               principal.restore_state AS principal_restore_state,
               subject.state AS provider_state,
               subject.restore_state AS provider_restore_state,
               companion.lifecycle AS companion_lifecycle,
               companion.restore_state AS companion_restore_state,
               binding.state AS binding_state,
               binding.restore_state AS binding_restore_state,
               role_grant.lifecycle AS grant_lifecycle,
               role_grant.restore_state AS grant_restore_state
        FROM ${FLEET_AUTH_SCHEMA_NAME}.human_principals AS principal
        JOIN ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects AS subject
          ON subject.principal_id = principal.principal_id
        JOIN ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings AS binding
          ON binding.principal_id = principal.principal_id
        JOIN ${FLEET_AUTH_SCHEMA_NAME}.principal_role_grants AS role_grant
          ON role_grant.principal_id = principal.principal_id
         AND role_grant.companion_id = binding.companion_id
        JOIN ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state AS companion
          ON companion.companion_id = role_grant.companion_id
        WHERE principal.principal_id = $1
      `, [principalId]);
      expect(regularAuthority.rows[0]).toEqual({
        principal_status: 'quarantined',
        principal_restore_state: 'quarantined',
        provider_state: 'quarantined',
        provider_restore_state: 'quarantined',
        companion_lifecycle: 'quarantined',
        companion_restore_state: 'quarantined',
        binding_state: 'quarantined',
        binding_restore_state: 'quarantined',
        grant_lifecycle: 'quarantined',
        grant_restore_state: 'quarantined',
      });
      const ownerAuthority = await runtime.query<{
        principal_status: string;
        principal_restore_state: string;
        principal_generation: string;
        provider_state: string;
        provider_restore_state: string;
        provider_generation: string;
        companion_lifecycle: string;
        companion_restore_state: string;
        companion_generation: string;
        binding_state: string;
        binding_restore_state: string;
        binding_generation: string;
        grant_lifecycle: string;
        grant_restore_state: string;
        grant_generation: string;
      }>(`
        SELECT principal.status AS principal_status,
               principal.restore_state AS principal_restore_state,
               principal.authority_generation::text AS principal_generation,
               subject.state AS provider_state,
               subject.restore_state AS provider_restore_state,
               subject.authority_generation::text AS provider_generation,
               companion.lifecycle AS companion_lifecycle,
               companion.restore_state AS companion_restore_state,
               companion.authority_generation::text AS companion_generation,
               binding.state AS binding_state,
               binding.restore_state AS binding_restore_state,
               binding.authority_generation::text AS binding_generation,
               role_grant.lifecycle AS grant_lifecycle,
               role_grant.restore_state AS grant_restore_state,
               role_grant.authority_generation::text AS grant_generation
        FROM ${FLEET_AUTH_SCHEMA_NAME}.human_principals AS principal
        JOIN ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects AS subject
          ON subject.principal_id = principal.principal_id
        JOIN ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings AS binding
          ON binding.principal_id = principal.principal_id
        JOIN ${FLEET_AUTH_SCHEMA_NAME}.principal_role_grants AS role_grant
          ON role_grant.principal_id = principal.principal_id
         AND role_grant.companion_id = binding.companion_id
        JOIN ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state AS companion
          ON companion.companion_id = role_grant.companion_id
        WHERE principal.principal_id = $1
      `, [ownerPrincipalId]);
      expect(ownerAuthority.rows[0]).toEqual({
        principal_status: 'active',
        principal_restore_state: 'live',
        principal_generation: '2',
        provider_state: 'active',
        provider_restore_state: 'live',
        provider_generation: '2',
        companion_lifecycle: 'active',
        companion_restore_state: 'live',
        companion_generation: '2',
        binding_state: 'active',
        binding_restore_state: 'live',
        binding_generation: '2',
        grant_lifecycle: 'active',
        grant_restore_state: 'live',
        grant_generation: '2',
      });
      const ephemeralCounts = await runtime.query<{ table_name: string; count: string }>(
        `SELECT table_name, count
         FROM (VALUES
           ('browser_sessions', (SELECT COUNT(*) FROM ${FLEET_AUTH_SCHEMA_NAME}.browser_sessions)),
           ('oauth_transactions', (SELECT COUNT(*) FROM ${FLEET_AUTH_SCHEMA_NAME}.oauth_transactions)),
           ('provider_token_custody', (SELECT COUNT(*) FROM ${FLEET_AUTH_SCHEMA_NAME}.provider_token_custody)),
           ('discord_evidence_lifecycle_fences', (SELECT COUNT(*) FROM ${FLEET_AUTH_SCHEMA_NAME}.discord_evidence_lifecycle_fences)),
           ('discord_evidence_snapshots', (SELECT COUNT(*) FROM ${FLEET_AUTH_SCHEMA_NAME}.discord_evidence_snapshots)),
           ('escalation_grants', (SELECT COUNT(*) FROM ${FLEET_AUTH_SCHEMA_NAME}.escalation_grants)),
           ('trusted_host_ceremonies', (SELECT COUNT(*) FROM ${FLEET_AUTH_SCHEMA_NAME}.trusted_host_ceremonies))
         ) AS counts(table_name, count)`,
      );
      expect(ephemeralCounts.rows).toEqual(ephemeralCounts.rows.map(row => ({
        table_name: row.table_name,
        count: '0',
      })));
    } finally {
      await runtime.end();
      await migration.end();
      rmSync(floorRoot, { recursive: true, force: true });
    }
  }, TIMEOUT_MS);

  it('captures companion/shared and fleet_auth artifacts from one exported snapshot', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const migration = createPostgresPool(db.migrationUrl, { max: 1 });
    const runtime = createPostgresPool(db.runtimeUrl, { max: 1 });
    const root = mkdtempSync(join(tmpdir(), 'psfn-fleet-auth-backup-'));
    const systemDataDir = join(root, 'system-data');
    const backupDir = join(root, 'backup');
    const floorRoot = join(root, 'authority');
    const principalId = randomUUID();
    try {
      mkdirSync(systemDataDir, { recursive: true });
      mkdirSync(floorRoot, { mode: 0o700 });
      chmodSync(floorRoot, 0o700);
      writeFleetAuthTestConfig(systemDataDir);
      const floors = new FleetAuthAuthorityFloorStore(floorRoot);
      const floor = floors.open({ activationGeneration: 1, databaseHasDurableAuthority: false });
      await reconcileThroughCoordinator(db.backupUrl, floor);
      await migration.query(`
        CREATE SCHEMA companion_alpha;
        CREATE TABLE companion_alpha.snapshot_probe (value TEXT NOT NULL);
        INSERT INTO companion_alpha.snapshot_probe VALUES ('companion-before');
        CREATE SCHEMA shared;
        CREATE TABLE shared.snapshot_probe (value TEXT NOT NULL);
        INSERT INTO shared.snapshot_probe VALUES ('shared-before');
        GRANT USAGE ON SCHEMA companion_alpha, shared TO ${quoteIdentifier(ROLES.backupRestore)};
        GRANT SELECT ON ALL TABLES IN SCHEMA companion_alpha, shared TO ${quoteIdentifier(ROLES.backupRestore)};
      `);
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.human_principals
          (principal_id, status, authority_generation)
         VALUES ($1, 'active', 1)`,
        [principalId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
          (provider, subject_id, principal_id, state, metadata, authority_generation)
         VALUES ('discord', '123456789012345678', $1, 'active', '{"version":"before"}', 1)`,
        [principalId],
      );

      const result = await runFleetAuthConsistentBackup({
        databaseUrl: db.backupUrl,
        roles: FAMILY_ROLES,
        schemas: [
          { kind: 'companion', schema: 'companion_alpha', ownerRole: COMPANION_ROLE, runtimeRoles: [COMPANION_ROLE] },
          { kind: 'shared', schema: 'shared', ownerRole: FAMILY_ROLES.sharedMigration, runtimeRoles: [COMPANION_ROLE] },
        ],
        systemDataDir,
        backupDir,
        capturedAt: '2026-07-15T15:00:00.000Z',
        afterSnapshotExported: async () => {
          await migration.query(`UPDATE companion_alpha.snapshot_probe SET value = 'companion-after'`);
          await migration.query(`UPDATE shared.snapshot_probe SET value = 'shared-after'`);
          await runtime.query(
            `UPDATE ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
             SET metadata = '{"version":"after"}' WHERE principal_id = $1`,
            [principalId],
          );
        },
      });
      const manifest = await verifyFleetAuthBackupManifest(result.manifestPath);
      expect(manifest.authorityLineageId).toBe(floor.trustedHost.lineageId);
      expect(manifest.artifacts.map(artifact => artifact.kind).sort()).toEqual([
        'companion',
        'fleet_auth',
        'fleet_auth_config',
        'shared',
      ]);
      const snapshot = JSON.parse(readFileSync(result.fleetAuthSnapshotPath, 'utf8')) as {
        postgresSnapshot: string;
        durable: { providerSubjects: Array<{ metadata: { version: string } }> };
      };
      expect(snapshot.postgresSnapshot).toBe(manifest.postgresSnapshot);
      expect(snapshot.durable.providerSubjects[0]?.metadata.version).toBe('before');
      const pgRestoreBinary = requirePostgresClients().pgRestoreBinary;
      const companionSql = execFileSync(pgRestoreBinary, [
        '--data-only', '--file=-', result.schemaDumpPaths.companion_alpha,
      ], { encoding: 'utf8' });
      const sharedSql = execFileSync(pgRestoreBinary, [
        '--data-only', '--file=-', result.schemaDumpPaths.shared,
      ], { encoding: 'utf8' });
      expect(companionSql).toContain('companion-before');
      expect(companionSql).not.toContain('companion-after');
      expect(sharedSql).toContain('shared-before');
      expect(sharedSql).not.toContain('shared-after');
      const allFiles = JSON.stringify(manifest);
      expect(allFiles).not.toContain('authority-floor');
      expect(JSON.stringify(snapshot)).not.toContain('providerTokenCustody');
      expect(JSON.stringify(snapshot)).not.toContain('provisioningSecret');
    } finally {
      await migration.end();
      await runtime.end();
      rmSync(root, { recursive: true, force: true });
    }
  }, TIMEOUT_MS);

  it('restores durable rows quarantined and fences every reactivation bypass', async () => {
    const source = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: source.migrationUrl, roles: ROLES });
    const sourceMigration = createPostgresPool(source.migrationUrl, { max: 1 });
    const sourceRuntime = createPostgresPool(source.runtimeUrl, { max: 1 });
    const sourceCoordinator = createPostgresPool(source.backupUrl, { max: 1 });
    const root = mkdtempSync(join(tmpdir(), 'psfn-fleet-auth-restore-'));
    const systemDataDir = join(root, 'system-data');
    const backupDir = join(root, 'backup');
    const floorRoot = join(root, 'authority');
    mkdirSync(systemDataDir, { recursive: true });
    mkdirSync(floorRoot, { mode: 0o700 });
    chmodSync(floorRoot, 0o700);
    const principalId = randomUUID();
    const bindingId = randomUUID();
    const grantId = randomUUID();
    const contactIntentId = randomUUID();
    const contactAuditId = randomUUID();
    const hubReplayJti = randomUUID();
    const hubReplayDigest = (value: string): string => createHash('sha256').update(value).digest('hex');
    try {
      writeFleetAuthTestConfig(systemDataDir);
      const floors = new FleetAuthAuthorityFloorStore(floorRoot);
      const sourceFloor = floors.open({
        activationGeneration: 1,
        databaseHasDurableAuthority: false,
      });
      await reconcileThroughCoordinator(source.backupUrl, sourceFloor);
      await sourceMigration.query(`
        CREATE SCHEMA companion_alpha;
        CREATE TABLE companion_alpha.snapshot_probe (value TEXT NOT NULL);
        INSERT INTO companion_alpha.snapshot_probe VALUES ('source');
        CREATE SCHEMA shared;
        CREATE TABLE shared.snapshot_probe (value TEXT NOT NULL);
        INSERT INTO shared.snapshot_probe VALUES ('source');
        GRANT USAGE ON SCHEMA companion_alpha, shared TO ${quoteIdentifier(ROLES.backupRestore)};
        GRANT SELECT ON ALL TABLES IN SCHEMA companion_alpha, shared TO ${quoteIdentifier(ROLES.backupRestore)};
      `);
      await sourceRuntime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.human_principals
          (principal_id, status, authority_generation)
         VALUES ($1, 'active', 1)`,
        [principalId],
      );
      await sourceRuntime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
          (provider, subject_id, principal_id, state, authority_generation)
         VALUES ('discord', '123456789012345678', $1, 'active', 1)`,
        [principalId],
      );
      await sourceMigration.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state
          (companion_id, lifecycle, authority_generation)
         VALUES ('11111111-1111-4111-8111-111111111111', 'active', 1)`,
      );
      await sourceRuntime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings
          (binding_id, principal_id, companion_id, contact_id, state,
           verification_provenance, authority_generation)
         VALUES ($1, $2, '11111111-1111-4111-8111-111111111111', 'contact-owner',
                 'active', '{"kind":"verified"}', 1)`,
        [bindingId, principalId],
      );
      await sourceRuntime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_role_grants
          (grant_id, principal_id, companion_id, role, lifecycle, authority_generation)
         VALUES ($1, $2, '11111111-1111-4111-8111-111111111111', 'owner', 'active', 1)`,
        [grantId, principalId],
      );
      await sourceCoordinator.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.contact_authority_intents
          (companion_id, intent_id, schema_version, intent_digest, action,
           contact_id, provider_subject_id, state, authority_generation,
           restore_state)
        VALUES ('11111111-1111-4111-8111-111111111111', $1, 1, $2,
                'contact.verify', 'contact-owner', '123456789012345678',
                'active', 1, 'live')
      `, [contactIntentId, 'c'.repeat(64)]);
      await sourceCoordinator.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.contact_authority_resources
          (companion_id, intent_id, kind, resource_id, terminal_fence)
        VALUES ('11111111-1111-4111-8111-111111111111', $1,
                'contact', 'contact-owner', FALSE)
      `, [contactIntentId]);
      await sourceCoordinator.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
          (event_id, actor_context, action, resource, decision, reason_code,
           companion_id, authority_generation, global_auth_epoch)
        VALUES ($1, '{"kind":"system_companion"}'::jsonb, 'contact.verify',
                'contact_digest:backup', 'allow', 'contact_authority_reserved',
                '11111111-1111-4111-8111-111111111111', 1, 1)
      `, [contactAuditId]);
      await sourceCoordinator.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.contact_authority_receipts
          (companion_id, intent_id, phase, request_digest, result,
           authority_generation, global_auth_epoch, audit_event_id, restore_state)
        VALUES ('11111111-1111-4111-8111-111111111111', $1::uuid, 'prepare', $2::text,
                jsonb_build_object(
                  'schemaVersion', 1, 'intentId', $1::uuid::text, 'phase', 'prepare',
                  'action', 'contact.verify', 'status', 'reserved',
                  'authorityGeneration', 1, 'globalAuthEpoch', 1,
                  'auditEventId', $3::uuid::text
                ), 1, 1, $3::uuid, 'live')
      `, [contactIntentId, 'd'.repeat(64), contactAuditId]);
      const hubReplayStore = new PostgresHubDeviceAssertionReplayStore(sourceRuntime);
      const hubReplayInput = {
        issuer: 'psfn-satellite-hub',
        jti: hubReplayJti,
        assertionDigest: 'c'.repeat(64),
        deviceId: 'office-device',
        enrollmentVersion: 7,
        expiresAt: new Date(Date.now() + 30_000),
        auditContext: {
          issuerDigest: hubReplayDigest('psfn-satellite-hub'),
          keyIdDigest: hubReplayDigest('hub-2026-07'),
          audienceDigest: hubReplayDigest('https://fleet.example.test'),
          companionIdDigest: hubReplayDigest('11111111-1111-4111-8111-111111111111'),
          deviceIdDigest: hubReplayDigest('office-device'),
          sessionIdDigest: hubReplayDigest('realtime:office-device:session'),
          enrollmentVersionDigest: hubReplayDigest('7'),
          jtiDigest: hubReplayDigest(hubReplayJti),
        },
      };
      await hubReplayStore.consume(hubReplayInput);
      await hubReplayStore.consume({ ...hubReplayInput, assertionDigest: 'd'.repeat(64) });
      const backup = await runFleetAuthConsistentBackup({
        databaseUrl: source.backupUrl,
        roles: FAMILY_ROLES,
        schemas: [
          { kind: 'companion', schema: 'companion_alpha', ownerRole: COMPANION_ROLE, runtimeRoles: [COMPANION_ROLE] },
          { kind: 'shared', schema: 'shared', ownerRole: FAMILY_ROLES.sharedMigration, runtimeRoles: [COMPANION_ROLE] },
        ],
        systemDataDir,
        backupDir,
      });

      const browserStore = new PostgresFleetAuthBrokerStore({
        pool: sourceRuntime,
        providerAuthorityPool: sourceCoordinator,
        sessionPepper: 'browser-revocation-session-pepper-32-bytes',
        tokenEncryptionKey: 'browser-revocation-token-key-32-bytes',
        providerRevocationAuthority: createGatewayProviderRevocationAuthorityPort(floors),
      });
      const transactionId = randomUUID();
      await browserStore.createOAuthTransaction({
        transactionId,
        stateDigest: 'a'.repeat(64),
        initiatingBrowserDigest: 'b'.repeat(64),
        pkceVerifier: 'restore-proof-pkce-verifier',
        callbackUri: 'https://fleet.example.test/auth/discord/callback',
        returnPath: '/fleet',
        kind: 'login',
        createdAt: new Date('2026-07-15T11:20:00.000Z'),
        expiresAt: new Date('2026-07-15T11:25:00.000Z'),
      });
      await browserStore.consumeOAuthTransaction({
        stateDigest: 'a'.repeat(64),
        initiatingBrowserDigest: 'b'.repeat(64),
        now: new Date('2026-07-15T11:21:00.000Z'),
      });
      const browserSession = await browserStore.createLoginSession({
        transactionId,
        providerSubjectId: '123456789012345678',
        providerMetadata: {},
        token: 'browser-provider-revocation-token',
        csrfToken: 'browser-provider-revocation-csrf',
        audience: 'fleet',
        now: new Date('2026-07-15T11:21:00.000Z'),
        idleTtlMs: 1_800_000,
        absoluteTtlMs: 28_800_000,
      });
      await browserStore.revokeProvider({
        token: browserSession.token,
        csrfToken: browserSession.csrfToken,
        now: new Date('2026-07-15T11:30:00.000Z'),
        reasonDigest: 'e'.repeat(64),
      });
      expect(floors.isAccountAuthorityTombstoned(
        'provider_subject',
        'discord:123456789012345678',
      )).toBe(true);
      const companionRemoval = floors.revokeAccountAuthority({
        kind: 'companion',
        resourceId: '11111111-1111-4111-8111-111111111111',
        reason: 'post-snapshot companion removal',
        at: '2026-07-15T11:40:00.000Z',
      });
      const readdDecisionId = randomUUID();
      const currentCompanionLineage = floors.beginCompanionAuthorityReadd({
        companionId: '11111111-1111-4111-8111-111111111111',
        decisionId: readdDecisionId,
        ceremonyId: randomUUID(),
        decisionFingerprint: 'f'.repeat(64),
        actorPrincipalId: principalId,
        target: {
          principalId,
          authnVersion: 1,
          authzVersion: 1,
          bindingVersion: 1,
          grantVersion: 1,
          policyVersion: 1,
        },
        priorCompanionVersion: 1,
        priorAuthorityGeneration: companionRemoval.trustedHost.authorityGeneration,
        priorGlobalAuthEpoch: 2,
        reasonDigest: 'd'.repeat(64),
        at: '2026-07-15T11:45:00.000Z',
      });

      const target = await freshDatabase();
      await migrateFleetAuthSchema({ databaseUrl: target.migrationUrl, roles: ROLES });
      await restoreFleetAuthSnapshot({
        manifestPath: backup.manifestPath,
        databaseUrl: target.backupUrl,
        schemaOwnerDatabaseUrl: target.migrationUrl,
        roles: ROLES,
        authorityFloors: floors,
        activationGeneration: 2,
        restoredAt: '2026-07-15T12:00:00.000Z',
      });
      const targetRuntime = createPostgresPool(target.runtimeUrl, { max: 1 });
      // The runtime role can no longer mint trusted-host ceremonies; the schema
      // owner (migration role) authors the fixture ceremony below.
      const targetMigration = createPostgresPool(target.migrationUrl, { max: 1 });
      try {
        const principal = await targetRuntime.query<{ status: string; restore_state: string }>(
          `SELECT status, restore_state FROM ${FLEET_AUTH_SCHEMA_NAME}.human_principals WHERE principal_id = $1`,
          [principalId],
        );
        expect(principal.rows[0]).toEqual({ status: 'quarantined', restore_state: 'quarantined' });
        const restoredContactIntent = await targetMigration.query<{
          state: string;
          restore_state: string;
          receipt_restore_state: string;
        }>(`
          SELECT intent.state, intent.restore_state,
                 receipt.restore_state AS receipt_restore_state
          FROM ${FLEET_AUTH_SCHEMA_NAME}.contact_authority_intents AS intent
          JOIN ${FLEET_AUTH_SCHEMA_NAME}.contact_authority_receipts AS receipt
            USING (companion_id, intent_id)
          WHERE intent.intent_id = $1
        `, [contactIntentId]);
        expect(restoredContactIntent.rows[0]).toEqual({
          state: 'quarantined',
          restore_state: 'quarantined',
          receipt_restore_state: 'quarantined',
        });
        const restoredHubReplayAudit = await targetRuntime.query<{
          audit_count: string;
          replay_count: string;
          decision_context: Record<string, unknown> | null;
        }>(`
          SELECT
            (SELECT COUNT(*)::text
             FROM ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
             WHERE action = 'hub_device_assertion.verify'
               AND reason_code = 'mutated_replay'
               AND decision_context->>'jtiDigest' = $1) AS audit_count,
            (SELECT COUNT(*)::text
             FROM ${FLEET_AUTH_SCHEMA_NAME}.hub_device_assertion_replays) AS replay_count,
            (SELECT decision_context
             FROM ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
             WHERE action = 'hub_device_assertion.verify'
               AND reason_code = 'mutated_replay'
               AND decision_context->>'jtiDigest' = $1) AS decision_context
        `, [hubReplayDigest(hubReplayJti)]);
        expect(restoredHubReplayAudit.rows).toEqual([{
          audit_count: '1',
          replay_count: '0',
          decision_context: expect.objectContaining({
            acceptedAssertionDigest: 'c'.repeat(64),
            mutatedAssertionDigest: 'd'.repeat(64),
            jtiDigest: hubReplayDigest(hubReplayJti),
          }),
        }]);
        const restoredCompanion = await targetRuntime.query<{
          lifecycle: string;
          restore_state: string;
          authority_lineage_id: string | null;
          lineage_generation: string | null;
          readd_decision_id: string | null;
        }>(`
          SELECT lifecycle, restore_state, authority_lineage_id,
                 lineage_generation, readd_decision_id
          FROM ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state
          WHERE companion_id = '11111111-1111-4111-8111-111111111111'
        `);
        expect(restoredCompanion.rows[0]).toEqual({
          lifecycle: 'quarantined',
          restore_state: 'quarantined',
          authority_lineage_id: null,
          lineage_generation: null,
          readd_decision_id: null,
        });
        expect(currentCompanionLineage).toMatchObject({
          lineageGeneration: 4,
          entry: { companionReadd: { decisionId: readdDecisionId } },
        });
        const provider = await targetRuntime.query<{ state: string; restore_state: string }>(
          `SELECT state, restore_state FROM ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
           WHERE provider = 'discord' AND subject_id = '123456789012345678'`,
        );
        expect(provider.rows[0]).toEqual({ state: 'revoked', restore_state: 'quarantined' });
        const providerTombstone = await targetRuntime.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count
           FROM ${FLEET_AUTH_SCHEMA_NAME}.provider_subject_tombstones
           WHERE provider = 'discord' AND subject_id = '123456789012345678'`,
        );
        expect(providerTombstone.rows[0]?.count).toBe('1');
        await expect(targetRuntime.query(
          `UPDATE ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
           SET state = 'active'
           WHERE provider = 'discord' AND subject_id = '123456789012345678'`,
        )).rejects.toThrow(/permanently tombstoned|provider subject authority is fenced/i);
        // The raw restore-quarantine bypass is now impossible: ordinary runtime
        // SQL cannot reactivate a quarantined restore candidate. Every attempt
        // is fenced by restore_quarantine_activation_guard.
        await expect(targetRuntime.query(
          `UPDATE ${FLEET_AUTH_SCHEMA_NAME}.human_principals SET status = 'active' WHERE principal_id = $1`,
          [principalId],
        )).rejects.toThrow(/operator_reinstate_principal|contact authority is fenced/);
        await expect(targetRuntime.query(
          `UPDATE ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings
           SET state = 'active' WHERE binding_id = $1`,
          [bindingId],
        )).rejects.toThrow(/operator_reinstate_principal|contact authority is fenced/);
        await expect(targetRuntime.query(
          `UPDATE ${FLEET_AUTH_SCHEMA_NAME}.principal_role_grants SET lifecycle = 'active' WHERE grant_id = $1`,
          [grantId],
        )).rejects.toThrow(/operator_reinstate_principal|contact authority is fenced/);

        // The audited operator reinstatement also refuses this account: its
        // provider subject was tombstoned after the backup (and the restored
        // companion is still quarantined). The denial leaves every row untouched.
        await expect(operatorAccountAction(targetRuntime, {
          action: 'principal.reinstate',
          companionId: '11111111-1111-4111-8111-111111111111',
          principalId,
          bindingId,
          roleGrantId: grantId,
        })).rejects.toThrow(/tombstoned|reinstatable|must be live/i);
        const afterDenial = await targetRuntime.query<{ status: string; restore_state: string }>(
          `SELECT status, restore_state FROM ${FLEET_AUTH_SCHEMA_NAME}.human_principals WHERE principal_id = $1`,
          [principalId],
        );
        expect(afterDenial.rows[0]).toEqual({ status: 'quarantined', restore_state: 'quarantined' });

        // Reinstatement never touches the non-restored trusted-host floor.
        expect(floors.isAccountAuthorityTombstoned(
          'provider_subject',
          'discord:123456789012345678',
        )).toBe(true);
      } finally {
        await targetRuntime.end();
        await targetMigration.end();
      }
    } finally {
      await sourceMigration.end();
      await sourceRuntime.end();
      await sourceCoordinator.end();
      rmSync(root, { recursive: true, force: true });
    }
  }, TIMEOUT_MS);

  it('rejects a restored operator companion reinstatement approval after backup and restore quarantine', async () => {
    const source = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: source.migrationUrl, roles: ROLES });
    const sourceMigration = createPostgresPool(source.migrationUrl, { max: 1 });
    const sourceBackup = createPostgresPool(source.backupUrl, { max: 1 });
    const sourceRuntime = createPostgresPool(source.runtimeUrl, { max: 1 });
    const root = mkdtempSync(join(tmpdir(), 'psfn-fleet-auth-companion-replay-'));
    const systemDataDir = join(root, 'system-data');
    const backupDir = join(root, 'backup');
    const floorRoot = join(root, 'authority');
    const companionId = randomUUID();
    const readdDecisionId = randomUUID();
    try {
      mkdirSync(systemDataDir, { recursive: true });
      mkdirSync(floorRoot, { mode: 0o700 });
      chmodSync(floorRoot, 0o700);
      writeFleetAuthTestConfig(systemDataDir);
      const floors = new FleetAuthAuthorityFloorStore(floorRoot);
      floors.open({ activationGeneration: 1, databaseHasDurableAuthority: false });
      floors.revokeAccountAuthority({
        kind: 'companion',
        resourceId: companionId,
        reason: 'companion removed before fresh authority',
        at: '2026-07-16T12:00:00.000Z',
      });
      const lineage = floors.beginCompanionAuthorityReadd({
        companionId,
        decisionId: readdDecisionId,
        ceremonyId: randomUUID(),
        decisionFingerprint: 'a'.repeat(64),
        actorPrincipalId: randomUUID(),
        target: {
          principalId: randomUUID(),
          authnVersion: 1,
          authzVersion: 1,
          bindingVersion: 1,
          grantVersion: 1,
          policyVersion: 1,
        },
        priorCompanionVersion: 2,
        priorAuthorityGeneration: 2,
        priorGlobalAuthEpoch: 2,
        reasonDigest: 'b'.repeat(64),
        at: '2026-07-16T12:01:00.000Z',
      });
      await reconcileFleetAuthAuthorityState(sourceBackup, floors.read(), randomUUID());
      const authority = await sourceBackup.query<{
        authority_generation: string;
        global_auth_epoch: string;
        restore_checkpoint: string;
        authority_lineage_id: string;
      }>(`
        SELECT authority_generation, global_auth_epoch, restore_checkpoint,
               authority_lineage_id
        FROM ${FLEET_AUTH_SCHEMA_NAME}.authority_state WHERE singleton = TRUE
      `);
      await sourceMigration.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state
          (companion_id, lifecycle, version, authority_generation, restore_state,
           authority_lineage_id, lineage_generation, readd_decision_id)
        VALUES ($1, 'quarantined', 3, $2, 'live', $3, $4, $5)
      `, [
        companionId,
        authority.rows[0]?.authority_generation,
        lineage.lineageId,
        lineage.lineageGeneration,
        readdDecisionId,
      ]);
      // The audited ADMIN_TOKEN operator reinstates the re-added lineage.
      const sourceReinstatement = await operatorAccountAction(sourceRuntime, {
        action: 'companion.reinstate',
        companionId,
        companionVersion: 3,
      });

      await sourceMigration.query(`
        CREATE SCHEMA companion_alpha;
        CREATE TABLE companion_alpha.snapshot_probe (value TEXT NOT NULL);
        INSERT INTO companion_alpha.snapshot_probe VALUES ('source');
        CREATE SCHEMA shared;
        CREATE TABLE shared.snapshot_probe (value TEXT NOT NULL);
        INSERT INTO shared.snapshot_probe VALUES ('source');
        GRANT USAGE ON SCHEMA companion_alpha, shared TO ${quoteIdentifier(ROLES.backupRestore)};
        GRANT SELECT ON ALL TABLES IN SCHEMA companion_alpha, shared TO ${quoteIdentifier(ROLES.backupRestore)};
      `);
      const backup = await runFleetAuthConsistentBackup({
        databaseUrl: source.backupUrl,
        roles: FAMILY_ROLES,
        schemas: [
          {
            kind: 'companion',
            schema: 'companion_alpha',
            ownerRole: COMPANION_ROLE,
            runtimeRoles: [COMPANION_ROLE],
          },
          {
            kind: 'shared',
            schema: 'shared',
            ownerRole: FAMILY_ROLES.sharedMigration,
            runtimeRoles: [COMPANION_ROLE],
          },
        ],
        systemDataDir,
        backupDir,
        capturedAt: '2026-07-16T12:03:00.000Z',
      });

      const target = await freshDatabase();
      await migrateFleetAuthSchema({ databaseUrl: target.migrationUrl, roles: ROLES });
      const targetRuntime = createPostgresPool(target.runtimeUrl, { max: 1 });
      const targetBackup = createPostgresPool(target.backupUrl, { max: 1 });
      const targetMigration = createPostgresPool(target.migrationUrl, { max: 1 });
      try {
        await restoreFleetAuthSnapshot({
          manifestPath: backup.manifestPath,
          databaseUrl: target.backupUrl,
          schemaOwnerDatabaseUrl: target.migrationUrl,
          roles: ROLES,
          authorityFloors: floors,
          activationGeneration: 1,
          restoredAt: '2026-07-16T12:04:00.000Z',
        });
        const restored = await targetRuntime.query<{
          lifecycle: string;
          restore_state: string;
          authority_lineage_id: string;
          lineage_generation: string;
          ceremony_count: string;
        }>(`
          SELECT companion.lifecycle, companion.restore_state,
                 companion.authority_lineage_id, companion.lineage_generation,
                 (SELECT count(*)::text
                  FROM ${FLEET_AUTH_SCHEMA_NAME}.trusted_host_ceremonies) AS ceremony_count
          FROM ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state AS companion
          WHERE companion.companion_id = $1
        `, [companionId]);
        expect(restored.rows[0]).toEqual({
          lifecycle: 'quarantined',
          restore_state: 'quarantined',
          authority_lineage_id: lineage.lineageId,
          lineage_generation: String(lineage.lineageGeneration),
          ceremony_count: '0',
        });
        const restoredAuthority = await targetBackup.query<{
          authority_lineage_id: string;
          authority_generation: string;
          restore_checkpoint: string;
        }>(`
          SELECT authority_lineage_id, authority_generation, restore_checkpoint
          FROM ${FLEET_AUTH_SCHEMA_NAME}.authority_state
          WHERE singleton = TRUE
        `);
        const restoredAuthorityRow = restoredAuthority.rows.at(0);
        if (!restoredAuthorityRow) throw new Error('Restored authority state is unavailable');
        const forgedAuditEventId = randomUUID();
        const currentEpoch = await targetBackup.query<{ global_auth_epoch: string }>(`
          SELECT global_auth_epoch
          FROM ${FLEET_AUTH_SCHEMA_NAME}.authority_state
          WHERE singleton = TRUE
        `);
        await targetBackup.query(`
          INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
            (event_id, actor_context, action, resource, decision, reason_code,
             authority_generation, global_auth_epoch)
          VALUES ($1, '{"kind":"system","id":"forged-backup"}'::jsonb,
                  'authority.reconcile', 'fleet_auth', 'deny',
                  'restored_authority_quarantined', $2, $3)
        `, [
          forgedAuditEventId,
          restoredAuthorityRow.authority_generation,
          currentEpoch.rows[0]?.global_auth_epoch,
        ]);
        await expect(targetBackup.query(`
          SELECT ${FLEET_AUTH_IMPORT_RESTORED_COMPANION_FUNCTION_NAME}(
            $1, $2, $3, $4, $5, 1, NULL, NULL, NULL,
            clock_timestamp(), clock_timestamp(), $6, $7, $8
          )
        `, [
          randomUUID(),
          randomUUID(),
          'a'.repeat(64),
          'b'.repeat(64),
          randomUUID(),
          restoredAuthorityRow.authority_lineage_id,
          restoredAuthorityRow.authority_generation,
          restoredAuthorityRow.restore_checkpoint,
        ])).rejects.toThrow(/restore receipt|admission/i);
        await expect(targetBackup.query(`
          SELECT * FROM ${FLEET_AUTH_SCHEMA_NAME}.companion_restore_import_receipts
        `)).rejects.toThrow(/permission denied/i);
        await expect(targetBackup.query(`
          INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.companion_restore_import_receipts
            (receipt_id, restore_operation_id, manifest_digest, snapshot_digest,
             companion_id, version, created_at, imported_at,
             global_authority_lineage_id, authority_generation, restore_checkpoint)
          VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8, $9, $10)
        `, [
          randomUUID(), randomUUID(), 'c'.repeat(64), 'd'.repeat(64), randomUUID(),
          '2026-07-16T12:03:00.000Z', '2026-07-16T12:04:00.000Z',
          restoredAuthorityRow.authority_lineage_id,
          restoredAuthorityRow.authority_generation,
          restoredAuthorityRow.restore_checkpoint,
        ])).rejects.toThrow(/permission denied/i);

        const restoreOperationId = randomUUID();
        const manifestDigest = 'c'.repeat(64);
        const snapshotDigest = 'd'.repeat(64);
        const createdAt = '2026-07-16T12:03:00.000Z';
        const importedAt = '2026-07-16T12:04:00.000Z';
        const importValues = (receiptId: string, companionId: string) => [
          receiptId, restoreOperationId, manifestDigest, snapshotDigest,
          companionId, 1, null, null, null, createdAt, importedAt,
          restoredAuthorityRow.authority_lineage_id,
          restoredAuthorityRow.authority_generation,
          restoredAuthorityRow.restore_checkpoint,
        ];
        const invokeImport = (
          client: import('pg').Pool | import('pg').PoolClient,
          values: readonly unknown[],
        ) => client.query(`
          SELECT ${FLEET_AUTH_IMPORT_RESTORED_COMPANION_FUNCTION_NAME}(
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14
          ) AS imported
        `, [...values]);
        const issueReceipt = async (
          client: import('pg').PoolClient,
          receiptId: string,
          companionId: string,
        ): Promise<void> => {
          const transaction = await client.query<{ restore_transaction_id: string }>(
            'SELECT txid_current()::text AS restore_transaction_id',
          );
          await targetMigration.query(`
            INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.companion_restore_import_receipts
              (receipt_id, restore_operation_id, restore_transaction_id,
               manifest_digest, snapshot_digest, companion_id, version,
               created_at, imported_at, global_authority_lineage_id,
               authority_generation, restore_checkpoint)
            VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9, $10, $11)
          `, [
            receiptId,
            restoreOperationId,
            transaction.rows[0]?.restore_transaction_id,
            manifestDigest,
            snapshotDigest,
            companionId,
            createdAt,
            importedAt,
            restoredAuthorityRow.authority_lineage_id,
            restoredAuthorityRow.authority_generation,
            restoredAuthorityRow.restore_checkpoint,
          ]);
        };
        const rejectReceiptMutation = async (
          mutate: (values: readonly unknown[]) => readonly unknown[],
        ): Promise<void> => {
          const client = await targetBackup.connect();
          const receiptId = randomUUID();
          const companionId = randomUUID();
          try {
            await client.query('BEGIN');
            await issueReceipt(client, receiptId, companionId);
            await expect(invokeImport(
              client,
              mutate(importValues(receiptId, companionId)),
            )).rejects.toThrow(/receipt.*mismatched/i);
          } finally {
            await client.query('ROLLBACK');
            client.release();
            await targetMigration.query(`
              DELETE FROM ${FLEET_AUTH_SCHEMA_NAME}.companion_restore_import_receipts
              WHERE receipt_id = $1
            `, [receiptId]);
          }
        };
        await rejectReceiptMutation(values => [
          ...values.slice(0, 4), randomUUID(), ...values.slice(5),
        ]);
        await rejectReceiptMutation(values => [
          ...values.slice(0, 3), 'e'.repeat(64), ...values.slice(4),
        ]);

        const wrongTransactionReceiptId = randomUUID();
        const wrongTransactionCompanionId = randomUUID();
        const issuingClient = await targetBackup.connect();
        try {
          await issuingClient.query('BEGIN');
          await issueReceipt(
            issuingClient,
            wrongTransactionReceiptId,
            wrongTransactionCompanionId,
          );
          await issuingClient.query('COMMIT');
        } finally {
          issuingClient.release();
        }
        await expect(invokeImport(
          targetBackup,
          importValues(wrongTransactionReceiptId, wrongTransactionCompanionId),
        )).rejects.toThrow(/receipt.*mismatched/i);
        await targetMigration.query(`
          DELETE FROM ${FLEET_AUTH_SCHEMA_NAME}.companion_restore_import_receipts
          WHERE receipt_id = $1
        `, [wrongTransactionReceiptId]);

        const receiptId = randomUUID();
        const admittedCompanionId = randomUUID();
        const admittedClient = await targetBackup.connect();
        try {
          await admittedClient.query('BEGIN');
          await issueReceipt(admittedClient, receiptId, admittedCompanionId);
          await expect(invokeImport(
            admittedClient,
            importValues(receiptId, admittedCompanionId),
          )).resolves.toMatchObject({ rows: [{ imported: true }] });
          await admittedClient.query('COMMIT');
        } finally {
          admittedClient.release();
        }
        await expect(invokeImport(
          targetBackup,
          importValues(receiptId, admittedCompanionId),
        )).rejects.toThrow(/receipt.*unavailable/i);

        const orphanReceiptId = randomUUID();
        const orphanCompanionId = randomUUID();
        const orphanLineageId = createHash('sha256').update(randomUUID()).digest('hex');
        const orphanClient = await targetBackup.connect();
        try {
          await orphanClient.query('BEGIN');
          await issueReceipt(orphanClient, orphanReceiptId, orphanCompanionId);
          await orphanClient.query(`
            INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.authority_floor_tombstone_projection
              (kind, resource_hash, authority_generation, companion_lineage_id,
               companion_readd_decision_id)
            VALUES ('companion_lineage_floor',
                    encode(sha256(convert_to($1::text, 'UTF8')), 'hex'),
                    $2, $3, $4)
          `, [
            orphanCompanionId,
            Number(restoredAuthorityRow.authority_generation) + 1,
            orphanLineageId,
            randomUUID(),
          ]);
          await expect(invokeImport(
            orphanClient,
            importValues(orphanReceiptId, orphanCompanionId),
          )).rejects.toThrow(/without lineage.*floor/i);
        } finally {
          await orphanClient.query('ROLLBACK');
          orphanClient.release();
          await targetMigration.query(`
            DELETE FROM ${FLEET_AUTH_SCHEMA_NAME}.companion_restore_import_receipts
            WHERE receipt_id = $1
          `, [orphanReceiptId]);
        }
        await expect(targetBackup.query(`
          UPDATE ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state
          SET restore_state = 'live'
          WHERE companion_id = $1
        `, [companionId])).rejects.toThrow(/operator_reinstate_companion/i);
        await expect(targetBackup.query(`
          UPDATE ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state
          SET lifecycle = 'removed', restore_state = 'live'
          WHERE companion_id = $1
        `, [companionId])).rejects.toThrow(/operator_reinstate_companion/i);
        await expect(targetBackup.query(`
          DELETE FROM ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state
          WHERE companion_id = $1
        `, [companionId])).rejects.toThrow(/permission denied|schema owner/i);
        await expect(targetBackup.query(`
          UPDATE ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state
          SET companion_id = $2
          WHERE companion_id = $1
        `, [companionId, randomUUID()])).rejects.toThrow(/identity is immutable/i);
        await expect(targetBackup.query(`
          INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state
            (companion_id, lifecycle, authority_generation, restore_state)
          VALUES ($1, 'active', 1, 'live')
        `, [randomUUID()])).rejects.toThrow(/permission denied|bounded.*procedure/i);
        await expect(targetBackup.query(`
          INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state
            (companion_id, lifecycle, authority_generation, restore_state)
          VALUES ($1, 'active', 1, 'live')
          ON CONFLICT (companion_id) DO UPDATE
          SET lifecycle = EXCLUDED.lifecycle,
              restore_state = EXCLUDED.restore_state
        `, [companionId])).rejects.toThrow(/permission denied|bounded.*procedure/i);
        expect(() => execFileSync(
          requirePostgresClients().psqlBinary,
          [
            target.backupUrl,
            '--set=ON_ERROR_STOP=1',
            '--command',
            `COPY ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state
              (companion_id, lifecycle, version, authority_generation, restore_state)
             FROM STDIN`,
          ],
          {
            input: `${randomUUID()}\tactive\t1\t1\tlive\n`,
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        )).toThrow();
        // The restored copy of the source approval and its audit event are
        // inert: the restore advanced the authority snapshot, so they can never
        // reinstate the restored quarantined companion.
        await expect(executeOperatorAccountAction(targetRuntime, {
          request: { action: 'companion.reinstate', companionId, companionVersion: 4 },
          approvalEventId: sourceReinstatement.approvalEventId,
          auditEventId: sourceReinstatement.result.auditEventId,
        })).rejects.toThrow(/approval is missing, stale/i);
      } finally {
        await Promise.all([targetRuntime.end(), targetBackup.end(), targetMigration.end()]);
      }
    } finally {
      await Promise.all([sourceMigration.end(), sourceBackup.end(), sourceRuntime.end()]);
      rmSync(root, { recursive: true, force: true });
    }
  }, TIMEOUT_MS);

  it('rejects an old backup after floor loss and fresh provisioning before floor or database mutation', async () => {
    const source = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: source.migrationUrl, roles: ROLES });
    const sourceMigration = createPostgresPool(source.migrationUrl, { max: 1 });
    const sourceRuntime = createPostgresPool(source.runtimeUrl, { max: 1 });
    const root = mkdtempSync(join(tmpdir(), 'psfn-fleet-auth-lineage-'));
    const systemDataDir = join(root, 'system-data');
    const backupDir = join(root, 'backup');
    const oldFloorRoot = join(root, 'authority-a');
    const newFloorRoot = join(root, 'authority-b');
    const principalId = randomUUID();
    try {
      mkdirSync(systemDataDir, { recursive: true });
      mkdirSync(oldFloorRoot, { mode: 0o700 });
      mkdirSync(newFloorRoot, { mode: 0o700 });
      chmodSync(oldFloorRoot, 0o700);
      chmodSync(newFloorRoot, 0o700);
      writeFleetAuthTestConfig(systemDataDir);
      const oldFloors = new FleetAuthAuthorityFloorStore(oldFloorRoot);
      const oldFloor = oldFloors.open({
        activationGeneration: 1,
        databaseHasDurableAuthority: false,
      });
      await reconcileThroughCoordinator(source.backupUrl, oldFloor);
      await sourceMigration.query(`
        CREATE SCHEMA companion_alpha;
        CREATE TABLE companion_alpha.snapshot_probe (value TEXT NOT NULL);
        INSERT INTO companion_alpha.snapshot_probe VALUES ('source');
        CREATE SCHEMA shared;
        CREATE TABLE shared.snapshot_probe (value TEXT NOT NULL);
        INSERT INTO shared.snapshot_probe VALUES ('source');
        GRANT USAGE ON SCHEMA companion_alpha, shared TO ${quoteIdentifier(ROLES.backupRestore)};
        GRANT SELECT ON ALL TABLES IN SCHEMA companion_alpha, shared TO ${quoteIdentifier(ROLES.backupRestore)};
      `);
      await sourceRuntime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.human_principals
          (principal_id, status, authority_generation)
         VALUES ($1, 'active', 1)`,
        [principalId],
      );
      const backup = await runFleetAuthConsistentBackup({
        databaseUrl: source.backupUrl,
        roles: FAMILY_ROLES,
        schemas: [
          { kind: 'companion', schema: 'companion_alpha', ownerRole: COMPANION_ROLE, runtimeRoles: [COMPANION_ROLE] },
          { kind: 'shared', schema: 'shared', ownerRole: FAMILY_ROLES.sharedMigration, runtimeRoles: [COMPANION_ROLE] },
        ],
        systemDataDir,
        backupDir,
      });
      oldFloors.revokeAccountAuthority({
        kind: 'contact_binding',
        resourceId: 'revoked-after-backup',
        reason: 'prove rollback fence survived after snapshot',
        at: '2026-07-15T16:00:00.000Z',
      });
      rmSync(oldFloorRoot, { recursive: true, force: true });

      const target = await freshDatabase();
      await migrateFleetAuthSchema({ databaseUrl: target.migrationUrl, roles: ROLES });
      const targetRuntime = createPostgresPool(target.runtimeUrl, { max: 1 });
      try {
        const newFloors = new FleetAuthAuthorityFloorStore(newFloorRoot);
        const newFloor = newFloors.open({
          activationGeneration: 1,
          databaseHasDurableAuthority: false,
        });
        expect(newFloor.trustedHost.lineageId).not.toBe(oldFloor.trustedHost.lineageId);
        await reconcileThroughCoordinator(target.backupUrl, newFloor);
        const floorBefore = newFloors.read();
        const stateBefore = await targetRuntime.query(
          `SELECT * FROM ${FLEET_AUTH_SCHEMA_NAME}.authority_state`,
        );

        await expect(restoreFleetAuthSnapshot({
          manifestPath: backup.manifestPath,
          databaseUrl: target.backupUrl,
          schemaOwnerDatabaseUrl: target.migrationUrl,
          roles: ROLES,
          authorityFloors: newFloors,
          activationGeneration: 1,
          restoredAt: '2026-07-15T17:00:00.000Z',
        })).rejects.toThrow(/backup authority lineage does not match/i);

        expect(newFloors.read()).toEqual(floorBefore);
        const stateAfter = await targetRuntime.query(
          `SELECT * FROM ${FLEET_AUTH_SCHEMA_NAME}.authority_state`,
        );
        expect(stateAfter.rows).toEqual(stateBefore.rows);
        const principals = await targetRuntime.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM ${FLEET_AUTH_SCHEMA_NAME}.human_principals`,
        );
        expect(principals.rows[0]?.count).toBe('0');
      } finally {
        await targetRuntime.end();
      }
    } finally {
      await sourceMigration.end();
      await sourceRuntime.end();
      rmSync(root, { recursive: true, force: true });
    }
  }, TIMEOUT_MS);

  it('reinstates a quarantined account only through the audited operator procedures and fences every bypass', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const runtime = createPostgresPool(db.runtimeUrl, { max: 1 });
    const backup = createPostgresPool(db.backupUrl, { max: 1 });
    const migration = createPostgresPool(db.migrationUrl, { max: 1 });
    const floorRoot = mkdtempSync(join(tmpdir(), 'fleet-auth-operator-reinstate-'));
    chmodSync(floorRoot, 0o700);
    const principalId = randomUUID();
    const bindingId = randomUUID();
    const grantId = randomUUID();
    const companionId = randomUUID();
    const subjectId = '123456789012345678';
    try {
      const floors = new FleetAuthAuthorityFloorStore(floorRoot);
      const floor = floors.open({ activationGeneration: 1, databaseHasDurableAuthority: false });
      await reconcileThroughCoordinator(db.backupUrl, floor);
      await migration.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state
          (companion_id, lifecycle, authority_generation, restore_state)
         VALUES ($1, 'quarantined', 1, 'quarantined')`,
        [companionId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.human_principals
          (principal_id, status, authority_generation, restore_state)
         VALUES ($1, 'quarantined', 1, 'quarantined')`,
        [principalId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
          (provider, subject_id, principal_id, state, authority_generation, restore_state)
         VALUES ('discord', $1, $2, 'quarantined', 1, 'quarantined')`,
        [subjectId, principalId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings
          (binding_id, principal_id, companion_id, contact_id, state,
           verification_provenance, authority_generation, restore_state)
         VALUES ($1, $2, $3, 'contact-owner', 'quarantined', '{"kind":"verified"}', 1, 'quarantined')`,
        [bindingId, principalId, companionId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_role_grants
          (grant_id, principal_id, companion_id, role, lifecycle, authority_generation, restore_state)
         VALUES ($1, $2, $3, 'owner', 'quarantined', 1, 'quarantined')`,
        [grantId, principalId, companionId],
      );
      const session = await seedLiveSession(runtime, principalId, subjectId);

      // Ordinary runtime SQL still cannot reactivate any quarantined row.
      await expect(runtime.query(
        `UPDATE ${FLEET_AUTH_SCHEMA_NAME}.human_principals SET status = 'active', restore_state = 'live'
         WHERE principal_id = $1`,
        [principalId],
      )).rejects.toThrow(/operator_reinstate_principal/);
      const principalRequest = {
        action: 'principal.reinstate' as const,
        companionId,
        principalId,
        bindingId,
        roleGrantId: grantId,
      };
      // The account cannot come back before its companion is live.
      await expect(operatorAccountAction(runtime, principalRequest))
        .rejects.toThrow(/companion authority must be live/i);
      // The backup/restore coordinator has no EXECUTE on the procedures.
      await expect(operatorAccountAction(backup, {
        action: 'companion.reinstate', companionId, companionVersion: 1,
      })).rejects.toThrow(/permission denied/i);
      // An approval for another action or companion cannot be spent here.
      const foreignAudit = randomUUID();
      const foreign = await recordAdminTokenLifecycleApproval(runtime, {
        decisionId: foreignAudit,
        ceremonyId: randomUUID(),
        companionId,
        lifecycleAction: 'principal.suspend',
      });
      await expect(executeOperatorAccountAction(runtime, {
        request: { action: 'companion.reinstate', companionId, companionVersion: 1 },
        approvalEventId: foreign.authorizationEventId,
        auditEventId: foreignAudit,
      })).rejects.toThrow(/approval is missing, stale/i);

      const companion = await operatorAccountAction(runtime, {
        action: 'companion.reinstate', companionId, companionVersion: 1,
      });
      expect(companion.result).toMatchObject({ action: 'companion.reinstate', companionId });
      // A stale approval (recorded before the epoch advanced) is refused.
      const staleAudit = randomUUID();
      const stale = await recordAdminTokenLifecycleApproval(runtime, {
        decisionId: staleAudit,
        ceremonyId: randomUUID(),
        companionId,
        lifecycleAction: 'principal.reinstate',
      });
      await migration.query(
        `UPDATE ${FLEET_AUTH_SCHEMA_NAME}.authority_state SET global_auth_epoch = global_auth_epoch + 1
         WHERE singleton = TRUE`,
      );
      await expect(executeOperatorAccountAction(runtime, {
        request: principalRequest,
        approvalEventId: stale.authorizationEventId,
        auditEventId: staleAudit,
      })).rejects.toThrow(/approval is missing, stale/i);

      const reinstated = await operatorAccountAction(runtime, principalRequest);
      expect(reinstated.result).toMatchObject({ action: 'principal.reinstate', companionId });
      const live = await runtime.query<{
        status: string; restore_state: string; authn_version: string;
        subject_state: string; binding_state: string; grant_lifecycle: string; revoked: boolean;
      }>(`
        SELECT principal.status, principal.restore_state, principal.authn_version,
               subject.state AS subject_state, binding.state AS binding_state,
               grant_row.lifecycle AS grant_lifecycle,
               (SELECT revoked_at IS NOT NULL FROM ${FLEET_AUTH_SCHEMA_NAME}.browser_sessions
                WHERE record_id = $2) AS revoked
        FROM ${FLEET_AUTH_SCHEMA_NAME}.human_principals AS principal
        JOIN ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects AS subject USING (principal_id)
        JOIN ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings AS binding USING (principal_id)
        JOIN ${FLEET_AUTH_SCHEMA_NAME}.principal_role_grants AS grant_row USING (principal_id)
        WHERE principal.principal_id = $1
      `, [principalId, session]);
      expect(live.rows[0]).toEqual({
        status: 'active',
        restore_state: 'live',
        authn_version: '2',
        subject_state: 'active',
        binding_state: 'active',
        grant_lifecycle: 'active',
        revoked: true,
      });
      const audit = await runtime.query<{ actor_context: Record<string, string>; action: string }>(`
        SELECT actor_context, action FROM ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
        WHERE event_id = $1
      `, [reinstated.result.auditEventId]);
      expect(audit.rows[0]).toMatchObject({
        action: 'principal.reinstate',
        actor_context: { kind: 'admin_token_operator', authorizationEventId: reinstated.approvalEventId },
      });
      // The same approval and audit identity cannot be spent twice.
      await expect(executeOperatorAccountAction(runtime, {
        request: principalRequest,
        approvalEventId: reinstated.approvalEventId,
        auditEventId: reinstated.result.auditEventId,
      })).rejects.toThrow(/approval is missing, stale|not a quarantined/i);

      // Disable and re-enable the live account, key only.
      await operatorAccountAction(runtime, { action: 'principal.suspend', companionId, principalId });
      await expect(operatorAccountAction(runtime, { action: 'principal.suspend', companionId, principalId }))
        .rejects.toThrow(/not in the expected state/i);
      await operatorAccountAction(runtime, { action: 'principal.reactivate', companionId, principalId });
      const status = await runtime.query<{ status: string }>(
        `SELECT status FROM ${FLEET_AUTH_SCHEMA_NAME}.human_principals WHERE principal_id = $1`,
        [principalId],
      );
      expect(status.rows[0]?.status).toBe('active');
    } finally {
      await Promise.all([runtime.end(), backup.end(), migration.end()]);
      rmSync(floorRoot, { recursive: true, force: true });
    }
  }, TIMEOUT_MS);

  it('refuses operator reinstatement of tombstoned account authority', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const runtime = createPostgresPool(db.runtimeUrl, { max: 1 });
    const migration = createPostgresPool(db.migrationUrl, { max: 1 });
    const floorRoot = mkdtempSync(join(tmpdir(), 'fleet-auth-operator-tombstone-'));
    chmodSync(floorRoot, 0o700);
    const principalId = randomUUID();
    const bindingId = randomUUID();
    const grantId = randomUUID();
    const companionId = randomUUID();
    try {
      const floors = new FleetAuthAuthorityFloorStore(floorRoot);
      floors.open({ activationGeneration: 1, databaseHasDurableAuthority: false });
      floors.revokeAccountAuthority({
        kind: 'principal',
        resourceId: principalId,
        reason: 'principal permanently revoked',
        at: '2026-07-15T12:00:00.000Z',
      });
      await reconcileThroughCoordinator(db.backupUrl, floors.read());
      await migration.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.companion_authority_state
          (companion_id, lifecycle, authority_generation, restore_state)
         VALUES ($1, 'active', 1, 'live')`,
        [companionId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.human_principals
          (principal_id, status, authority_generation, restore_state)
         VALUES ($1, 'quarantined', 1, 'quarantined')`,
        [principalId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.provider_subjects
          (provider, subject_id, principal_id, state, authority_generation, restore_state)
         VALUES ('discord', '223456789012345678', $1, 'quarantined', 1, 'quarantined')`,
        [principalId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings
          (binding_id, principal_id, companion_id, contact_id, state,
           verification_provenance, authority_generation, restore_state)
         VALUES ($1, $2, $3, 'contact-revoked', 'quarantined', '{"kind":"verified"}', 1, 'quarantined')`,
        [bindingId, principalId, companionId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_role_grants
          (grant_id, principal_id, companion_id, role, lifecycle, authority_generation, restore_state)
         VALUES ($1, $2, $3, 'member', 'quarantined', 1, 'quarantined')`,
        [grantId, principalId, companionId],
      );
      await expect(operatorAccountAction(runtime, {
        action: 'principal.reinstate',
        companionId,
        principalId,
        bindingId,
        roleGrantId: grantId,
      })).rejects.toThrow(/tombstoned/i);
      const unchanged = await runtime.query<{ restore_state: string }>(
        `SELECT restore_state FROM ${FLEET_AUTH_SCHEMA_NAME}.human_principals WHERE principal_id = $1`,
        [principalId],
      );
      expect(unchanged.rows[0]?.restore_state).toBe('quarantined');
    } finally {
      await Promise.all([runtime.end(), migration.end()]);
      rmSync(floorRoot, { recursive: true, force: true });
    }
  }, TIMEOUT_MS);

  it('rejects runtime DELETE+INSERT and fresh-PK INSERT quarantine reactivation of contact bindings and role grants', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    const runtime = createPostgresPool(db.runtimeUrl, { max: 1 });
    const principalId = randomUUID();
    const bindingId = randomUUID();
    const grantId = randomUUID();
    const companionId = randomUUID();
    try {
      // A quarantined restore candidate: principal + one binding + one role.
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.human_principals
          (principal_id, status, authority_generation, restore_state)
         VALUES ($1, 'quarantined', 1, 'quarantined')`,
        [principalId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings
          (binding_id, principal_id, companion_id, contact_id, state,
           verification_provenance, authority_generation, restore_state)
         VALUES ($1, $2, $3, 'contact-owner', 'quarantined', '{"kind":"verified"}', 1, 'quarantined')`,
        [bindingId, principalId, companionId],
      );
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_role_grants
          (grant_id, principal_id, companion_id, role, lifecycle, authority_generation, restore_state)
         VALUES ($1, $2, $3, 'owner', 'quarantined', 1, 'quarantined')`,
        [grantId, principalId, companionId],
      );

      // Runtime cannot DELETE a quarantined row to clear its unique-index slot.
      await expect(runtime.query(
        `DELETE FROM ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings WHERE binding_id = $1`,
        [bindingId],
      )).rejects.toThrow(/quarantined fleet_auth authority row can only be removed/);
      await expect(runtime.query(
        `DELETE FROM ${FLEET_AUTH_SCHEMA_NAME}.principal_role_grants WHERE grant_id = $1`,
        [grantId],
      )).rejects.toThrow(/quarantined fleet_auth authority row can only be removed/);

      // Runtime cannot INSERT a fresh live/active authority row for a quarantined
      // principal (a distinct contact_id isolates the trigger as the sole
      // rejector, so no unique index masks the guard).
      await expect(runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings
          (binding_id, principal_id, companion_id, contact_id, state,
           verification_provenance, authority_generation, restore_state)
         VALUES ($1, $2, $3, 'reactivation-attempt', 'active', '{"kind":"verified"}', 1, 'live')`,
        [randomUUID(), principalId, companionId],
      )).rejects.toThrow(/live fleet_auth authority row for a quarantined principal/);
      await expect(runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_role_grants
          (grant_id, principal_id, companion_id, role, lifecycle, authority_generation, restore_state)
         VALUES ($1, $2, $3, 'owner', 'active', 1, 'live')`,
        [randomUUID(), principalId, companionId],
      )).rejects.toThrow(/live fleet_auth authority row for a quarantined principal/);

      // The rows remain quarantined; no reactivation happened.
      const binding = await runtime.query<{ state: string; restore_state: string }>(
        `SELECT state, restore_state FROM ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings WHERE binding_id = $1`,
        [bindingId],
      );
      expect(binding.rows[0]).toEqual({ state: 'quarantined', restore_state: 'quarantined' });
      const role = await runtime.query<{ lifecycle: string; restore_state: string }>(
        `SELECT lifecycle, restore_state FROM ${FLEET_AUTH_SCHEMA_NAME}.principal_role_grants WHERE grant_id = $1`,
        [grantId],
      );
      expect(role.rows[0]).toEqual({ lifecycle: 'quarantined', restore_state: 'quarantined' });
    } finally {
      await runtime.end();
    }
  }, TIMEOUT_MS);

  it('denies runtime INSERT on trusted_host_ceremonies and refuses an unapproved operator reinstatement', async () => {
    const db = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: db.migrationUrl, roles: ROLES });
    // The privilege matrix must still pass with runtime lacking ceremony INSERT.
    await expect(assertFleetAuthRuntimePrivileges(db.runtimeUrl, ROLES)).resolves.toBeUndefined();
    const runtime = createPostgresPool(db.runtimeUrl, { max: 1 });
    const floorRoot = mkdtempSync(join(tmpdir(), 'psfn-fleet-auth-noceremony-'));
    chmodSync(floorRoot, 0o700);
    const principalId = randomUUID();
    try {
      // Provision authority lineage so a reapproval attempt reaches the ceremony
      // gate rather than failing earlier on an unprovisioned lineage.
      const floors = new FleetAuthAuthorityFloorStore(floorRoot);
      const floor = floors.open({ activationGeneration: 1, databaseHasDurableAuthority: false });
      await reconcileThroughCoordinator(db.backupUrl, floor);

      // Runtime can no longer author a trusted-host ceremony.
      await expect(runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.trusted_host_ceremonies
          (ceremony_id, nonce_digest, kind, expected_provider_subject_id, exact_scope,
           global_auth_epoch, expires_at)
         VALUES ($1, $2, 'account_reapproval', '123456789012345678', '{}', 1,
                 clock_timestamp() + interval '5 minutes')`,
        [randomUUID(), '1'.repeat(64)],
      )).rejects.toThrow(/permission denied/);

      // Without an exact gateway approval row no operator procedure mutates.
      await runtime.query(
        `INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.human_principals
          (principal_id, status, authority_generation, restore_state)
         VALUES ($1, 'quarantined', 1, 'quarantined')`,
        [principalId],
      );
      await expect(executeOperatorAccountAction(runtime, {
        request: {
          action: 'principal.reinstate',
          companionId: randomUUID(),
          principalId,
          bindingId: randomUUID(),
          roleGrantId: randomUUID(),
        },
        approvalEventId: randomUUID(),
        auditEventId: randomUUID(),
      })).rejects.toThrow(/approval is missing, stale/);
    } finally {
      await runtime.end();
      rmSync(floorRoot, { recursive: true, force: true });
    }
  }, TIMEOUT_MS);
});

describe('the audit log in a backup', () => {
  type AuditEvent = Record<string, unknown> & { event_id: string };

  let root: string;
  let source: Awaited<ReturnType<typeof freshDatabase>>;
  let floors: FleetAuthAuthorityFloorStore;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'psfn-fleet-auth-audit-log-'));
    mkdirSync(join(root, 'system-data'));
    writeFleetAuthTestConfig(join(root, 'system-data'));
    mkdirSync(join(root, 'authority'), { mode: 0o700 });
    floors = new FleetAuthAuthorityFloorStore(join(root, 'authority'));
    source = await migratedDatabase();
    await reconcileThroughCoordinator(
      source.backupUrl,
      floors.open({ activationGeneration: 1, databaseHasDurableAuthority: false }),
    );
    await query(source.migrationUrl, `
      CREATE SCHEMA companion_alpha;
      CREATE TABLE companion_alpha.snapshot_probe (value TEXT NOT NULL);
      CREATE SCHEMA shared;
      CREATE TABLE shared.snapshot_probe (value TEXT NOT NULL);
      GRANT USAGE ON SCHEMA companion_alpha, shared TO ${quoteIdentifier(ROLES.backupRestore)};
      GRANT SELECT ON ALL TABLES IN SCHEMA companion_alpha, shared TO ${quoteIdentifier(ROLES.backupRestore)};
    `);
  }, TIMEOUT_MS);

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function query<Row extends object>(
    databaseUrl: string,
    statement: string,
    values: unknown[] = [],
  ): Promise<Row[]> {
    const pool = createPostgresPool(databaseUrl, { max: 1 });
    try {
      return (await pool.query<Row>(statement, values)).rows;
    } finally {
      await pool.end();
    }
  }

  async function migratedDatabase() {
    const database = await freshDatabase();
    await migrateFleetAuthSchema({ databaseUrl: database.migrationUrl, roles: ROLES });
    return database;
  }

  async function addEvents(count: number): Promise<void> {
    await query(source.runtimeUrl, `
      INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
        (event_id, actor_context, action, resource, decision, reason_code, companion_id,
         authority_generation, global_auth_epoch, occurred_at, decision_id, decision_context)
      SELECT gen_random_uuid(), '{"kind":"human"}', 'garden.read', 'garden:' || n, 'allow',
             CASE WHEN n % 2 = 0 THEN 'role_grant' END, CASE WHEN n % 3 = 0 THEN gen_random_uuid() END,
             1, 1, clock_timestamp() - n * interval '1 second', gen_random_uuid(),
             jsonb_build_object('nested', jsonb_build_array(n, NULL), 'text', E'\u00e4 "\\" },\n      {')
      FROM generate_series(1, $1::int) AS n
    `, [count]);
  }

  async function auditLog(databaseUrl: string): Promise<AuditEvent[]> {
    const rows = await query<{ event: AuditEvent }>(databaseUrl, `
      SELECT to_jsonb(event) AS event
      FROM ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events AS event
      ORDER BY occurred_at, event_id
    `);
    return rows.map(row => row.event);
  }

  /** The operation, and every statement it sends to this database. */
  async function recorded<T>(
    databaseUrl: string,
    operation: () => Promise<T>,
  ): Promise<{ result: T; statements: string[] }> {
    const owner = new PostgresPoolOwner('test');
    try {
      return await runWithPostgresPoolOwner(owner, async () => {
        const statements = recordStatements(createPostgresPool(databaseUrl));
        return { result: await operation(), statements };
      });
    } finally {
      await owner.close();
    }
  }

  const backUp = () => recorded(source.backupUrl, () => runFleetAuthConsistentBackup({
    databaseUrl: source.backupUrl,
    roles: FAMILY_ROLES,
    schemas: [
      { kind: 'companion', schema: 'companion_alpha', ownerRole: COMPANION_ROLE, runtimeRoles: [COMPANION_ROLE] },
      { kind: 'shared', schema: 'shared', ownerRole: FAMILY_ROLES.sharedMigration, runtimeRoles: [COMPANION_ROLE] },
    ],
    systemDataDir: join(root, 'system-data'),
    backupDir: join(root, `backup-${randomUUID()}`),
  }));

  const restore = (
    manifestPath: string,
    target: Awaited<ReturnType<typeof freshDatabase>>,
  ) => recorded(target.backupUrl, () => restoreFleetAuthSnapshot({
    manifestPath,
    databaseUrl: target.backupUrl,
    schemaOwnerDatabaseUrl: target.migrationUrl,
    roles: ROLES,
    authorityFloors: floors,
    activationGeneration: 1,
  }));

  it('is read from a cursor, page by page, and written as one document', async () => {
    await addEvents(2_500);

    const { result: backup, statements } = await backUp();

    expect(statements.filter(statement => statement.includes('authorization_audit_events')))
      .toEqual([expect.stringMatching(/^DECLARE \w+ NO SCROLL CURSOR FOR\s/u)]);
    expect(statements.filter(statement => /FETCH/iu.test(statement) && !/^FETCH \d+ FROM /u.test(statement)))
      .toEqual([]);
    const text = readFileSync(backup.fleetAuthSnapshotPath, 'utf8');
    const document = JSON.parse(text) as { durable: { authorizationAuditEvents: AuditEvent[] } };
    expect(text === `${JSON.stringify(document, null, 2)}\n`).toBe(true);
    expect(document.durable.authorizationAuditEvents).toEqual(await auditLog(source.backupUrl));
    expect((await verifyFleetAuthBackupManifest(backup.manifestPath)).artifacts).toContainEqual({
      kind: 'fleet_auth',
      path: 'fleet-auth.snapshot.json',
      postgresSchema: FLEET_AUTH_SCHEMA_NAME,
      sha256: createHash('sha256').update(text).digest('hex'),
      sizeBytes: Buffer.byteLength(text),
    });
  }, TIMEOUT_MS);

  it('costs a restore as many statements for 903 events as for 3', async () => {
    const statementsToRestore = async (): Promise<number> => {
      const { result: backup } = await backUp();
      const target = await migratedDatabase();
      const { statements } = await restore(backup.manifestPath, target);
      const events = await auditLog(source.backupUrl);
      const restored = new Map((await auditLog(target.backupUrl)).map(event => [event.event_id, event]));
      expect(events.map(event => restored.get(event.event_id))).toEqual(events);
      return statements.length;
    };
    await addEvents(3);
    const forFew = await statementsToRestore();
    await addEvents(900);

    expect(await statementsToRestore()).toBe(forFew);
  }, TIMEOUT_MS);

  /** Restores three events into a database that holds one of them, or something like it. */
  async function restoreOver(held: (event: AuditEvent) => AuditEvent) {
    await addEvents(3);
    const { result: backup } = await backUp();
    const events = await auditLog(source.backupUrl);
    const target = await migratedDatabase();
    await query(target.runtimeUrl, `
      INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
      SELECT * FROM jsonb_populate_record(NULL::${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events, $1)
    `, [held(events.find(event => event.decision_id !== null)!)]);
    return { events, target, restoring: restore(backup.manifestPath, target) };
  }

  it('is accepted by a restore that finds an event already there', async () => {
    const { events, restoring } = await restoreOver(event => event);

    expect((await restoring).result.importedRows).toBe(events.length - 1);
  }, TIMEOUT_MS);

  it.each<[string, (event: AuditEvent) => AuditEvent]>([
    ['the event with another action', event => ({ ...event, action: 'garden.write' })],
    ['another event with its decision', event => ({ ...event, event_id: randomUUID() })],
  ])('is refused by a restore that finds %s', async (_name, held) => {
    const { target, restoring } = await restoreOver(held);

    await expect(restoring)
      .rejects.toThrow('Fleet auth restore found a conflicting durable authorization audit event');
    expect(await auditLog(target.backupUrl)).toHaveLength(1);
  }, TIMEOUT_MS);
});
