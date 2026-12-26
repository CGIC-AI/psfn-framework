import { execFile } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { loadFleetAuthConfig, FLEET_AUTH_FILE_NAME } from '../../system/config/fleet-auth-config.js';
import {
  hashFile,
  writeFileDurableAtomic,
  writeFileDurableAtomicSync,
} from '../../shared/utils/fs.js';
import {
  assertNoUnknownKeys,
  isCanonicalIsoTimestamp,
  isRecord,
} from '../../shared/utils/types.js';
import {
  assertValidPostgresRoleName,
  assertValidPostgresSchemaName,
  createPostgresPool,
} from '../postgres.js';
import {
  createSanitizedPostgresChildEnv,
  redactPostgresCredential,
  sanitizePostgresConnection,
} from './postgres-connection.js';
import {
  FLEET_AUTH_DURABLE_TABLES,
  FLEET_AUTH_SCHEMA_NAME,
  assertFleetAuthBackupRestorePrivileges,
  type FleetAuthFamilyDatabaseRoles,
} from '../postgres/fleet-auth/schema.js';
import { validateFleetAuthSchemaAccessContracts } from './fleet-auth-schema-access.js';

const execFileAsync = promisify(execFile);
export const FLEET_AUTH_BACKUP_MANIFEST_NAME = 'fleet-auth-backup-manifest.json';
export const FLEET_AUTH_SNAPSHOT_NAME = 'fleet-auth.snapshot.json';
export const FLEET_AUTH_BACKUP_MANIFEST_SCHEMA_VERSION = 5;

export type FleetAuthBackupArtifactKind =
  | 'companion'
  | 'shared'
  | 'fleet_auth'
  | 'fleet_auth_config';

export interface FleetAuthBackupArtifact {
  kind: FleetAuthBackupArtifactKind;
  path: string;
  sha256: string;
  sizeBytes: number;
  postgresSchema?: string;
  ownerRole?: string;
  runtimeRoles?: string[];
}

export interface FleetAuthBackupManifest {
  schemaVersion: typeof FLEET_AUTH_BACKUP_MANIFEST_SCHEMA_VERSION;
  capturedAt: string;
  postgresSnapshot: string;
  authorityLineageId: string;
  artifacts: FleetAuthBackupArtifact[];
}

export interface FleetAuthConsistentBackupResult {
  manifestPath: string;
  fleetAuthSnapshotPath: string;
  schemaDumpPaths: Record<string, string>;
}

interface SnapshotExportRow {
  exported_snapshot: string;
  postgres_snapshot: string;
}

function describeExecError(error: unknown): string {
  if (error && typeof error === 'object') {
    const candidate = error as Error & { stderr?: string };
    return candidate.stderr?.trim() || candidate.message;
  }
  return String(error);
}

async function dumpSchemaAtSnapshot(options: {
  databaseUrl: string;
  schema: string;
  exportedSnapshot: string;
  destination: string;
  pgDumpBinary?: string;
}): Promise<void> {
  const schema = assertValidPostgresSchemaName(options.schema);
  const { connectionArg, password } = sanitizePostgresConnection(
    options.databaseUrl,
    'Fleet auth consistent backup',
  );
  try {
    await execFileAsync(options.pgDumpBinary?.trim() || 'pg_dump', [
      '--format=custom',
      '--no-password',
      '--no-owner',
      '--no-privileges',
      `--schema=${schema}`,
      `--snapshot=${options.exportedSnapshot}`,
      `--file=${options.destination}`,
      connectionArg,
    ], {
      env: createSanitizedPostgresChildEnv(password),
    });
  } catch (error) {
    const message = redactPostgresCredential(describeExecError(error), password);
    throw new Error(`Consistent pg_dump failed for schema ${schema}: ${message}`);
  }
  if (!existsSync(options.destination) || statSync(options.destination).size === 0) {
    throw new Error(`Consistent pg_dump produced no artifact for schema ${schema}`);
  }
}

/** The collections of the snapshot document in their order: key, table, order of its rows. */
const SNAPSHOT_COLLECTIONS: ReadonlyArray<
  readonly [key: string, table: typeof FLEET_AUTH_DURABLE_TABLES[number], orderBy: string]
