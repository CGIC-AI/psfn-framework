import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Scheduler } from '../../core/scheduler/scheduler.js';
import {
  buildRuntimeDiagnosticsSnapshot,
  resetRuntimeDiagnosticsForTests,
} from '../../shared/diagnostics/runtime-diagnostics.js';
import { EventBus } from '../../shared/event-bus.js';
import { plantFifo } from '../../test-support/planted-fifo.js';
import { BackupMirrorError, copyBackupsToMirror } from './backup-mirror.js';
import type { BackupRuntimeConfig } from './config.js';
import {
  FleetBackupPartialFailureError,
  type BackupRunResult,
  type FleetBackupRunOptions,
  type FleetBackupRunResult,
} from './fleet-backup-contracts.js';
import { registerScheduledFleetBackupTask } from './fleet-scheduler.js';
import {
  registerScheduledFleetAuthBackupTask,
  type FleetAuthConsistentBackupCycleOptions,
} from './service.js';

/** How many processes were started, and what takes the place of the next ones. */
const processes = vi.hoisted((): { started: number; standIn?: ChildProcess } => ({ started: 0 }));
vi.mock('node:child_process', async (importOriginal) => {
  const childProcess = await importOriginal<typeof import('node:child_process')>();
  return {
    ...childProcess,
    spawn: (...args: Parameters<typeof childProcess.spawn>): ChildProcess => {
      processes.started += 1;
      return processes.standIn ?? childProcess.spawn(...args);
    },
  };
});

const BUDGET_MS = 60_000;
const OLDEST = '20261221T030000000Z';
const OLD = '20261223T030000000Z';
const NEW = '20261225T030000000Z';

let root: string;
let backupRootDir: string;
let mirrorDir: string;

/** A process that hangs in the kernel: no signal ends it. */
function hangingProcess(): ChildProcess & { kill: ReturnType<typeof vi.fn> } {
  const standIn = Object.assign(new EventEmitter(), {
    pid: process.pid,
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
    unref: vi.fn(),
  }) as unknown as ChildProcess & { kill: ReturnType<typeof vi.fn> };
  processes.standIn = standIn;
  return standIn;
}

function writeBackup(parentDir: string, name: string): string {
  const backupDir = join(parentDir, name);
  mkdirSync(join(backupDir, 'parts'), { recursive: true });
  writeFileSync(join(backupDir, 'package.enc'), `package of ${name}\n`, { mode: 0o600 });
  writeFileSync(join(backupDir, 'parts', 'manifest.json'), `manifest of ${name}\n`, { mode: 0o640 });
  return backupDir;
}

/** Every file below a folder with its rights and content. */
function filesOf(directory: string): Record<string, string> {
  return Object.fromEntries(readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
    .map(path => [
      path.slice(directory.length + 1),
      `${(statSync(path).mode & 0o777).toString(8)} ${readFileSync(path, 'utf8')}`,
    ]));
}

beforeEach(() => {
  resetRuntimeDiagnosticsForTests();
  root = mkdtempSync(join(tmpdir(), 'psfn-backup-mirror-'));
  backupRootDir = join(root, 'backups');
  mirrorDir = join(root, 'elsewhere', 'mirror');
  processes.started = 0;
});

