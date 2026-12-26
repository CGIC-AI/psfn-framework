import { describe, expect, it, vi } from 'vitest';
import { Scheduler } from '../../core/scheduler/scheduler.js';
import { BackupMirrorError } from '../../persistence/backups/backup-mirror.js';
import type { BackupRuntimeConfig } from '../../persistence/backups/config.js';
import {
  registerScheduledBackupTask,
  SCHEDULED_BACKUP_TASK_ID,
} from '../../persistence/backups/service.js';
import type { RuntimePathSnapshot } from '../../persistence/layout.js';
import { EventBus } from '../../shared/event-bus.js';
import type { FleetAuthVerifierConfig } from '../../system/config/fleet-auth-config.js';
import { registerAgentDatabaseBackupLane } from './scheduler-runtime.js';

vi.mock('../../persistence/backups/service.js', async (importOriginal) => {
  const service = await importOriginal<typeof import('../../persistence/backups/service.js')>();
  return { ...service, registerScheduledBackupTask: vi.fn(service.registerScheduledBackupTask) };
});

const BACKUP_CONFIG: BackupRuntimeConfig = {
  intervalMs: 60_000,
  maxRotatingBackups: 9,
  maxWeeklyBackups: 2,
  maxMonthlyBackups: 1,
  rootDir: '/runtime/backups',
  mirrorDir: '',
  verifyRestore: false,
  groupMode: false,
  encryption: {
    mode: 'required',
    keyRef: { kind: 'env', envName: 'PSFN_BACKUP_TEST_KEY' },
    passphrase: 'test-backup-secret',
  },
};

const PATH_SNAPSHOT: RuntimePathSnapshot = {
  dataDir: '/runtime',
  systemDataDir: '/runtime/system-data',
  companionDataDir: '/runtime/companion-data',
  workspacePath: '/runtime/workspace',
  workspaceRoot: '/runtime/workspace',
  runtimePathLayout: {
    mode: 'production',
    runtimeRoot: '/runtime',
    systemDataDir: '/runtime/system-data',
    companionDataDir: '/runtime/companion-data',
    workspacePath: '/runtime/workspace',
    logsDir: '/runtime/logs',
    tempDir: '/runtime/tmp',
    backupsDir: '/runtime/backups',
  },
};

const VERIFIER: FleetAuthVerifierConfig = {
  kind: 'verifier',
  enabled: true,
  canonicalOrigin: 'https://auth.example.test',
  requestCapabilities: { issuer: 'psfn-fleet-auth', maxTtlSeconds: 30, keys: [] },
  hubDeviceAssertions: {
    issuer: 'psfn-satellite-hub', audience: 'https://fleet.example.test',
    maxTtlSeconds: 60, clockSkewSeconds: 2, keys: [],
  },
};

function buildScheduler(
  fleetAuthVerifier?: FleetAuthVerifierConfig,
  eventBus = new EventBus(),
): Scheduler {
  const scheduler = new Scheduler(eventBus);
  const config = {
    characterCardPath: '/runtime/companion-data/character.json',
    postgresDatabaseUrl: 'postgresql://companion:secret@127.0.0.1:5432/app',
    ...(fleetAuthVerifier ? { fleetAuthVerifier } : {}),
  };
  registerAgentDatabaseBackupLane({
    scheduler,
    eventBus,
    config,
    backupConfig: BACKUP_CONFIG,
    mirrorBudgetMs: 60_000,
    pathSnapshot: PATH_SNAPSHOT,
    env: {},
  });
  return scheduler;
}

describe('fleet-auth agent backup-lane handoff', () => {
  it('registers no database backup task when the verifier projection is present', () => {
    const scheduler = buildScheduler(VERIFIER);

    expect(scheduler.getTask(SCHEDULED_BACKUP_TASK_ID)).toBeUndefined();
  });

  it('preserves the single-companion database backup task when fleet auth is off', () => {
    const scheduler = buildScheduler();

    expect(scheduler.getTask(SCHEDULED_BACKUP_TASK_ID)).toMatchObject({
      id: SCHEDULED_BACKUP_TASK_ID,
      type: 'every',
      intervalMs: BACKUP_CONFIG.intervalMs,
    });
  });

  it('tells a backup without its mirror copy apart from a failed backup', async () => {
    const eventBus = new EventBus();
    const failures: unknown[] = [];
    eventBus.on('backup.failed', ({ error, mirrorOnly }) => { failures.push({ error, mirrorOnly }); });
    buildScheduler(undefined, eventBus);
    const [lane] = vi.mocked(registerScheduledBackupTask).mock.lastCall!;
    expect(lane.mirrorBudgetMs).toBe(60_000);

    await lane.onBackupFailure?.(new Error('pg_dump exited 1'));
    await lane.onBackupFailure?.(new BackupMirrorError('no space left on device'));

    expect(failures).toEqual([
      { error: 'pg_dump exited 1', mirrorOnly: false },
      { error: 'no space left on device', mirrorOnly: true },
    ]);
  });
});