> = [
  ['authorityState', 'authority_state', 'singleton'],
  ['humanPrincipals', 'human_principals', 'principal_id'],
  ['providerSubjects', 'provider_subjects', 'provider, subject_id'],
  ['providerSubjectHistory', 'provider_subject_history', 'recorded_at, event_id'],
  ['providerSubjectTombstones', 'provider_subject_tombstones', 'provider, subject_id'],
  ['companionAuthorityState', 'companion_authority_state', 'companion_id'],
  ['principalContactBindings', 'principal_contact_bindings', 'binding_id'],
  ['principalRoleGrants', 'principal_role_grants', 'grant_id'],
  ['principalMergeAliases', 'principal_merge_aliases', 'source_principal_id'],
  ['authorizationAuditEvents', 'authorization_audit_events', 'occurred_at, event_id'],
  ['contactAuthorityIntents', 'contact_authority_intents', 'created_at, companion_id, intent_id'],
  ['contactAuthorityResources', 'contact_authority_resources', 'companion_id, intent_id, kind, resource_id'],
  ['contactAuthorityReceipts', 'contact_authority_receipts', 'created_at, companion_id, intent_id, phase'],
  ['hubDeviceHumanAttachments', 'hub_device_human_attachments', 'created_at, attachment_id'],
];
const SNAPSHOT_PAGE_ROWS = 1_000;

async function* snapshotPages(
  client: import('pg').PoolClient,
  table: typeof FLEET_AUTH_DURABLE_TABLES[number],
  orderBy: string,
): AsyncGenerator<Record<string, unknown>[]> {
  // Table/order expressions are closed constants owned by this module.
  await client.query(
    `DECLARE snapshot_rows NO SCROLL CURSOR FOR
     SELECT to_jsonb(row_value) AS value
     FROM (SELECT * FROM ${FLEET_AUTH_SCHEMA_NAME}."${table}" ORDER BY ${orderBy}) AS row_value`,
  );
  let page: Record<string, unknown>[];
  do {
    const fetched = await client.query<{ value: Record<string, unknown> }>(
      `FETCH ${SNAPSHOT_PAGE_ROWS} FROM snapshot_rows`,
    );
    page = fetched.rows.map(row => row.value);
    if (page.length > 0) yield page;
  } while (page.length === SNAPSHOT_PAGE_ROWS);
  await client.query('CLOSE snapshot_rows');
}

/**
 * The snapshot document in pieces that add up to what `JSON.stringify` writes
 * with an indent of two. The audit log only ever grows, and the process that
 * backs it up carries the model calls of the whole fleet: it must not read,
 * format or write the document in one go.
 */
async function* fleetAuthSnapshotDocument(
  client: import('pg').PoolClient,
  origin: { capturedAt: string; postgresSnapshot: string; authorityLineageId: string },
): AsyncGenerator<string> {
  const emptyDocument = JSON.stringify({
    schemaVersion: 6,
    ...origin,
    durable: Object.fromEntries(SNAPSHOT_COLLECTIONS.map(([key]) => [key, []])),
  }, null, 2);
  for (const [index, text] of `${emptyDocument}\n`.split('[]').entries()) {
    yield text;
    const collection = SNAPSHOT_COLLECTIONS[index];
    if (!collection) return;
    const [, table, orderBy] = collection;
    let before = '[';
    for await (const rows of snapshotPages(client, table, orderBy)) {
      const withoutBrackets = JSON.stringify(rows, null, 2).slice(1, -'\n]'.length);
      yield before + withoutBrackets.replaceAll('\n', '\n    ');
      before = ',';
    }
    yield before === ',' ? '\n    ]' : '[]';
  }
}

async function readAuthorityLineageId(client: import('pg').PoolClient): Promise<string> {
  const result = await client.query<{ authority_lineage_id: string | null }>(
    `SELECT authority_lineage_id FROM ${FLEET_AUTH_SCHEMA_NAME}.authority_state WHERE singleton = TRUE`,
  );
  const authorityLineageId = result.rows[0]?.authority_lineage_id;
  if (typeof authorityLineageId !== 'string' || !/^[0-9a-f]{64}$/u.test(authorityLineageId)) {
    throw new Error('Fleet auth backup requires a provisioned authority lineage');
  }
  return authorityLineageId;
}

/**
 * Dedicated coordinator path. Existing companion backup credentials cannot
 * call this because they have no fleet_auth USAGE/SELECT grants. Every dump
 * imports the same exported repeatable-read snapshot; fleet_auth durable rows
 * are queried by that exporter transaction itself.
 */
