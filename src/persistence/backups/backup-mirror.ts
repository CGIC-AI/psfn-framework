import { spawn, type ChildProcess } from 'node:child_process';
import { basename } from 'node:path';
import { recordBackupDiagnosticOutcome } from '../../shared/diagnostics/runtime-diagnostics.js';
import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';

const log = createComponentLogger('BackupMirror');

/** A complete local backup, and the older ones that retention has removed after it. */
export interface CompletedBackup {
  backupDir: string;
  prunedBackupDirs: readonly string[];
}

export interface MirrorCopyOptions {
  mirrorDir: string;
  backups: readonly CompletedBackup[];
  /** A copy that takes longer is given up. */
  budgetMs: number;
}

export interface ScheduledMirrorCopyOptions extends MirrorCopyOptions {
  taskId: string;
  taskName: string;
  onBackupFailure?: (error: unknown) => Promise<void> | void;
}

/** The backup itself is complete, only its copy on the mirror failed. */
export class BackupMirrorError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'BackupMirrorError';
  }
}

// Whatever is not whole on the mirror is called `.unfinished-…`: a new backup
// until its last file has arrived, an old one as soon as its removal begins.
const MIRROR_COPY_SOURCE = String.raw`
  import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
  import { cp } from 'node:fs/promises';
  import { basename, join } from 'node:path';
  const { mirrorDir, backups, budgetMs } = JSON.parse(process.argv[1]);
  const unfinished = '.unfinished-';
  const failures = [];
  const attempt = async work => {
    try {
      await work();
      return true;
    } catch (error) {
      failures.push(error.message);
      return false;
    }
  };
  const remove = name => rmSync(join(mirrorDir, name), { recursive: true, force: true });

  await attempt(async () => {
    mkdirSync(mirrorDir, { recursive: true });
    for (const name of readdirSync(mirrorDir)) {
      if (!name.startsWith(unfinished)) continue;
      // No copy takes that long, so this one was stopped on its way.
      const entry = lstatSync(join(mirrorDir, name), { throwIfNoEntry: false });
      if (entry?.mtimeMs < Date.now() - budgetMs) await attempt(() => remove(name));
    }
    for (const { backupDir, prunedNames } of backups) {
      const name = basename(backupDir);
      const copied = await attempt(async () => {
        mkdirSync(join(mirrorDir, unfinished + name));
        await cp(backupDir, join(mirrorDir, unfinished + name), { recursive: true });
        renameSync(join(mirrorDir, unfinished + name), join(mirrorDir, name));
      });
      if (!copied) {
        await attempt(() => remove(unfinished + name));
        continue;
      }
      for (const pruned of prunedNames) {
        await attempt(() => {
          if (!lstatSync(join(mirrorDir, pruned), { throwIfNoEntry: false })) return;
          renameSync(join(mirrorDir, pruned), join(mirrorDir, unfinished + pruned));
          remove(unfinished + pruned);
        });
      }
    }
  });
  if (failures.length > 0) {
    console.error(failures.join('; '));
    process.exitCode = 1;
  }
`;

/** The process of the last copy until it is gone, which may be long after it was killed. */
let copyingProcess: ChildProcess | undefined;

function namesOf(backups: readonly CompletedBackup[]): string {
  return backups.map(({ backupDir }) => basename(backupDir)).join(', ');
}

/**
 * Copies complete backups to the mirror and removes there what retention has
 * removed. The mirror may be a network mount, and a storage that does not
 * answer holds whoever asks it, beyond any signal. So nobody but a process of
 * its own touches the mirror, and nobody waits for that process to be gone.
 */
export async function copyBackupsToMirror(options: MirrorCopyOptions): Promise<void> {
  if (copyingProcess) {
    throw new Error(
      `${namesOf(options.backups)} not copied, because the process of an earlier copy has not ended yet`,
    );
  }
  const child: ChildProcess = spawn(process.execPath, [
    '--input-type=module',
    '--eval',
    MIRROR_COPY_SOURCE,
    '--',
    JSON.stringify({
      mirrorDir: options.mirrorDir,
      backups: options.backups.map(({ backupDir, prunedBackupDirs }) => ({
        backupDir,
        prunedNames: prunedBackupDirs.map(prunedDir => basename(prunedDir)),
      })),
      budgetMs: options.budgetMs,
    }),
  ], { env: {}, stdio: ['ignore', 'ignore', 'pipe'] });
  const stopWithThisProcess = (): void => {
    child.kill('SIGKILL');
    log.warn('Backup mirror copy cut short, because this process ends', {
      backups: namesOf(options.backups),
    });
  };
  if (child.pid !== undefined) {
    copyingProcess = child;
    process.once('exit', stopWithThisProcess);
    child.once('exit', () => {
      copyingProcess = undefined;
      process.off('exit', stopWithThisProcess);
    });
  }

  let budgetTimer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      let failure = '';
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { failure += chunk; });
      child.on('error', reject);
      child.on('close', (code, signal) => {
        if (code === 0) resolve();
        else reject(new Error(failure.trim() || `The copy to the mirror ended with ${signal ?? `code ${code}`}`));
      });
      budgetTimer = setTimeout(() => {
        reject(new Error(`${namesOf(options.backups)} not copied within ${options.budgetMs / 1_000} seconds`));
      }, options.budgetMs);
    });
  } catch (error) {
    child.kill('SIGKILL');
    child.stderr?.destroy();
    child.unref();
    throw error;
  } finally {
    clearTimeout(budgetTimer);
  }
}

/**
 * Brings the mirror up to date after a scheduled backup, if there is one. The
 * lane does not wait for it: the backup is complete without its copy, and a
 * scheduler that is to stop waits for its lanes.
 */
export function startMirrorCopy(options: ScheduledMirrorCopyOptions): void {
  const mirrorDir = options.mirrorDir.trim();
  if (!mirrorDir || options.backups.length === 0) return;

  const startedAt = Date.now();
  const reportFailure = async (error: unknown): Promise<void> => {
    const reason = toErrorMessage(error);
    log.error('Backup mirror copy failed, the local backup is complete', { mirrorDir, error: reason });
    recordBackupDiagnosticOutcome({
      status: 'failure',
      taskId: options.taskId,
      taskName: options.taskName,
      message: `Local backup complete, copy on the mirror failed: ${reason}`,
    });
    await options.onBackupFailure?.(new BackupMirrorError(reason));
  };
  copyBackupsToMirror({ ...options, mirrorDir }).then(
    () => log.info('Backup mirror copy completed', {
      mirrorDir,
      backups: namesOf(options.backups),
      durationMs: Date.now() - startedAt,
    }),
    reportFailure,
  ).catch((error: unknown) => {
    log.error('Failed backup mirror copy could not be reported', { error: toErrorMessage(error) });
  });
}
