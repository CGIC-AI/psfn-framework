/**
 * Fleet Garden SSO approval resolution against the Postgres authority
 * (psfn-framework-1nd5t, follow-up to wi8z6).
 *
 * The wi8z6 integration test drives the full Garden -> gateway route with an
 * in-memory replay port and a stub reauthorization port. This proves the two
 * Postgres halves it leaves open, with a real fleet_auth schema:
 *
 *   - PostgresChildAssertionAuthority.reauthorize for a gateway-executed effect,
 *     where the child target IS the parent target, for an SSO (browser-session)
 *     principal, and the audit row it writes;
 *   - the Postgres replay fence for the scoped gateway-effect jti, independent
 *     of the gateway's own consumption of the parent;
 *   - a session revoked between issue and resolve denies the effect.
 */
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createGatewayRequestCapabilitySigner,
  createRequestCapabilityVerifier,
  type RequestCapabilityAuthContext,
  type RequestCapabilityAuthorityVersions,
} from '../../../boundary/fleet-auth/request-capability.js';
import { compileGatewayGardenRequestTarget } from '../../../boundary/fleet-auth/request-capability-target.js';
import { compileRequestCapabilityReplayConsumption } from '../../../boundary/fleet-auth/request-capability-replay.js';
import {
  GatewayChildAssertionDeniedError,
  GatewayFleetAuthChildAssertionBroker,
} from '../../../boundary/gateway/fleet-auth-child-assertions.js';
import { createCompanionId } from '../../../shared/routing/companion-id.js';
import {
  DEFAULT_POSTGRES_TEST_IMAGE,
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../../test-support/postgres-test-harness.js';
import { createPostgresPool } from '../../postgres.js';
import { PostgresChildAssertionAuthority } from './child-assertion-authority.js';
import type { ProviderRevocationAuthorityPort } from './provider-revocation-authority.js';
import { PostgresRequestCapabilityReplayStore } from './request-capability-replay.js';
import { FLEET_AUTH_SCHEMA_NAME, migrateFleetAuthSchema, type FleetAuthDatabaseRoles } from './schema.js';

const TIMEOUT_MS = 120_000;
const ROLES: FleetAuthDatabaseRoles = {
  runtime: 'fleet_auth_runtime',
  migration: 'fleet_auth_migration',
  backupRestore: 'fleet_auth_backup',
};
const PASSWORDS: Record<string, string> = {
  fleet_auth_runtime: 'runtime-password',
  fleet_auth_migration: 'migration-password',
  fleet_auth_backup: 'backup-password',
};
const COMPANION = createCompanionId('11111111-1111-4111-8111-111111111111');
const OPERATOR = {
  kind: 'operator_process' as const,
  operatorId: `operator:${COMPANION}` as const,
  companionId: COMPANION,
};
const VERSIONS: RequestCapabilityAuthorityVersions = Object.freeze({
  authorityGeneration: 1,
  globalAuthEpoch: 1,
  sessionAuthnVersion: 1,
  sessionAuthzVersion: 1,
  bindingVersion: 1,
  grantVersion: 1,
  policyVersion: 1,
});
const ISSUER = 'fleet-sso-postgres-authority';
const KID = 'active';
const keyPair = generateKeyPairSync('ed25519');
const verifier = createRequestCapabilityVerifier({
  issuer: ISSUER,
  maxTtlSeconds: 30,
  keys: [{
    issuer: ISSUER,
    kid: KID,
    publicKeyPem: keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    notBefore: '2020-01-01T00:00:00.000Z',
    notAfter: '2040-01-01T00:00:00.000Z',
    status: 'active',
  }],
});
const signer = createGatewayRequestCapabilitySigner({
  issuer: ISSUER,
  kid: KID,
  privateKeyPem: keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  ttlSeconds: 30,
});
const providerAuthority: ProviderRevocationAuthorityPort = {
  sessionAuthorityGenerationIsCurrent: generation => generation === VERSIONS.authorityGeneration,
  fence: async () => {
    throw new Error('not used');
  },
};

let harness: PostgresTestHarness | null = null;

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function roleUrl(databaseUrl: string, role: string): string {
  const url = new URL(databaseUrl);
  url.username = role;
  url.password = PASSWORDS[role]!;
  return url.toString();
}

beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: DEFAULT_POSTGRES_TEST_IMAGE });
  const admin = createPostgresPool(harness.adminDatabaseUrl, { max: 1 });
  try {
    for (const role of Object.values(ROLES)) {
      await admin.query(
        `CREATE ROLE ${quoteIdentifier(role)} LOGIN NOINHERIT CONNECTION LIMIT 16 PASSWORD '${PASSWORDS[role]!}'`,
      );
    }
  } finally {
    await admin.end();
  }
}, TIMEOUT_MS);