export async function runFleetAuthConsistentBackup(options: {
  databaseUrl: string;
  roles: FleetAuthFamilyDatabaseRoles;
  schemas: ReadonlyArray<{
    kind: 'companion' | 'shared';
    schema: string;
    ownerRole: string;
    runtimeRoles: readonly string[];
  }>;
  systemDataDir: string;
  backupDir: string;
  capturedAt?: string;
  pgDumpBinary?: string;
  afterSnapshotExported?: () => Promise<void>;
}): Promise<FleetAuthConsistentBackupResult> {
  if (options.schemas.length === 0) {
    throw new Error('Fleet auth consistent backup requires companion/shared schema artifacts');
  }
  const schemas = validateFleetAuthSchemaAccessContracts(
    options.schemas,
    options.schemas.map(entry => entry.schema),
    options.roles,
  );
  if (schemas.some(entry => entry.schema === FLEET_AUTH_SCHEMA_NAME)) {
    throw new Error('fleet_auth must use its dedicated JSON artifact, never a companion schema dump');
  }
  if (new Set(schemas.map(entry => entry.schema)).size !== schemas.length) {
    throw new Error('Fleet auth consistent backup schema list contains duplicates');
  }
  const sharedCount = schemas.filter(entry => entry.kind === 'shared').length;
  if (sharedCount !== 1) throw new Error('Fleet auth consistent backup requires exactly one shared schema');
  const capturedAt = options.capturedAt ?? new Date().toISOString();
  if (!isCanonicalIsoTimestamp(capturedAt)) throw new Error('Fleet auth backup capturedAt is invalid');

  const backupDir = resolve(options.backupDir);
  if (existsSync(backupDir) && readdirSync(backupDir).length > 0) {
    throw new Error(`Fleet auth backup destination must be empty: ${backupDir}`);
  }
  await assertFleetAuthBackupRestorePrivileges(options.databaseUrl, options.roles);
  mkdirSync(join(backupDir, 'postgres'), { recursive: true });
  mkdirSync(join(backupDir, 'system-config'), { recursive: true });

  const pool = createPostgresPool(options.databaseUrl, {
    applicationName: 'fleet-auth-consistent-backup',
    max: 1,
  });
  const schemaDumpPaths: Record<string, string> = {};
  let client: import('pg').PoolClient | undefined;
  try {
    client = await pool.connect();
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapshotResult = await client.query<SnapshotExportRow>(`
      SELECT pg_export_snapshot() AS exported_snapshot,
             txid_current_snapshot()::text AS postgres_snapshot
    `);
    const snapshot = snapshotResult.rows.at(0);
    if (!snapshot?.exported_snapshot || !snapshot.postgres_snapshot) {
      throw new Error('PostgreSQL did not export a consistent fleet auth backup snapshot');
    }
    await options.afterSnapshotExported?.();

    const artifacts: FleetAuthBackupArtifact[] = [];
    for (const descriptor of schemas) {
      const path = join(backupDir, 'postgres', `${descriptor.schema}.dump`);
      await dumpSchemaAtSnapshot({
        databaseUrl: options.databaseUrl,
        schema: descriptor.schema,
        exportedSnapshot: snapshot.exported_snapshot,
        destination: path,
        pgDumpBinary: options.pgDumpBinary,
      });
      schemaDumpPaths[descriptor.schema] = path;
      artifacts.push({
        kind: descriptor.kind,
        path: relative(backupDir, path),
        postgresSchema: descriptor.schema,
        ownerRole: descriptor.ownerRole,
        runtimeRoles: [...descriptor.runtimeRoles].sort(),
        ...await hashFile(path),
      });
    }

    const fleetAuthSnapshotPath = join(backupDir, FLEET_AUTH_SNAPSHOT_NAME);
    const origin = {
      capturedAt,
      postgresSnapshot: snapshot.postgres_snapshot,
      authorityLineageId: await readAuthorityLineageId(client),
    };
    artifacts.push({
      kind: 'fleet_auth',
      path: relative(backupDir, fleetAuthSnapshotPath),
      postgresSchema: FLEET_AUTH_SCHEMA_NAME,
      ...await writeFileDurableAtomic(
        fleetAuthSnapshotPath,
        fleetAuthSnapshotDocument(client, origin),
      ),
    });

    // Validation proves the copied owner file is canonical; the byte copy
    // retains operator formatting. Credential references are included, values
    // resolved from the vault are not.
    loadFleetAuthConfig(options.systemDataDir);
    const ownerSource = join(options.systemDataDir, FLEET_AUTH_FILE_NAME);
    const ownerDestination = join(backupDir, 'system-config', FLEET_AUTH_FILE_NAME);
    writeFileDurableAtomicSync(ownerDestination, readFileSync(ownerSource));
    artifacts.push({
      kind: 'fleet_auth_config',
      path: relative(backupDir, ownerDestination),
      ...await hashFile(ownerDestination),
    });

    const manifest: FleetAuthBackupManifest = {
      schemaVersion: FLEET_AUTH_BACKUP_MANIFEST_SCHEMA_VERSION,
      ...origin,
      artifacts,
    };
    const manifestPath = join(backupDir, FLEET_AUTH_BACKUP_MANIFEST_NAME);
    writeFileDurableAtomicSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    await client.query('COMMIT');
    client.release();
    client = undefined;
    return { manifestPath, fleetAuthSnapshotPath, schemaDumpPaths };
  } catch (error) {
    if (client) {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
      client = undefined;
    }
    rmSync(backupDir, { recursive: true, force: true });
    throw error;
  } finally {
    if (client) client.release();
    await pool.end();
  }
}