afterEach(() => {
  // The module holds on to a process until that one has said that it ended.
  processes.standIn?.emit('exit', null, 'SIGKILL');
  processes.standIn = undefined;
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe('copyBackupsToMirror', () => {
  it('copies a backup with its rights and removes there what retention has removed', async () => {
    const backupDir = writeBackup(backupRootDir, NEW);
    for (const name of [OLDEST, OLD]) writeBackup(mirrorDir, name);
    writeFileSync(join(mirrorDir, 'notes.txt'), 'of the owner\n');

    await copyBackupsToMirror({
      mirrorDir,
      // The first of the two never had a copy.
      backups: [{ backupDir, prunedBackupDirs: [join(backupRootDir, '20261220T030000000Z'), join(backupRootDir, OLDEST)] }],
      budgetMs: BUDGET_MS,
    });

    expect(readdirSync(mirrorDir).sort()).toEqual([OLD, NEW, 'notes.txt'].sort());
    expect(filesOf(join(mirrorDir, NEW))).toEqual(filesOf(backupDir));
    expect(filesOf(backupDir)).toEqual({
      'package.enc': `600 package of ${NEW}\n`,
      'parts/manifest.json': `640 manifest of ${NEW}\n`,
    });
  });

  it('leaves nothing of a copy that failed, and the older copies where they are', async () => {
    const backupDir = writeBackup(backupRootDir, NEW);
    // No copy can take a pipe, whichever file comes first.
    plantFifo(join(backupDir, 'pipe'));
    writeBackup(mirrorDir, OLD);

    await expect(copyBackupsToMirror({
      mirrorDir,
      backups: [{ backupDir, prunedBackupDirs: [join(backupRootDir, OLD)] }],
      budgetMs: BUDGET_MS,
    })).rejects.toThrow('pipe');

    expect(readdirSync(mirrorDir)).toEqual([OLD]);
  });

  it('copies the other backups of a run when one of them fails', async () => {
    const backups = [OLDEST, OLD, NEW].map(name => ({
      backupDir: writeBackup(backupRootDir, name),
      prunedBackupDirs: [],
    }));
    rmSync(backups[1].backupDir, { recursive: true });

    const copied = copyBackupsToMirror({ mirrorDir, backups, budgetMs: BUDGET_MS });

    await expect(copied).rejects.toThrow(OLD);
    await expect(copied).rejects.not.toThrow(NEW);
    expect(readdirSync(mirrorDir).sort()).toEqual([OLDEST, NEW]);
    expect(processes.started).toBe(1);
  });

  it('leaves the local backup alone where the mirror is the backup folder itself', async () => {
    const backupDir = writeBackup(backupRootDir, NEW);
    const files = filesOf(backupDir);

    await expect(copyBackupsToMirror({
      mirrorDir: backupRootDir,
      backups: [{ backupDir, prunedBackupDirs: [] }],
      budgetMs: BUDGET_MS,
    })).rejects.toThrow(NEW);

    expect(readdirSync(backupRootDir)).toEqual([NEW]);
    expect(filesOf(backupDir)).toEqual(files);
  });

  it('removes a copy that was stopped on its way, but none that may still be at work', async () => {
    const backupDir = writeBackup(backupRootDir, NEW);
    const stopped = writeBackup(mirrorDir, `.unfinished-${OLDEST}`);
    writeBackup(mirrorDir, `.unfinished-${OLD}`);
    const beforeItsTime = (Date.now() - 2 * BUDGET_MS) / 1_000;
    utimesSync(stopped, beforeItsTime, beforeItsTime);

    await copyBackupsToMirror({
      mirrorDir,
      backups: [{ backupDir, prunedBackupDirs: [] }],
      budgetMs: BUDGET_MS,
    });

    expect(readdirSync(mirrorDir).sort()).toEqual([`.unfinished-${OLD}`, NEW]);
  });

  it('says why a mirror takes nothing', async () => {
    const backups = [{ backupDir: writeBackup(backupRootDir, NEW), prunedBackupDirs: [] }];
    writeFileSync(join(root, 'file'), '');
    await expect(copyBackupsToMirror({ mirrorDir: join(root, 'file', 'mirror'), backups, budgetMs: BUDGET_MS }))
      .rejects.toThrow(/^ENOTDIR: not a directory, mkdir '[^']*mirror'$/u);
  });

  const asNonRoot = process.getuid?.() === 0 ? it.skip : it;
  asNonRoot('says that a mirror is not writable', async () => {
    const backups = [{ backupDir: writeBackup(backupRootDir, NEW), prunedBackupDirs: [] }];
    mkdirSync(mirrorDir, { recursive: true });
    chmodSync(mirrorDir, 0o555);
    await expect(copyBackupsToMirror({ mirrorDir, backups, budgetMs: BUDGET_MS }))
      .rejects.toThrow(/^EACCES: permission denied, mkdir/u);
    chmodSync(mirrorDir, 0o755);
  });

  it('gives up a process that nothing ends, and starts no second one beside it', async () => {
    vi.useFakeTimers();
    const backups = [{ backupDir: writeBackup(backupRootDir, NEW), prunedBackupDirs: [] }];
    const hanging = hangingProcess();
    const given = expect(copyBackupsToMirror({ mirrorDir, backups, budgetMs: BUDGET_MS }))
      .rejects.toThrow(`${NEW} not copied within 60 seconds`);
    await vi.advanceTimersByTimeAsync(BUDGET_MS - 1);
    expect(hanging.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await given;
    expect(hanging.kill).toHaveBeenCalledWith('SIGKILL');
    // Neither the process nor its pipe may keep this one from ending.
    expect(hanging.unref).toHaveBeenCalledOnce();
    expect(hanging.stderr?.destroyed).toBe(true);

    await expect(copyBackupsToMirror({ mirrorDir, backups, budgetMs: BUDGET_MS }))
      .rejects.toThrow('the process of an earlier copy has not ended yet');
    expect(processes.started).toBe(1);

    hanging.emit('exit', null, 'SIGKILL');
    processes.standIn = undefined;
    vi.useRealTimers();
    await copyBackupsToMirror({ mirrorDir, backups, budgetMs: BUDGET_MS });
    expect(readdirSync(mirrorDir)).toEqual([NEW]);
  });

  it('ends its process together with this one', async () => {
    const listeners = process.listeners('exit');
    const hanging = hangingProcess();
    const copied = copyBackupsToMirror({
      mirrorDir,
      backups: [{ backupDir: writeBackup(backupRootDir, NEW), prunedBackupDirs: [] }],
      budgetMs: BUDGET_MS,
    });
    const [atExit, ...others] = process.listeners('exit').filter(listener => !listeners.includes(listener));
    expect(others).toEqual([]);
    atExit(0);
    expect(hanging.kill).toHaveBeenCalledWith('SIGKILL');

    hanging.emit('exit', 0, null);
    hanging.emit('close', 0, null);
    await copied;
    expect(process.listeners('exit')).toEqual(listeners);
  });

  it('is not blocked by a process that could not be started', async () => {
    const backups = [{ backupDir: writeBackup(backupRootDir, NEW), prunedBackupDirs: [] }];
    // As Node reports it when there are no more file handles: without a pipe.
    processes.standIn = Object.assign(new EventEmitter(), {
      kill: () => false,
      unref: () => undefined,
    }) as unknown as ChildProcess;
    const copied = copyBackupsToMirror({ mirrorDir, backups, budgetMs: BUDGET_MS });
    processes.standIn.emit('error', new Error('spawn EMFILE'));
    await expect(copied).rejects.toThrow('spawn EMFILE');

    processes.standIn = undefined;
    await copyBackupsToMirror({ mirrorDir, backups, budgetMs: BUDGET_MS });
    expect(readdirSync(mirrorDir)).toEqual([NEW]);
  });
});

describe('the scheduled lanes', () => {
  const config = (): BackupRuntimeConfig => ({
    intervalMs: 12 * 60 * BUDGET_MS,
    maxRotatingBackups: 9,
    maxDailyBackups: 0,
    maxWeeklyBackups: 0,
    maxMonthlyBackups: 0,
    rootDir: backupRootDir,
    mirrorDir,
    verifyRestore: false,
    groupMode: false,
    encryption: {
      mode: 'required',
      keyRef: { kind: 'env', envName: 'PSFN_BACKUP_TEST_KEY' },
      passphrase: 'test-backup-secret',
    },
  });

  function armGatewayLane(onBackupFailure: (error: unknown) => Promise<void>): Scheduler {
    const scheduler = new Scheduler(new EventBus());
    mkdirSync(backupRootDir, { recursive: true });
    registerScheduledFleetAuthBackupTask({
      scheduler,
      cycleOptions: { backupRootDir } as FleetAuthConsistentBackupCycleOptions,
      config: config(),
      mirrorBudgetMs: BUDGET_MS,
      onBackupFailure,
      runCycle: async () => ({
        backupDir: writeBackup(backupRootDir, NEW),
        manifestVerified: true,
        encrypted: true,
        prunedBackupDirs: [],
        recoveryUnitCount: 2,
        familyRestoreVerified: true,
      }),
    });
    return scheduler;
  }

  it('end with the local backup while its copy hangs, and tell once that only the copy failed', async () => {
    vi.useFakeTimers();
    hangingProcess();
    const onBackupFailure = vi.fn(async () => undefined);
    const scheduler = armGatewayLane(onBackupFailure);

    await scheduler.tick();
    await scheduler.stop();
    expect(processes.started).toBe(1);
    expect(onBackupFailure).not.toHaveBeenCalled();
    expect(buildRuntimeDiagnosticsSnapshot({ includeFileLogs: false }).backup)
      .toMatchObject({ counts: { success: 1, failure: 0 }, lastSuccess: { backupId: NEW } });

    await vi.advanceTimersByTimeAsync(10 * BUDGET_MS);
    expect(onBackupFailure).toHaveBeenCalledOnce();
    expect(onBackupFailure).toHaveBeenCalledWith(new BackupMirrorError(`${NEW} not copied within 60 seconds`));
    expect(buildRuntimeDiagnosticsSnapshot({ includeFileLogs: false }).backup).toMatchObject({
      counts: { success: 1, failure: 1 },
      lastFailure: {
        message: `Local backup complete, copy on the mirror failed: ${NEW} not copied within 60 seconds`,
      },
    });
    expect(readdirSync(backupRootDir)).toContain(NEW);
  });

  it('survive a report that fails, because nobody else would catch it', async () => {
    writeFileSync(join(root, 'elsewhere'), 'no folder\n');
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const onBackupFailure = vi.fn(async () => { throw new Error('the notifier is gone'); });
      await armGatewayLane(onBackupFailure).tick();
      await vi.waitFor(() => expect(onBackupFailure).toHaveBeenCalledOnce(), { timeout: 20_000 });
      await new Promise(resolve => { setImmediate(resolve); });
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  }, 30_000);

  function armFleetLane(
    runFleetBackup: () => Promise<FleetBackupRunResult>,
    onBackupFailure: (error: unknown) => void,
  ): Scheduler {
    const scheduler = new Scheduler(new EventBus());
    registerScheduledFleetBackupTask({
      scheduler,
      fleetOptions: {} as FleetBackupRunOptions,
      config: config(),
      mirrorBudgetMs: BUDGET_MS,
      skipFirstRun: false,
      onBackupFailure,
      runFleetBackup,
    });
    return scheduler;
  }

  const unitResults = (...names: string[]): BackupRunResult[] => names.map((name, index) => ({
    backupDir: writeBackup(join(backupRootDir, 'companions', `${index}`), name),
    prunedBackupDirs: [],
  } as unknown as BackupRunResult));

  it('copy all backups of a fleet with one process and report them with one message', async () => {
    const results = unitResults(OLDEST, OLD, NEW);
    for (const { backupDir } of results.slice(1)) rmSync(backupDir, { recursive: true });
    const onBackupFailure = vi.fn();
    await armFleetLane(async () => ({
      mode: 'per-companion',
      backupRootDir,
      fleetManifestPath: join(backupRootDir, 'fleet-backup-manifest.json'),
      overallStatus: 'success',
      units: [],
      results,
    }), onBackupFailure).tick();

    await vi.waitFor(() => expect(onBackupFailure).toHaveBeenCalledOnce(), { timeout: 20_000 });
    const [[failure]] = onBackupFailure.mock.calls as [[Error]];
    expect(failure).toBeInstanceOf(BackupMirrorError);
    expect(failure.message).toContain(OLD);
    expect(failure.message).toContain(NEW);
    expect(readdirSync(mirrorDir)).toEqual([OLDEST]);
    expect(processes.started).toBe(1);
  }, 30_000);

  it('copy the backups that are complete when another one of the fleet failed', async () => {
    const failure = new FleetBackupPartialFailureError(
      join(backupRootDir, 'fleet-backup-manifest.json'),
      [{ kind: 'companion', status: 'failure', error: 'pg_dump exited 1' }],
      unitResults(NEW),
    );
    const onBackupFailure = vi.fn();
    await armFleetLane(async () => { throw failure; }, onBackupFailure).tick();

    await vi.waitFor(() => expect(readdirSync(mirrorDir)).toEqual([NEW]), { timeout: 20_000 });
    expect(onBackupFailure.mock.calls).toEqual([[failure]]);
  }, 30_000);
});
