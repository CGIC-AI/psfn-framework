import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { copyFile, cp, link, mkdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { createComponentLogger } from '../../shared/logger.js';
import { recordBackupDiagnosticOutcome } from '../../shared/diagnostics/runtime-diagnostics.js';
import type { Scheduler } from '../../core/scheduler/scheduler.js';
import {
  captureCompanionTree,
  captureWorkspaceTree,
  verifyCompanionTreeSnapshot,
  verifyWorkspaceTreeSnapshot,
  type CompanionTreeCaptureResult,
  type WorkspaceTreeCaptureResult,
} from './companion-tree.js';
import {
  assertEncryptedBackupPackage,
  encryptBackupDirectory,
  type EncryptedBackupPackageResult,
} from './encryption.js';
import {
  verifyPostgresDumpRestore,
} from './postgres-restore.js';
import {
  captureSystemConfigSnapshot,
  verifySystemConfigSnapshot,
  type SystemConfigSnapshotCaptureResult,
} from './system-config-tree.js';
import {
  captureKubernetesHelmSnapshot,
  verifyKubernetesHelmSnapshot,
  type KubernetesHelmBackupConfig,
} from './kubernetes-helm.js';
import {
  createBackupContentsManifest,
  FLEET_ARTIFACT_IDENTITY_NAME,
  inspectJsonlSnapshot,
  verifyBackupContentsManifest,
  type SessionSnapshotMember,
} from './backup-contents.js';
import type { BackupRuntimeConfig } from './config.js';
import { DEFAULT_BACKUP_DAILY_COUNT } from './config.js';
import { applyTieredRetention } from './retention.js';
import { isStrictSubpath } from '../layout.js';
import { assertValidPostgresSchemaName } from '../postgres.js';
import { copyFileWithDigest, removeTree, writeJsonAtomic } from '../../shared/utils/fs.js';
import {
  createSanitizedPostgresChildEnv,
  redactPostgresCredential,
  sanitizePostgresConnection,
} from './postgres-connection.js';
import {
  registerScheduledFleetAuthBackupTaskImplementation,
  runFleetAuthConsistentBackupCycleImplementation,
  type FleetAuthConsistentBackupCycleOptions,
  type FleetAuthConsistentBackupCycleResult,
  type RegisterScheduledFleetAuthBackupTaskOptions,
} from './fleet-auth-cycle.js';
import {
  FleetBackupPartialFailureError,
  type BackupPostgresOptions,
  type BackupRunOptions,
  type BackupRunResult,
  type FleetBackupRunOptions,
  type FleetBackupRunResult,
  type FleetBackupUnitKind,
  type FleetBackupUnitOutcome,
  type PostgresDumpVerificationResult,
} from './fleet-backup-contracts.js';

export type {
  FleetAuthConsistentBackupCycleOptions,
  FleetAuthConsistentBackupCycleResult,
  RegisterScheduledFleetAuthBackupTaskOptions,
} from './fleet-auth-cycle.js';
const log = createComponentLogger('BackupService');
const execFileAsync = promisify(execFile);
const PG_RESTORE_LIST_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export const SCHEDULED_BACKUP_TASK_ID = 'scheduled-backup';
export const SCHEDULED_BACKUP_TASK_NAME = 'Session + database backup';

export interface RegisterScheduledBackupTaskOptions {
  scheduler: Scheduler;
  postgres?: BackupPostgresOptions;
  companionDataDir?: string;
  workspacePath?: string;
  workspaceExcludePaths?: string[];
  workspaceProtectedPaths?: string[];
  systemDataDir?: string;
  kubernetesHelm?: KubernetesHelmBackupConfig;
  sessionsDir: string;
  memoriesJournalPath?: string;
  characterCardPath?: string;
  characterCardHistoryPath?: string;
  config: BackupRuntimeConfig;
  skipFirstRun?: boolean;
  /** Invoked when a scheduled backup cycle fails, so the runtime can surface the failure. */
  onBackupFailure?: (error: unknown) => Promise<void> | void;
}

function formatTimestamp(timestampMs: number): string {
  const iso = new Date(timestampMs).toISOString();
  return iso.replace(/[-:]/g, '').replace('.', '');
}

async function copySessionSnapshotFiles(
  sourceDir: string,
  destinationDir: string,
  additionalFiles: readonly string[] = [],
): Promise<SessionSnapshotMember[]> {
  await mkdir(destinationDir, { recursive: true });
  const names = new Set(await listSessionSnapshotFiles(sourceDir));
  for (const relativePath of additionalFiles) {
    const sourcePath = resolve(sourceDir, relativePath);
    const normalizedRelative = relative(resolve(sourceDir), sourcePath);
    if (
      !normalizedRelative
      || normalizedRelative.startsWith('..')
      || isAbsolute(normalizedRelative)
      || !existsSync(sourcePath)
      || !lstatSync(sourcePath).isFile()
    ) {
      throw new Error(`Additional session snapshot file is unsafe or missing: ${relativePath}`);
    }
    names.add(normalizedRelative);
  }
  const members: SessionSnapshotMember[] = [];
  for (const name of [...names].sort((a, b) => a.localeCompare(b))) {
    const destinationPath = join(destinationDir, name);
    await mkdir(dirname(destinationPath), { recursive: true });
    const { sha256 } = await copyFileWithDigest(join(sourceDir, name), destinationPath);
    members.push({ name, sha256 });
  }
  return members;
}

async function listSessionSnapshotFiles(directory: string): Promise<string[]> {
  if (!existsSync(directory)) return [];
  return (await readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map(entry => entry.name);
}

/** Copies a file that this deployment may do without; answers with the path of the copy. */
async function copyOptionalBackupFile(
  sourcePath: string | undefined,
  destinationDir: string,
): Promise<string | undefined> {
  const normalizedPath = sourcePath?.trim();
  if (!normalizedPath || !existsSync(normalizedPath)) return undefined;
  await mkdir(destinationDir, { recursive: true });
  const destinationPath = join(destinationDir, basename(normalizedPath));
  await copyFileWithDigest(normalizedPath, destinationPath, { followLinks: true });
  return destinationPath;
}

/** Where the captured tree holds a file of the companion's folder, if the walk has taken it. */
function findCapturedFile(
  tree: CompanionTreeCaptureResult | undefined,
  companionDataDir: string | undefined,
  sourcePath: string | undefined,
): string | undefined {
  if (!tree || !companionDataDir || !sourcePath) return undefined;
  if (!isStrictSubpath(sourcePath, companionDataDir)) return undefined;
  const capturedPath = join(tree.treeDir, relative(companionDataDir, sourcePath));
  return existsSync(capturedPath) ? capturedPath : undefined;
}

function isSameOrSubpath(path: string, root: string): boolean {
  const relativePath = relative(resolve(root), resolve(path));
  return relativePath.length === 0 || (!relativePath.startsWith('..') && !isAbsolute(relativePath));
}

function assertWorkspaceBackupRootsDoNotOverlap(
  workspacePath: string,
  protectedPaths: readonly string[],
): void {
  for (const protectedPath of protectedPaths) {
    const trimmed = protectedPath.trim();
    if (!trimmed) continue;
    if (isSameOrSubpath(workspacePath, trimmed) || isSameOrSubpath(trimmed, workspacePath)) {
      throw new Error(
        `Workspace backup root (${workspacePath}) must not overlap protected runtime/backup path (${trimmed})`,
      );
    }
  }
}

/**
 * Mirrors a completed backup directory to a secondary location.
 * The destination is `<mirrorRoot>/<backupDirName>`.
 * Copies recursively with overwrite so incremental mirrors are safe.
 */
async function mirrorBackupToDir(backupDir: string, mirrorRootDir: string): Promise<void> {
  const dirName = basename(backupDir);
  const mirrorTarget = join(mirrorRootDir, dirName);
  mkdirSync(mirrorTarget, { recursive: true });
  await cp(backupDir, mirrorTarget, { recursive: true, force: true });
}

function describeExecError(error: unknown): string {
  if (error && typeof error === 'object') {
    const execError = error as NodeJS.ErrnoException & { stderr?: string };
    if (execError.code === 'ENOENT') {
      return `binary not found (${execError.message})`;
    }
    const stderr = typeof execError.stderr === 'string' ? execError.stderr.trim() : '';
    if (stderr) {
      return `${execError.message}: ${stderr}`;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

async function verifyJsonlSnapshot(path: string): Promise<{ lineCount: number }> {
  const { lineCount, invalidLine } = await inspectJsonlSnapshot(path);
  if (invalidLine !== undefined) {
    throw new Error(`L0 journal snapshot has invalid JSONL at ${path}:${invalidLine}`);
  }
  return { lineCount };
}

function postgresDumpFileName(databaseUrl: string, schema?: string): string {
  const schemaSuffix = schema ? `.${schema}` : '';
  try {
    const databaseName = new URL(databaseUrl).pathname.replace(/^\//, '').trim();
    if (databaseName) {
      return `${databaseName.replace(/[^A-Za-z0-9._-]+/g, '-')}${schemaSuffix}.dump`;
    }
  } catch {
    // Fall through to the generic name for non-URL connection strings.
  }
  return `postgres${schemaSuffix}.dump`;
}

async function dumpPostgresDatabase(
  postgres: BackupPostgresOptions,
  databaseDir: string,
): Promise<string> {
  const binary = postgres.pgDumpBinary?.trim() || 'pg_dump';
  // Fail closed: a schema, when present, is strictly validated before it is
  // interpolated into argv so a companion schema can never smuggle flags/SQL.
  const schema = postgres.schema !== undefined
    ? assertValidPostgresSchemaName(postgres.schema)
    : undefined;
  const dumpPath = join(databaseDir, postgresDumpFileName(postgres.databaseUrl, schema));
  const { connectionArg, password } = sanitizePostgresConnection(
    postgres.databaseUrl,
    'Postgres backup',
  );
  mkdirSync(databaseDir, { recursive: true });
  try {
    await execFileAsync(binary, [
      '--format=custom',
      '--no-password',
      ...(schema ? [`--schema=${schema}`] : []),
      `--file=${dumpPath}`,
      connectionArg,
    ], {
      env: createSanitizedPostgresChildEnv(password),
    });
  } catch (error) {
    throw new Error(`pg_dump failed: ${redactPostgresCredential(describeExecError(error), password)}`);
  }
  if (!existsSync(dumpPath) || statSync(dumpPath).size === 0) {
    throw new Error(`pg_dump produced no archive at ${dumpPath}`);
  }
  return dumpPath;
}

/**
 * Restores read the dump under its name in the family and under the one in the
 * recovery artifact. A link gives the second name, so that the package holds
 * the bytes once.
 */
async function stagePreCapturedPostgresDump(
  sourcePath: string,
  postgres: BackupPostgresOptions,
  databaseDir: string,
): Promise<string> {
  const source = resolve(sourcePath);
  const stats = lstatSync(source, { throwIfNoEntry: false });
  if (!stats?.isFile() || stats.size === 0) {
    throw new Error(`Pre-captured Postgres dump is missing or empty: ${source}`);
  }
  mkdirSync(databaseDir, { recursive: true });
  const destination = join(
    databaseDir,
    postgresDumpFileName(postgres.databaseUrl, postgres.schema),
  );
  if (resolve(destination) === source) {
    throw new Error('Pre-captured Postgres dump must be outside its recovery artifact destination');
  }
  try {
    await link(source, destination);
  } catch (error) {
    // Linux links no file of another user, which is what a pg_dump that runs in
    // a container leaves behind, and some file systems have no links at all.
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    await copyFile(source, destination);
  }
  return destination;
}

/**
 * Validates that a pg_dump custom-format archive is readable and non-trivial
 * by listing its table of contents. Full restore-into-scratch-database
 * fidelity verification is a separate concern (restore verification tooling).
 */
export async function verifyPostgresDumpArchive(
  dumpPath: string,
  pgRestoreBinary?: string,
): Promise<PostgresDumpVerificationResult> {
  const binary = pgRestoreBinary?.trim() || 'pg_restore';
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(binary, ['--list', dumpPath], {
      maxBuffer: PG_RESTORE_LIST_MAX_BUFFER_BYTES,
    }));
  } catch (error) {
    throw new Error(`pg_restore --list failed for ${dumpPath}: ${describeExecError(error)}`);
  }
  const tocEntryCount = stdout
    .split('\n')
    .filter(line => /^\d+;/.test(line.trim()))
    .length;
  if (tocEntryCount === 0) {
    throw new Error(`Postgres dump archive has no table-of-contents entries: ${dumpPath}`);
  }
  return { dumpPath, tocEntryCount };
}

export async function runBackupCycle(
  options: BackupRunOptions,
): Promise<BackupRunResult> {
  if (!options.postgres) {
    throw new Error('Backup requires Postgres dump configuration — refusing to capture a database-less backup');
  }

  const now = options.now ?? (() => Date.now());
  const timestamp = formatTimestamp(now());
  const finalBackupDir = join(options.backupRootDir, timestamp);
  const stagingRootDir = options.encryption
    ? mkdtempSync(join(tmpdir(), 'psfn-backup-stage-'))
    : undefined;
  const backupDir = stagingRootDir ? join(stagingRootDir, timestamp) : finalBackupDir;
  const databaseDir = join(backupDir, 'database');
  const sessionSnapshotDir = join(backupDir, 'sessions');
  const workspacePath = options.workspacePath?.trim();

  if (workspacePath) {
    assertWorkspaceBackupRootsDoNotOverlap(workspacePath, [
      options.backupRootDir,
      ...(options.mirrorDir?.trim() ? [options.mirrorDir.trim()] : []),
      options.sessionsDir,
      ...(options.companionDataDir?.trim() ? [options.companionDataDir.trim()] : []),
      ...(options.systemDataDir?.trim() ? [options.systemDataDir.trim()] : []),
      ...(options.workspaceProtectedPaths ?? []),
    ]);
  }

  try {
    mkdirSync(databaseDir, { recursive: true });

    const postgresDumpPath = options.preCapturedPostgresDumpPath
      ? await stagePreCapturedPostgresDump(
        options.preCapturedPostgresDumpPath,
        options.postgres,
        databaseDir,
      )
      : await dumpPostgresDatabase(options.postgres, databaseDir);

    const sessionSnapshots = await copySessionSnapshotFiles(
      options.sessionsDir,
      sessionSnapshotDir,
      options.additionalSessionSnapshotFiles,
    );

    const companionDir = join(backupDir, 'companion');
    await copyOptionalBackupFile(options.characterCardPath, companionDir);
    await copyOptionalBackupFile(options.characterCardHistoryPath, companionDir);

    let companionTree: CompanionTreeCaptureResult | undefined;
    const companionDataDir = options.companionDataDir?.trim();
    if (companionDataDir) {
      companionTree = await captureCompanionTree({
        companionDataDir,
        backupDir,
        excludePaths: [
          // Sessions get a dedicated first-class snapshot above.
          options.sessionsDir,
          // Never recurse into backup targets.
          options.backupRootDir,
          ...(options.mirrorDir?.trim() ? [options.mirrorDir.trim()] : []),
          'backups',
          // Runtime repair snapshots are recovery artifacts, not companion-authored state.
          'state/repair-backups',
        ],
        now,
      });
    }

    // The L0 memories journal belongs to the companion's folder. It needs a
    // copy of its own only where the walk could not take it, as behind a link.
    const memoriesJournalPath = options.memoriesJournalPath?.trim();
    const memoriesJournalBackupPath = findCapturedFile(
      companionTree,
      companionDataDir,
      memoriesJournalPath,
    ) ?? await copyOptionalBackupFile(memoriesJournalPath, join(backupDir, 'notes'));

    let workspaceTree: WorkspaceTreeCaptureResult | undefined;
    if (workspacePath) {
      workspaceTree = await captureWorkspaceTree({
        workspacePath,
        backupDir,
        excludePaths: [
          options.backupRootDir,
          ...(options.mirrorDir?.trim() ? [options.mirrorDir.trim()] : []),
          ...(options.workspaceExcludePaths ?? []),
          ...(options.workspaceProtectedPaths ?? []),
        ],
        now,
      });
    }

    let systemConfig: SystemConfigSnapshotCaptureResult | undefined;
    const systemDataDir = options.systemDataDir?.trim();
    if (systemDataDir) {
      systemConfig = await captureSystemConfigSnapshot({
        systemDataDir,
        backupDir,
        now,
      });
    }

    const kubernetesHelm = options.kubernetesHelm
      ? await captureKubernetesHelmSnapshot({
        config: options.kubernetesHelm,
        backupDir,
        now,
      })
      : undefined;
    let fleetArtifactIdentitySha256: string | undefined;
    if (options.fleetArtifactIdentity) {
      const identityPath = join(backupDir, FLEET_ARTIFACT_IDENTITY_NAME);
      writeJsonAtomic(identityPath, options.fleetArtifactIdentity);
      fleetArtifactIdentitySha256 = createHash('sha256').update(readFileSync(identityPath)).digest('hex');
    }
    const backupContents = createBackupContentsManifest({
      backupDir,
      kubernetesHelmRecovery: Boolean(kubernetesHelm),
      ...(fleetArtifactIdentitySha256 ? { fleetArtifactIdentitySha256 } : {}),
      ...(options.preCapturedPostgresDumpPath ? { sessionSnapshots } : {}),
      now,
    });

    const postgresDumpVerification = options.verifyRestore && postgresDumpPath
      ? await verifyPostgresDumpArchive(postgresDumpPath, options.postgres.pgRestoreBinary)
      : undefined;

    const postgresRestoreVerification = options.verifyRestore
      && postgresDumpPath
      && options.postgres.restoreVerifyDatabaseUrl
      ? await verifyPostgresDumpRestore({
        dumpPath: postgresDumpPath,
        scratchDatabaseUrl: options.postgres.restoreVerifyDatabaseUrl,
        sourceDatabaseUrl: options.postgres.databaseUrl,
        psqlBinary: options.postgres.psqlBinary,
        pgRestoreBinary: options.postgres.pgRestoreBinary,
      })
      : undefined;

    const companionTreeVerification = options.verifyRestore && companionTree
      ? await verifyCompanionTreeSnapshot(backupDir)
      : undefined;

    const workspaceTreeVerification = options.verifyRestore && workspaceTree
      ? await verifyWorkspaceTreeSnapshot(backupDir)
      : undefined;

    const systemConfigVerification = options.verifyRestore && systemConfig
      ? await verifySystemConfigSnapshot(backupDir)
      : undefined;

    const kubernetesHelmVerification = options.verifyRestore && kubernetesHelm
      ? await verifyKubernetesHelmSnapshot(backupDir)
      : undefined;
    const backupContentsVerification = options.verifyRestore
      ? await verifyBackupContentsManifest(backupDir)
      : undefined;

    const l0JournalVerification = options.verifyRestore && memoriesJournalBackupPath
      ? await verifyJsonlSnapshot(memoriesJournalBackupPath)
      : undefined;

    let encryptedBackup: EncryptedBackupPackageResult | undefined;
    if (options.encryption) {
      encryptedBackup = await encryptBackupDirectory({
        sourceDir: backupDir,
        outputDir: finalBackupDir,
        encryption: options.encryption,
        now,
      });
      await assertEncryptedBackupPackage(finalBackupDir);
    }

    // Apply tiered GFS retention (or fall back to flat count if tiering not configured).
    const maxRotating = options.maxRotatingBackups
      ?? options.retentionCount
      ?? 9;
    // Symmetric with the other tiers: an omitted daily count falls back to the
    // documented default rather than silently disabling the tier. Protection is
    // additive, so a defaulted daily tier only ever retains more, never prunes
    // a backup an explicit caller expected to keep.
    const maxDaily = options.maxDailyBackups ?? DEFAULT_BACKUP_DAILY_COUNT;
    const maxWeekly = options.maxWeeklyBackups ?? 2;
    const maxMonthly = options.maxMonthlyBackups ?? 1;

    const tieredRetention = await applyTieredRetention(options.backupRootDir, {
      maxRotatingBackups: maxRotating,
      maxDailyBackups: maxDaily,
      maxWeeklyBackups: maxWeekly,
      maxMonthlyBackups: maxMonthly,
    });

    // Mirror to secondary location if configured.
    const effectiveMirrorDir = options.mirrorDir?.trim();
    let mirrorDir: string | undefined;
    if (effectiveMirrorDir && existsSync(finalBackupDir)) {
      try {
        mkdirSync(effectiveMirrorDir, { recursive: true });
        await mirrorBackupToDir(finalBackupDir, effectiveMirrorDir);
        // Also sync pruned dirs: remove from mirror if they no longer exist locally.
        for (const pruned of tieredRetention.prunedBackupDirs) {
          const mirrorPruned = join(effectiveMirrorDir, basename(pruned));
          if (existsSync(mirrorPruned)) {
            rmSync(mirrorPruned, { recursive: true, force: true });
          }
        }
        mirrorDir = effectiveMirrorDir;
      } catch (mirrorErr) {
        log.warn('Backup mirror failed — local backup is intact', {
          mirrorDir: effectiveMirrorDir,
          error: String(mirrorErr),
        });
      }
    }

    return {
      backupDir: finalBackupDir,
      ...(options.encryption ? {} : { postgresDumpPath }),
      postgresDumpCaptured: Boolean(postgresDumpPath),
      sessionSnapshotDir: options.encryption ? finalBackupDir : sessionSnapshotDir,
      copiedSessionFiles: sessionSnapshots.map(member => member.name),
      prunedBackupDirs: tieredRetention.prunedBackupDirs,
      postgresDumpVerification,
      postgresRestoreVerification,
      companionTree,
      companionTreeVerification,
      workspaceTree,
      workspaceTreeVerification,
      systemConfig,
      systemConfigVerification,
      kubernetesHelm,
      kubernetesHelmVerification,
      backupContents,
      backupContentsVerification,
      l0JournalVerification,
      encryptedBackup,
      tieredRetention,
      mirrorDir,
    };
  } finally {
    if (stagingRootDir && existsSync(stagingRootDir)) await removeTree(stagingRootDir);
  }
}

export async function runFleetAuthConsistentBackupCycle(
  options: FleetAuthConsistentBackupCycleOptions,
): Promise<FleetAuthConsistentBackupCycleResult> {
  return await runFleetAuthConsistentBackupCycleImplementation(options, {
    formatTimestamp,
    mirrorBackup: mirrorBackupToDir,
    runFleetBackup: runFleetBackupCycle,
  });
}

export function registerScheduledFleetAuthBackupTask(
  options: RegisterScheduledFleetAuthBackupTaskOptions,
): void {
  registerScheduledFleetAuthBackupTaskImplementation(options, {
    taskId: SCHEDULED_BACKUP_TASK_ID,
    taskName: SCHEDULED_BACKUP_TASK_NAME,
    runDefaultCycle: runFleetAuthConsistentBackupCycle,
  });
}

export function registerScheduledBackupTask(
  options: RegisterScheduledBackupTaskOptions,
): void {
  if (!options.postgres) {
    throw new Error('Scheduled backups require Postgres dump configuration');
  }

  options.scheduler.register(
    {
      id: SCHEDULED_BACKUP_TASK_ID,
      name: SCHEDULED_BACKUP_TASK_NAME,
      type: 'every',
      intervalMs: options.config.intervalMs,
      handler: async () => {
        let result: BackupRunResult;
        try {
          result = await runBackupCycle({
            postgres: options.postgres,
            companionDataDir: options.companionDataDir,
            workspacePath: options.workspacePath,
            workspaceExcludePaths: options.workspaceExcludePaths,
            workspaceProtectedPaths: options.workspaceProtectedPaths,
            systemDataDir: options.systemDataDir,
            kubernetesHelm: options.kubernetesHelm,
            sessionsDir: options.sessionsDir,
            memoriesJournalPath: options.memoriesJournalPath,
            characterCardPath: options.characterCardPath,
            characterCardHistoryPath: options.characterCardHistoryPath,
            backupRootDir: options.config.rootDir,
            maxRotatingBackups: options.config.maxRotatingBackups,
            maxDailyBackups: options.config.maxDailyBackups,
            maxWeeklyBackups: options.config.maxWeeklyBackups,
            maxMonthlyBackups: options.config.maxMonthlyBackups,
            mirrorDir: options.config.mirrorDir,
            verifyRestore: options.config.verifyRestore,
            encryption: options.config.encryption,
          });
        } catch (error) {
          const observedAt = Date.now();
          const errorMessage = error instanceof Error ? error.message : String(error);
          log.error('Scheduled backup failed', {
            error: errorMessage,
          });
          recordBackupDiagnosticOutcome({
            status: 'failure',
            observedAt,
            taskId: SCHEDULED_BACKUP_TASK_ID,
            taskName: SCHEDULED_BACKUP_TASK_NAME,
            message: errorMessage,
          });
          await options.onBackupFailure?.(error);
          throw error;
        }

        recordBackupDiagnosticOutcome({
          status: 'success',
          taskId: SCHEDULED_BACKUP_TASK_ID,
          taskName: SCHEDULED_BACKUP_TASK_NAME,
          message: 'Scheduled backup completed',
          backupDir: result.backupDir,
          details: {
            postgresDumpCaptured: result.postgresDumpCaptured,
            copiedSessionFiles: result.copiedSessionFiles.length,
            prunedBackupDirs: result.prunedBackupDirs.length,
            mirrored: Boolean(result.mirrorDir),
            postgresRestoreVerified: Boolean(result.postgresRestoreVerification),
            kubernetesHelmRecovery: Boolean(result.kubernetesHelm),
            encrypted: Boolean(result.encryptedBackup),
          },
        });
        log.info('Scheduled backup completed', {
          backupDir: result.backupDir,
          postgresDumpCaptured: result.postgresDumpCaptured,
          copiedSessionFiles: result.copiedSessionFiles.length,
          prunedBackupDirs: result.prunedBackupDirs.length,
          dailySlots: result.tieredRetention?.dailyCount,
          weeklySlots: result.tieredRetention?.weeklyCount,
          monthlySlots: result.tieredRetention?.monthlyCount,
          mirrored: Boolean(result.mirrorDir),
          postgresDumpTocEntries: result.postgresDumpVerification?.tocEntryCount,
          postgresRestoreVerified: Boolean(result.postgresRestoreVerification),
          postgresRestoredTables: result.postgresRestoreVerification?.restoredTableCount,
          companionTreeFiles: result.companionTree?.fileCount,
          companionTreeBytes: result.companionTree?.totalBytes,
          companionTreeVerifiedFiles: result.companionTreeVerification?.verifiedFileCount,
          workspaceTreeFiles: result.workspaceTree?.fileCount,
          workspaceTreeBytes: result.workspaceTree?.totalBytes,
          workspaceTreeVerifiedFiles: result.workspaceTreeVerification?.verifiedFileCount,
          systemConfigFiles: result.systemConfig?.fileCount,
          systemConfigVerifiedFiles: result.systemConfigVerification?.verifiedFileCount,
          kubernetesHelmChartFiles: result.kubernetesHelm?.chart.fileCount,
          kubernetesHelmVerifiedFiles: result.kubernetesHelmVerification?.chart.verifiedFileCount,
          l0JournalLines: result.l0JournalVerification?.lineCount,
          encrypted: Boolean(result.encryptedBackup),
          encryptedBackupBytes: result.encryptedBackup?.encryptedSizeBytes,
        });
      },
      state: 'idle',
    },
    { skipFirstRun: options.skipFirstRun ?? true },
  );
}

// ---------------------------------------------------------------------------
// Multi-companion fleet backups (sprint 10, W2)
// ---------------------------------------------------------------------------
//
// Default = one companion, one backup. Each companion in a shared database is
// captured as its own self-contained slice (its companion tree + a schema-scoped
// `pg_dump --schema=<postgresSchema>`) so a single character can be lifted to
// another cluster on its own. Shared world data and system-owned config live in
// a SEPARATE `cluster` artifact — never inside a companion slice, so slices stay
// pure and portable.
//
// Group mode collapses the whole family into ONE artifact: a whole-database
// pg_dump (every companion schema + `shared`) plus the system tree plus every
// companion's files under the common companion-data parent.
//
// Destination-aware restore is implemented in fleet-restore.ts. It verifies
// every captured tree, refuses destination collisions, and restores the matching
// Postgres slice without combining companion, shared-cluster, or group scopes.

export const FLEET_BACKUP_MANIFEST_NAME = 'fleet-backup-manifest.json';
export const FLEET_BACKUP_MANIFEST_SCHEMA_VERSION = 1;
export const FLEET_COMPANIONS_DIR_NAME = 'companions';
export const FLEET_CLUSTER_DIR_NAME = 'cluster';
export const FLEET_GROUP_DIR_NAME = 'group';
export const DEFAULT_SHARED_WORLD_SCHEMA = 'shared';

interface FleetBackupManifest {
  schemaVersion: typeof FLEET_BACKUP_MANIFEST_SCHEMA_VERSION;
  capturedAt: string;
  mode: 'per-companion' | 'group';
  overallStatus: 'success' | 'failure';
  sharedSchema?: string;
  units: FleetBackupUnitOutcome[];
  /** Human/tooling-readable layout + restore mapping consumed by fleet-restore.ts. */
  layout: Record<string, string>;
}

function fleetLayoutDoc(mode: 'per-companion' | 'group'): Record<string, string> {
  if (mode === 'group') {
    return {
      mode: 'group',
      artifact: `${FLEET_GROUP_DIR_NAME}/<timestamp>/`,
      database: 'whole-database pg_dump (custom format) covering every companion schema and the shared schema',
      systemConfig: 'system-config/ + manifest — system-data owner files',
      helmRecovery: 'helm-recovery/ + manifest when running under Helm — content-bound recovery chart and non-secret release/workload-image descriptor',
      companionTree: 'companion-tree/ — the whole companion-data parent, i.e. every companion\'s files',
      workspaces: 'workspace-tree/ — the whole fleet workspaces parent (personal slices plus governed shared artifacts)',
      restore: 'pg_restore the whole-database dump into a fresh cluster; unpack companion-tree into companion-data and system-config into system-data',
    };
  }
  return {
    mode: 'per-companion',
    companionArtifact: `${FLEET_COMPANIONS_DIR_NAME}/<companionId>/<timestamp>/`,
    companionDatabase: 'database/<db>.<schema>.dump — pg_dump --schema=<postgresSchema> (pure companion slice, restorable into any cluster)',
    companionTree: 'companion-tree/ + manifest (with the memory journal), sessions/, companion/ (character card) — this companion\'s files only',
    companionWorkspace: 'workspace-tree/ + manifest — exactly this companion\'s Personal Workspace',
    clusterArtifact: `${FLEET_CLUSTER_DIR_NAME}/<timestamp>/`,
    clusterDatabase: 'database/<db>.<sharedSchema>.dump — pg_dump --schema=<sharedSchema> (shared world data)',
    clusterSystemConfig: 'system-config/ + manifest — system-data owner files',
    clusterSharedWorkspace: 'workspace-tree/ + manifest — governed Shared Companion Workspace only',
    clusterHelmRecovery: 'helm-recovery/ + authenticated contents marker when running under Helm — stored only in the cluster artifact, never companion slices',
    restore: 'restore a companion slice by pg_restore of its schema dump into a target cluster + unpacking companion-tree into companion-data/<companionId>; restore shared+system from the cluster artifact',
  };
}

/**
 * Run a fleet-wide backup cycle.
 *
 * Per-companion mode (default) produces N companion slices + 1 cluster artifact
 * = N+1 artifacts. Group mode produces a single whole-database family artifact.
 *
 * Fail-closed: every unit is attempted, its outcome recorded in the fleet
 * manifest, and if ANY unit failed the manifest is written first and then
 * {@link FleetBackupPartialFailureError} is thrown — a partial set can never be
 * mistaken for a full success.
 */
export async function runFleetBackupCycle(
  options: FleetBackupRunOptions,
): Promise<FleetBackupRunResult> {
  if (options.companions.length === 0) {
    throw new Error(
      'Fleet backup requires at least one companion — refusing to run an empty fleet backup',
    );
  }

  const now = options.now ?? (() => Date.now());
  const sharedSchema = options.sharedSchema?.trim() || DEFAULT_SHARED_WORLD_SCHEMA;
  const mode: 'per-companion' | 'group' = options.groupMode ? 'group' : 'per-companion';
  const consistentSnapshotDumpPaths = options.consistentSnapshotDumpPaths;
  if (consistentSnapshotDumpPaths && mode === 'group') {
    throw new Error(
      'Fleet-auth same-snapshot recovery requires schema-scoped per-companion mode; refusing a whole-database fallback',
    );
  }
  if (consistentSnapshotDumpPaths) {
    const expectedSchemas = [
      ...options.companions.map(companion => assertValidPostgresSchemaName(companion.postgresSchema)),
      assertValidPostgresSchemaName(sharedSchema),
    ].sort();
    const suppliedSchemas = Object.keys(consistentSnapshotDumpPaths).sort();
    if (JSON.stringify(expectedSchemas) !== JSON.stringify(suppliedSchemas)) {
      throw new Error(
        `Fleet-auth same-snapshot dump coverage mismatch: expected [${expectedSchemas.join(', ')}], `
        + `received [${suppliedSchemas.join(', ')}]`,
      );
    }
  }

  const retentionFields = {
    ...(options.maxRotatingBackups !== undefined ? { maxRotatingBackups: options.maxRotatingBackups } : {}),
    ...(options.maxDailyBackups !== undefined ? { maxDailyBackups: options.maxDailyBackups } : {}),
    ...(options.maxWeeklyBackups !== undefined ? { maxWeeklyBackups: options.maxWeeklyBackups } : {}),
    ...(options.maxMonthlyBackups !== undefined ? { maxMonthlyBackups: options.maxMonthlyBackups } : {}),
    ...(!consistentSnapshotDumpPaths && options.mirrorDir !== undefined
      ? { mirrorDir: options.mirrorDir }
      : {}),
    ...(!consistentSnapshotDumpPaths && options.verifyRestore !== undefined
      ? { verifyRestore: options.verifyRestore }
      : {}),
    ...(!consistentSnapshotDumpPaths && options.encryption !== undefined
      ? { encryption: options.encryption }
      : {}),
    now,
  };

  const basePostgres: BackupPostgresOptions = {
    databaseUrl: options.postgres.databaseUrl,
    ...(options.postgres.pgDumpBinary !== undefined ? { pgDumpBinary: options.postgres.pgDumpBinary } : {}),
    ...(options.postgres.pgRestoreBinary !== undefined ? { pgRestoreBinary: options.postgres.pgRestoreBinary } : {}),
    ...(options.postgres.psqlBinary !== undefined ? { psqlBinary: options.postgres.psqlBinary } : {}),
  };

  const outcomes: FleetBackupUnitOutcome[] = [];
  const results: BackupRunResult[] = [];

  const runUnit = async (
    descriptor: {
      kind: FleetBackupUnitKind;
      companionId?: string;
      postgresSchema?: string;
      postgresSchemas?: string[];
    },
    runOptions: BackupRunOptions,
  ): Promise<void> => {
    try {
      const result = await runBackupCycle({
        ...runOptions,
        fleetArtifactIdentity: {
          schemaVersion: 1,
          kind: descriptor.kind,
          ...(descriptor.companionId ? { companionId: descriptor.companionId } : {}),
          ...(descriptor.postgresSchema ? { postgresSchema: descriptor.postgresSchema } : {}),
          ...(descriptor.postgresSchemas ? { postgresSchemas: descriptor.postgresSchemas } : {}),
        },
      });
      results.push(result);
      outcomes.push({
        kind: descriptor.kind,
        ...(descriptor.companionId ? { companionId: descriptor.companionId } : {}),
        ...(descriptor.postgresSchema ? { postgresSchema: descriptor.postgresSchema } : {}),
        ...(descriptor.postgresSchemas ? { postgresSchemas: descriptor.postgresSchemas } : {}),
        status: 'success',
        artifactDir: relative(options.backupRootDir, result.backupDir),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error('Fleet backup unit failed', {
        kind: descriptor.kind,
        companionId: descriptor.companionId,
        postgresSchema: descriptor.postgresSchema,
        error: message,
      });
      outcomes.push({
        kind: descriptor.kind,
        ...(descriptor.companionId ? { companionId: descriptor.companionId } : {}),
        ...(descriptor.postgresSchema ? { postgresSchema: descriptor.postgresSchema } : {}),
        ...(descriptor.postgresSchemas ? { postgresSchemas: descriptor.postgresSchemas } : {}),
        status: 'failure',
        error: message,
      });
    }
  };

  // Cluster/group artifacts have no first-class session snapshot; point the
  // (mandatory) sessionsDir at a path that does not exist so nothing is copied.
  const noSessionsDir = join(options.systemDataDir, '.fleet-backup-no-sessions');

  if (mode === 'group') {
    const groupCompanionDataDir = options.groupCompanionDataDir?.trim();
    if (!groupCompanionDataDir) {
      throw new Error(
        'Group backup mode requires groupCompanionDataDir (the common companion-data parent root)',
      );
    }
    const groupWorkspacesRoot = options.groupWorkspacesRoot?.trim();
    if (!groupWorkspacesRoot) {
      throw new Error('Group backup mode requires groupWorkspacesRoot');
    }
    await runUnit(
      {
        kind: 'group',
        postgresSchemas: [
          ...new Set([
            ...options.companions.map(companion => assertValidPostgresSchemaName(companion.postgresSchema)),
            assertValidPostgresSchemaName(sharedSchema),
          ]),
        ].sort(),
      },
      {
        postgres: basePostgres,
        companionDataDir: groupCompanionDataDir,
        systemDataDir: options.systemDataDir,
        workspacePath: groupWorkspacesRoot,
        workspaceProtectedPaths: [groupCompanionDataDir, options.systemDataDir],
        ...(options.kubernetesHelm ? { kubernetesHelm: options.kubernetesHelm } : {}),
        sessionsDir: noSessionsDir,
        backupRootDir: join(options.backupRootDir, FLEET_GROUP_DIR_NAME),
        ...retentionFields,
      },
    );
  } else {
    for (const companion of options.companions) {
      await runUnit(
        { kind: 'companion', companionId: companion.companionId, postgresSchema: companion.postgresSchema },
        {
          postgres: {
            ...basePostgres,
            schema: companion.postgresSchema,
            ...(options.postgres.restoreVerifyDatabaseUrl !== undefined
              ? { restoreVerifyDatabaseUrl: options.postgres.restoreVerifyDatabaseUrl }
              : {}),
          },
          ...(consistentSnapshotDumpPaths
            ? { preCapturedPostgresDumpPath: consistentSnapshotDumpPaths[companion.postgresSchema] }
            : {}),
          companionDataDir: companion.companionDataDir,
          sessionsDir: companion.sessionsDir,
          workspacePath: companion.personalWorkspacePath,
          workspaceProtectedPaths: [
            options.systemDataDir,
            options.sharedWorkspacePath,
            ...options.companions.map(unit => unit.companionDataDir),
            ...options.companions
              .filter(unit => unit.companionId !== companion.companionId)
              .map(unit => unit.personalWorkspacePath),
          ],
          ...(companion.characterCardPath ? { characterCardPath: companion.characterCardPath } : {}),
          ...(companion.characterCardHistoryPath ? { characterCardHistoryPath: companion.characterCardHistoryPath } : {}),
          ...(companion.memoriesJournalPath ? { memoriesJournalPath: companion.memoriesJournalPath } : {}),
          backupRootDir: join(options.backupRootDir, FLEET_COMPANIONS_DIR_NAME, companion.companionId),
          ...retentionFields,
        },
      );
    }

    // Cluster artifact: shared world schema dump + system-owned config tree.
    // Deliberately no companionDataDir and no restoreVerifyDatabaseUrl (the
    // shared schema carries no companion critical tables to assert on).
    await runUnit(
      { kind: 'cluster', postgresSchema: sharedSchema },
      {
        postgres: { ...basePostgres, schema: sharedSchema },
        ...(consistentSnapshotDumpPaths
          ? { preCapturedPostgresDumpPath: consistentSnapshotDumpPaths[sharedSchema] }
          : {}),
        systemDataDir: options.systemDataDir,
        workspacePath: options.sharedWorkspacePath,
        workspaceProtectedPaths: [
          options.systemDataDir,
          ...options.companions.map(unit => unit.companionDataDir),
          ...options.companions.map(unit => unit.personalWorkspacePath),
        ],
        ...(options.kubernetesHelm ? { kubernetesHelm: options.kubernetesHelm } : {}),
        sessionsDir: noSessionsDir,
        backupRootDir: join(options.backupRootDir, FLEET_CLUSTER_DIR_NAME),
        ...retentionFields,
      },
    );
  }

  const overallStatus: 'success' | 'failure' = outcomes.some(unit => unit.status === 'failure')
    ? 'failure'
    : 'success';

  const manifest: FleetBackupManifest = {
    schemaVersion: FLEET_BACKUP_MANIFEST_SCHEMA_VERSION,
    capturedAt: new Date(now()).toISOString(),
    mode,
    overallStatus,
    ...(mode === 'per-companion' ? { sharedSchema } : {}),
    units: outcomes,
    layout: fleetLayoutDoc(mode),
  };
  mkdirSync(options.backupRootDir, { recursive: true });
  const fleetManifestPath = join(options.backupRootDir, FLEET_BACKUP_MANIFEST_NAME);
  writeJsonAtomic(fleetManifestPath, manifest);

  if (overallStatus === 'failure') {
    throw new FleetBackupPartialFailureError(fleetManifestPath, outcomes);
  }

  return {
    mode,
    backupRootDir: options.backupRootDir,
    fleetManifestPath,
    overallStatus,
    units: outcomes,
    results,
  };
}