function parseArtifact(value: unknown, index: number): FleetAuthBackupArtifact {
  const field = `artifacts[${index}]`;
  if (!isRecord(value)) throw new Error(`Invalid fleet auth backup manifest: ${field} must be an object`);
  assertNoUnknownKeys(value, [
    'kind', 'path', 'sha256', 'sizeBytes', 'postgresSchema', 'ownerRole', 'runtimeRoles',
  ], field, {
    errorPrefix: 'Invalid fleet auth backup manifest',
  });
  if (value.kind !== 'companion' && value.kind !== 'shared'
    && value.kind !== 'fleet_auth' && value.kind !== 'fleet_auth_config') {
    throw new Error(`Invalid fleet auth backup manifest: ${field}.kind is invalid`);
  }
  if (typeof value.path !== 'string' || !value.path || isAbsolute(value.path)
    || value.path === '..' || value.path.startsWith('../')) {
    throw new Error(`Invalid fleet auth backup manifest: ${field}.path is unsafe`);
  }
  if (typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(value.sha256)) {
    throw new Error(`Invalid fleet auth backup manifest: ${field}.sha256 is invalid`);
  }
  if (!Number.isSafeInteger(value.sizeBytes) || Number(value.sizeBytes) <= 0) {
    throw new Error(`Invalid fleet auth backup manifest: ${field}.sizeBytes is invalid`);
  }
  if (value.postgresSchema !== undefined && typeof value.postgresSchema !== 'string') {
    throw new Error(`Invalid fleet auth backup manifest: ${field}.postgresSchema is invalid`);
  }
  if (value.ownerRole !== undefined && typeof value.ownerRole !== 'string') {
    throw new Error(`Invalid fleet auth backup manifest: ${field}.ownerRole is invalid`);
  }
  if (value.runtimeRoles !== undefined && (!Array.isArray(value.runtimeRoles)
    || value.runtimeRoles.length === 0
    || value.runtimeRoles.some((role) => {
      if (typeof role !== 'string') return true;
      try {
        assertValidPostgresRoleName(role);
        return false;
      } catch {
        return true;
      }
    })
    || new Set(value.runtimeRoles).size !== value.runtimeRoles.length)) {
    throw new Error(`Invalid fleet auth backup manifest: ${field}.runtimeRoles is invalid`);
  }
  return {
    kind: value.kind,
    path: value.path,
    sha256: value.sha256,
    sizeBytes: Number(value.sizeBytes),
    ...(typeof value.postgresSchema === 'string'
      ? { postgresSchema: assertValidPostgresSchemaName(value.postgresSchema) }
      : {}),
    ...(typeof value.ownerRole === 'string'
      ? { ownerRole: assertValidPostgresRoleName(value.ownerRole) }
      : {}),
    ...(Array.isArray(value.runtimeRoles)
      ? { runtimeRoles: [...value.runtimeRoles as string[]].sort() }
      : {}),
  };
}