afterAll(async () => {
  await harness?.stop();
}, TIMEOUT_MS);

describe('Fleet Garden SSO gateway effect against Postgres fleet_auth (1nd5t)', () => {
  it('reauthorizes one SSO effect, fences its scoped replay, and denies after session revocation', async () => {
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
    const migrationUrl = roleUrl(database.databaseUrl, ROLES.migration);
    await migrateFleetAuthSchema({ databaseUrl: migrationUrl, roles: ROLES });
    const runtime = createPostgresPool(roleUrl(database.databaseUrl, ROLES.runtime), {
      max: 4,
      allowExitOnIdle: true,
    });
    const migration = createPostgresPool(migrationUrl, { max: 1, allowExitOnIdle: true });
    const replay = new PostgresRequestCapabilityReplayStore(runtime);
    const broker = new GatewayFleetAuthChildAssertionBroker({
      verifier,
      signer,
      replay,
      authority: new PostgresChildAssertionAuthority(runtime, {
        rolePolicy: { disabledActionsByRole: { owner: [], admin: [], member: [], guest: [] } },
      }, providerAuthority),
    });
    const principalId = randomUUID();
    const sessionId = randomUUID();

    /** Issue a parent as the SSO router does: sign, audit the decision, consume it. */
    const issue = async (approvalId: string) => {
      const target = compileGatewayGardenRequestTarget({
        rawTarget: '/api/admin/confirmations/resolve',
        method: 'POST',
        companionId: COMPANION,
        body: Buffer.from(JSON.stringify({ id: approvalId, decision: 'approve' })),
      });
      const decisionId = randomUUID();
      const authContext: RequestCapabilityAuthContext = {
        principalId,
        provider: 'discord',
        providerSubjectId: '123456789012345678',
        companionId: COMPANION,
        contactBindingId: 'binding-1',
        contactId: 'contact-1',
        operatorGrantId: 'grant-1',
        role: 'owner',
        sessionRecordId: sessionId,
        sessionAssurance: 'oauth',
        fleetAccessMode: 'multi_admin',
        authorizationEventId: decisionId,
        resolvedAt: new Date().toISOString(),
      };
      const signInput = { target, requestId: randomUUID(), decisionId, authContext, versions: VERSIONS };
      const token = signer.signOperator(signInput);
      await migration.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
          (event_id, actor_context, action, resource, decision, reason_code,
           companion_id, principal_id, authority_generation, global_auth_epoch, occurred_at)
        VALUES ($1, '{"kind":"browser_session"}'::jsonb, $2, $3, 'allow',
                'role_action_allowed', $4, $5, 1, 1, clock_timestamp())
      `, [decisionId, target.action, `companion:${COMPANION}`, COMPANION, principalId]);
      const verified = verifier.verifyOperator({ token, ...signInput });
      const gatewayConsumption = await replay.consume(
        compileRequestCapabilityReplayConsumption({ token, verified, target }),
      );
      expect(gatewayConsumption.outcome).toBe('consumed');
      return { token, target, requestId: signInput.requestId, decisionId, versions: VERSIONS };
    };
    const operatorAudits = async () => (await migration.query<{
      decision: string;
      reason_code: string;
      principal_id: string | null;
    }>(`
      SELECT decision, reason_code, principal_id::text AS principal_id
      FROM ${FLEET_AUTH_SCHEMA_NAME}.authorization_audit_events
      WHERE actor_context->>'kind' = 'operator_process'
      ORDER BY occurred_at, event_id
    `)).rows;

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
      `, [COMPANION]);
      await migration.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_contact_bindings
          (binding_id, principal_id, companion_id, contact_id, state,
           verification_provenance, version, authority_generation, restore_state)
        VALUES ($1, $2, $3, 'contact-1', 'active', '{}'::jsonb, 1, 1, 'live')
      `, [randomUUID(), principalId, COMPANION]);
      await migration.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.principal_role_grants
          (grant_id, principal_id, companion_id, role, lifecycle, version,
           authority_generation, restore_state)
        VALUES ($1, $2, $3, 'owner', 'active', 1, 1, 'live')
      `, [randomUUID(), principalId, COMPANION]);
      await migration.query(`
        INSERT INTO ${FLEET_AUTH_SCHEMA_NAME}.browser_sessions
          (record_id, token_digest, csrf_digest, principal_id, audience, assurance,
           authn_version, authz_version, binding_version, grant_version, policy_version,
           global_auth_epoch, idle_expires_at, absolute_expires_at, provider,
           provider_subject_id)
        VALUES ($1, $2, $3, $4, 'fleet', 'oauth', 1, 1, 1, 1, 1, 1,
                clock_timestamp() + interval '5 minutes', clock_timestamp() + interval '1 hour',
                'discord', '123456789012345678')
      `, [sessionId, 'a'.repeat(64), 'b'.repeat(64), principalId]);

      // Approve: the gateway effect for the parent's own target is reauthorized
      // against current Postgres authority for the SSO principal.
      const parent = await issue('approval-1');
      const effect = await broker.authorizeGatewayEffect({ operator: OPERATOR, parent });
      expect(effect.versions).toEqual(VERSIONS);
      expect(effect.decisionId).toMatch(/^[0-9a-f-]{36}$/u);
      expect(effect.decisionId).not.toBe(parent.decisionId);
      expect(effect.verified.authContext.principalId).toBe(principalId);
      expect(await operatorAudits()).toEqual([
        { decision: 'allow', reason_code: 'child_authority_reauthorized', principal_id: principalId },
      ]);

      // Replay: the scoped gateway-effect jti is a durable single-use fence of
      // its own, so the same parent never authorizes a second effect.
      await expect(broker.authorizeGatewayEffect({ operator: OPERATOR, parent }))
        .rejects.toBeInstanceOf(GatewayChildAssertionDeniedError);
      expect(await operatorAudits()).toHaveLength(1);

      // Revocation between issue and resolve: the session is revoked after the
      // gateway minted and consumed the parent; the effect is denied.
      const raced = await issue('approval-2');
      await migration.query(`
        UPDATE ${FLEET_AUTH_SCHEMA_NAME}.browser_sessions
        SET revoked_at = clock_timestamp()
        WHERE record_id = $1
      `, [sessionId]);
      await expect(broker.authorizeGatewayEffect({ operator: OPERATOR, parent: raced }))
        .rejects.toBeInstanceOf(GatewayChildAssertionDeniedError);
      expect(await operatorAudits()).toEqual([
        { decision: 'allow', reason_code: 'child_authority_reauthorized', principal_id: principalId },
        { decision: 'deny', reason_code: 'child_authority_denied', principal_id: principalId },
      ]);
    } finally {
      await Promise.all([runtime.end(), migration.end()]);
    }
  }, TIMEOUT_MS);
});
