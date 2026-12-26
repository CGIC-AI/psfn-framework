import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { syncMutatedBeadToGitHubProject } from '../boundary/gateway/methods/beads-github-project-sync.js';
import { runBubblewrapCommand } from '../boundary/sandbox/execution/bubblewrap-runner.js';
import { withChildProcessSandboxExecutionPort } from '../boundary/sandbox/sandbox-execution-port.js';
import { runRepoLifecycleBuildCommand } from '../core/tools/lifecycle.js';
import { executeSessionGrepAction } from '../core/tools/session-search.js';
import { encryptBackupDirectory } from '../persistence/backups/encryption.js';
import { runConfiguredLifecycleCommand } from '../system/lifecycle/command-runner.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(),
}));

type OutputStream = 'stdout' | 'stderr';

// Letters of two, three and four bytes.
const TEXT = 'größer – 5 € 🌿';
const folder = mkdtempSync(join(tmpdir(), 'psfn-program-output-'));

/** The next program fails with this text, which arrives byte by byte: every letter is cut wherever it can be. */
function nextProgramWrites(stream: OutputStream): void {
  const program = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), send: vi.fn(), kill: vi.fn(),
  });
  vi.mocked(spawn).mockImplementationOnce(() => {
    setImmediate(() => {
      program[stream].once('end', () => {
        program.emit('exit', 2, null);
        program.emit('close', 2, null);
      });
      for (const byte of Buffer.from(TEXT)) program[stream].write(Buffer.of(byte));
      program.stdout.end();
      program.stderr.end();
    });
    return fromAny(program);
  });
}

const READERS: Array<[string, OutputStream[], () => Promise<unknown>]> = [
  ['the GitHub project sync', ['stdout', 'stderr'], async () => (
    await syncMutatedBeadToGitHubProject(folder, 'update', 'PSFN-1', {})
  )],
  ['a sandboxed command', ['stdout', 'stderr'], async () => await runBubblewrapCommand(fromPartial({
    childEnv: {}, args: [], timeoutMs: 60_000, maxOutputChars: 1_000,
  }))],
  ['the sandbox for code', ['stderr'], async () => (
    await withChildProcessSandboxExecutionPort(null).executeCode({
      code: '', timeoutMs: 60_000, initialLocals: {}, helperNames: [], hostHelpers: {},
    })
  )],
  ['the lifecycle build', ['stdout', 'stderr'], async () => { await runRepoLifecycleBuildCommand(); }],
  ['a lifecycle command', ['stdout', 'stderr'], async () => {
    await runConfiguredLifecycleCommand('restart', { timeoutMs: 60_000 });
  }],
  ['the search in the saved sessions', ['stderr'], async () => (
    await executeSessionGrepAction(fromPartial({ sessionsDir: folder, sessions: {} }), { pattern: 'kettle' })
  )],
  ['the archiver of a backup', ['stderr'], async () => await encryptBackupDirectory({
    sourceDir: folder, outputDir: join(folder, 'encrypted'),
    encryption: { mode: 'required', keyRef: { kind: 'env', envName: 'TEST_KEY' }, passphrase: 'test passphrase' },
  })],
];

describe('what another program writes', () => {
  afterEach(() => { vi.mocked(spawn).mockReset(); });
  afterAll(() => { rmSync(folder, { recursive: true, force: true }); });

  it.each(READERS.flatMap(([reader, streams, run]) => streams.map(stream => ({ reader, stream, run }))))(
    'reaches $reader whole from $stream, wherever the pipe cuts it',
    async ({ stream, run }) => {
      nextProgramWrites(stream);
      const reported = await run().then(JSON.stringify, String);
      expect(reported).toContain(TEXT);
    },
  );
});