export async function verifyFleetAuthBackupManifest(
  manifestPath: string,
): Promise<FleetAuthBackupManifest> {
  const canonicalManifestPath = resolve(manifestPath);
  const backupDir = dirname(canonicalManifestPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(canonicalManifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`Fleet auth backup manifest is unavailable: ${String(error)}`);
  }
  if (!isRecord(parsed)) throw new Error('Invalid fleet auth backup manifest: root must be an object');
  assertNoUnknownKeys(parsed, [
    'schemaVersion',
    'capturedAt',
    'postgresSnapshot',
    'authorityLineageId',
    'artifacts',
  ], 'root', {
    errorPrefix: 'Invalid fleet auth backup manifest',
  });
  if (parsed.schemaVersion !== FLEET_AUTH_BACKUP_MANIFEST_SCHEMA_VERSION
    || !isCanonicalIsoTimestamp(parsed.capturedAt)
    || typeof parsed.postgresSnapshot !== 'string'
    || parsed.postgresSnapshot.length === 0
    || typeof parsed.authorityLineageId !== 'string'
    || !/^[0-9a-f]{64}$/u.test(parsed.authorityLineageId)
    || !Array.isArray(parsed.artifacts)) {
    throw new Error('Invalid fleet auth backup manifest: malformed root fields');
  }
  const artifacts = parsed.artifacts.map(parseArtifact);
  const kindCounts = new Map<FleetAuthBackupArtifactKind, number>();
  const artifactPaths = new Set<string>();
  const postgresSchemas = new Set<string>();
  for (const artifact of artifacts) {
    kindCounts.set(artifact.kind, (kindCounts.get(artifact.kind) ?? 0) + 1);
    const artifactPath = resolve(backupDir, artifact.path);
    const relativePath = relative(backupDir, artifactPath);
    if (relativePath.startsWith('..') || isAbsolute(relativePath) || basename(artifactPath) === FLEET_AUTH_AUTHORITY_FLOOR_FILE_SENTINEL) {
      throw new Error('Invalid fleet auth backup manifest: artifact escapes or includes authority floor state');
    }
    if (artifactPaths.has(artifactPath)) {
      throw new Error('Invalid fleet auth backup manifest: duplicate artifact path');
    }
    artifactPaths.add(artifactPath);
    if (artifact.kind === 'fleet_auth') {
      if (artifact.postgresSchema !== FLEET_AUTH_SCHEMA_NAME
        || artifact.ownerRole !== undefined
        || artifact.runtimeRoles !== undefined) {
        throw new Error('Invalid fleet auth backup manifest: fleet_auth artifact has the wrong schema');
      }
    } else if (artifact.kind === 'companion' || artifact.kind === 'shared') {
      if (!artifact.postgresSchema || artifact.postgresSchema === FLEET_AUTH_SCHEMA_NAME
        || !artifact.ownerRole || !artifact.runtimeRoles) {
        throw new Error('Invalid fleet auth backup manifest: companion/shared schema is missing or reserved');
      }
    } else if (artifact.postgresSchema !== undefined
      || artifact.ownerRole !== undefined
      || artifact.runtimeRoles !== undefined) {
      throw new Error('Invalid fleet auth backup manifest: non-schema artifact carries a PostgreSQL access mapping');
    }
    if (artifact.postgresSchema) {
      if (postgresSchemas.has(artifact.postgresSchema)) {
        throw new Error('Invalid fleet auth backup manifest: duplicate PostgreSQL schema artifact');
      }
      postgresSchemas.add(artifact.postgresSchema);
    }
    if (!existsSync(artifactPath)) throw new Error(`Fleet auth backup artifact is missing: ${artifact.path}`);
    const stats = lstatSync(artifactPath);
    if (!stats.isFile()) {
      throw new Error(`Fleet auth backup artifact is not a regular file: ${artifact.path}`);
    }
    if (stats.size !== artifact.sizeBytes
      || (await hashFile(artifactPath)).sha256 !== artifact.sha256) {
      throw new Error(`Fleet auth backup artifact digest mismatch: ${artifact.path}`);
    }
  }
  if (kindCounts.get('fleet_auth') !== 1 || kindCounts.get('fleet_auth_config') !== 1
    || kindCounts.get('shared') !== 1 || (kindCounts.get('companion') ?? 0) < 1) {
    throw new Error('Invalid fleet auth backup manifest: incomplete same-snapshot artifact family');
  }
  return {
    schemaVersion: FLEET_AUTH_BACKUP_MANIFEST_SCHEMA_VERSION,
    capturedAt: parsed.capturedAt,
    postgresSnapshot: parsed.postgresSnapshot,
    authorityLineageId: parsed.authorityLineageId,
    artifacts,
  };
}

// Deliberately local to avoid importing the authority-floor implementation
// into backup code; no artifact with this basename is ever accepted.
const FLEET_AUTH_AUTHORITY_FLOOR_FILE_SENTINEL = 'fleet-auth-authority-floor.json';
