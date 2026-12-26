import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FATAL_ERROR_MESSAGE, startProcess } from './early-stop.js';
import { installSignalHandlers } from './signal-shutdown.js';

const SIGNALS = ['SIGTERM', 'SIGINT'] as const;
const PROCESSES = ['gateway', 'agent', 'operator'] as const;

// Runs in the child before its first module and sends the stop signal the moment somebody listens for it.
const STOP_AT_FIRST_HANDLER = `
  process.on('newListener', function stop(event) {
    if (event !== process.env.STOP_SIGNAL) return;
    process.off('newListener', stop);
    queueMicrotask(() => process.kill(process.pid, event));
  });
`;

// Stands for the code of a process that may be told to stop while it is being loaded. Its start fails at
// once, as that of a real process does without its settings.
const MAIN = `
  if (process.env.STOP_SIGNAL) process.kill(process.pid, process.env.STOP_SIGNAL);
  console.log('loaded');
  export function start() {
    console.log('started');
    process.exit(1);
  }
`;

// These start a real process, which takes many times longer on a busy machine.
describe('a stop signal in the first moments of a process', { timeout: 60_000 }, () => {
  let directory: string;
  beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'psfn-early-stop-')); });
  afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

  function run(entry: string, signal: string, ...preloads: string[]) {
    const result = spawnSync(process.execPath, [
      ...[resolve('node_modules/tsx/dist/loader.mjs'), ...preloads].flatMap(file => ['--import', file]),
      entry,
    ], {
      cwd: directory,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, TZ: 'UTC', STOP_SIGNAL: signal },
    });
    return {
      status: result.status,
      signal: result.signal,
      stdout: result.stdout.trim().split('\n'),
      stderr: result.stderr,
    };
  }

  it.each(PROCESSES.flatMap(name => SIGNALS.map(signal => [name, signal] as const)))(
    'ends the %s on %s with code 0, before its code is loaded',
    (name, signal) => {
      const preload = join(directory, 'stop-at-first-handler.mjs');
      writeFileSync(preload, STOP_AT_FIRST_HANDLER);

      expect(run(resolve(`src/app/${name}/entry.ts`), signal, preload)).toEqual({
        status: 0,
        signal: null,
        stdout: [expect.stringContaining(signal)],
        stderr: '',
      });
    },
  );

  function runMain(signal: string) {
    const entry = join(directory, 'entry.mjs');
    writeFileSync(join(directory, 'main.mjs'), MAIN);
    writeFileSync(entry, `
      import { startProcess } from ${JSON.stringify(pathToFileURL(resolve('src/app/startup/support/early-stop.ts')).href)};
      void startProcess(() => import('./main.mjs'));
    `);
    return run(entry, signal);
  }

  it.each(SIGNALS)('starts nothing after %s that came while the code was being loaded', (signal) => {
    expect(runMain(signal)).toEqual({
      status: 0,
      signal: null,
      stdout: ['loaded', expect.stringContaining(signal)],
      stderr: '',
    });
  });

  it('starts the process once its code is loaded and nobody has stopped it', () => {
    expect(runMain('')).toEqual({ status: 1, signal: null, stdout: ['loaded', 'started'], stderr: '' });
  });

  it.each(PROCESSES)('refuses main.ts of the %s in place of its entry, instead of ending without a word', (name) => {
    expect(run(resolve(`src/app/${name}/main.ts`), '')).toMatchObject({
      status: 1,
      stderr: expect.stringContaining('entry.ts'),
    });
  });

  it.each(PROCESSES)('loads nothing but the handler before it in the %s', (name) => {
    const entry = readFileSync(resolve(`src/app/${name}/entry.ts`), 'utf8');
    const helper = readFileSync(resolve('src/app/startup/support/early-stop.ts'), 'utf8');

    expect(entry.match(/\bfrom '[^']+'/gu)).toEqual(["from '../startup/support/early-stop.js'"]);
    expect(entry).toContain("import('./main.js')");
    expect(helper).not.toMatch(/^\s*(?:import|export .* from)\b/mu);
  });
});

describe('startProcess', () => {
  const before = new Map<string, unknown[]>();
  let exit: ReturnType<typeof vi.spyOn>;

  const added = (signal: (typeof SIGNALS)[number]) => (
    process.listeners(signal).filter(listener => !before.get(signal)?.includes(listener))
  );

  beforeEach(() => {
    for (const signal of SIGNALS) before.set(signal, process.listeners(signal));
    exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    for (const signal of SIGNALS) {
      for (const listener of added(signal)) process.off(signal, listener);
    }
    vi.restoreAllMocks();
  });

  it.each(SIGNALS)('hands %s over to the real handler with never nobody and never two in charge', (signal) => {
    const line = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    void startProcess(() => new Promise(() => undefined));
    expect(added(signal)).toHaveLength(1);

    // A signal is delivered between two turns of the event loop, so what counts is that no step of the
    // take-over leaves nobody, and that one is left when it is done.
    const countsAfterRemoval: number[] = [];
    const recordRemoval = (event: string | symbol) => {
      if (event === signal) countsAfterRemoval.push(added(signal).length);
    };
    process.on('removeListener', recordRemoval);
    const shutdown = vi.fn(async () => undefined);
    installSignalHandlers(shutdown, { info: vi.fn(), warn: vi.fn(), error: vi.fn() });
    process.off('removeListener', recordRemoval);

    expect(countsAfterRemoval).toEqual([1]);
    expect(added(signal)).toHaveLength(1);
    (added(signal)[0] as (name: string) => void)(signal);
    expect(shutdown).toHaveBeenCalledExactlyOnceWith(signal);
    expect(exit).not.toHaveBeenCalled();
    expect(line).not.toHaveBeenCalled();
  });

  it('ends with the fatal message, the reason and code 1 when the code of the process cannot be loaded', async () => {
    const reason = new Error('credential must be generated');
    const printed = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await startProcess(() => Promise.reject(reason));

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(printed).toHaveBeenCalledExactlyOnceWith(FATAL_ERROR_MESSAGE, reason);
  });
});
