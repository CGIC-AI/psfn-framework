import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { transports } from 'winston';
import { readOperationalLogHistory } from './diagnostics/operational-log-store.js';
import {
  clearDiagnosticLogRingBufferForTests,
  closeOperationalLogPersistence,
  configureOperationalLogPersistence,
  createComponentLogger,
  getOperationalLogDirectory,
  getRecentDiagnosticLogRecords,
  logger,
} from './logger.js';

const previousLevel = logger.level;
let logsDir = '';
let consoleLines: string[] = [];
let startedAtMs = 0;

beforeAll(() => {
  logsDir = mkdtempSync(join(tmpdir(), 'logger-'));
  configureOperationalLogPersistence({ logsDir, process: 'gateway', retentionDays: 30 });
});

afterAll(() => {
  closeOperationalLogPersistence();
  rmSync(logsDir, { recursive: true, force: true });
});

beforeEach(() => {
  logger.level = 'info';
  startedAtMs = Date.now();
  clearDiagnosticLogRingBufferForTests();
  consoleLines = [];
  vi.spyOn(logger.transports[0]!, 'log').mockImplementation(((info: Record<symbol, unknown>, done: () => void) => {
    consoleLines.push(String(info[Symbol.for('message')]));
    done();
  }) as never);
});

afterEach(() => {
  logger.level = previousLevel;
  vi.restoreAllMocks();
});

/** Messages of this test in the durable log, whatever another test wrote before. */
function durable(marker: string): Array<string | undefined> {
  return readOperationalLogHistory(getOperationalLogDirectory()!, {
    sinceMs: startedAtMs,
    untilMs: Date.now(),
    limit: 100,
  }).records.filter(record => record.message.includes(marker)).map(record => record.level).sort();
}

function ring(marker: string): string[] {
  return getRecentDiagnosticLogRecords()
    .filter(record => record.message.includes(marker))
    .map(record => record.level)
    .sort();
}

describe.each([
  ['the root logger', () => logger],
  ['a component logger', () => createComponentLogger('Trams')],
])('%s', (name, open) => {
  it('looks at nothing in a line that nobody records', () => {
    const log = open();
    const looked = vi.fn(() => 'on time');
    const facts = { state: { get detail() { return looked(); } } };

    log.debug('Tram arrived', facts);
    log.log('trace', 'Tram arrived', facts);
    expect(looked).not.toHaveBeenCalled();

    log.info('Tram arrived', facts);
    expect(looked).toHaveBeenCalled();
  });

  it('records every line at the level and above it, everywhere it did', () => {
    const log = open();
    const marker = `Recorded by ${name}`;

    for (const level of ['error', 'warn', 'info', 'debug', 'trace']) log.log(level, marker);
    log.error(`${marker} directly`, { status: 'late' });

    expect(durable(marker)).toEqual(['error', 'error', 'info', 'warn']);
    expect(ring(marker)).toEqual(['error', 'error', 'warn']);
    expect(consoleLines).toHaveLength(4);
    expect(consoleLines[3]).toContain(`${marker} directly {"status":"late"}`);
  });

  it('follows a change of the level', () => {
    const log = open();
    const marker = `Level of ${name}`;

    logger.level = 'debug';
    log.debug(marker);
    logger.level = 'error';
    log.warn(marker);

    expect(durable(marker)).toEqual(['debug']);
    expect(consoleLines).toHaveLength(1);
  });

  it('serves a transport that wants more than the console', () => {
    const log = open();
    const marker = `Verbose transport of ${name}`;
    const verbose: string[] = [];
    const transport = new transports.Stream({
      level: 'debug',
      stream: new Writable({
        write(chunk, _encoding, done) { verbose.push(String(chunk)); done(); },
      }),
    });
    logger.add(transport);
    try {
      log.debug(marker);
      log.log('trace', marker);
    } finally {
      logger.remove(transport);
    }

    expect(verbose).toHaveLength(1);
    expect(durable(marker)).toEqual(['debug']);
    expect(consoleLines).toEqual([]);
  });
});

it('keeps a line whose level is written in capitals in the durable log', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);

  logger.log('WARN', 'Capital level');
  logger.log('DEBUG', 'Capital level');

  expect(durable('Capital level')).toEqual(['warn']);
  expect(ring('Capital level')).toEqual(['warn']);
});

// The level is read once, when the module is loaded, so only a process of its
// own can show what an empty variable does.
it('writes at the usual level when LOG_LEVEL is there but empty', () => {
  const source = `
    import { logger } from './src/shared/logger.ts';
    logger.info('Tram leaves');
    logger.debug('Tram is counted');
  `;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source], {
    env: { ...process.env, LOG_LEVEL: '' }, encoding: 'utf8',
  });

  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain('Tram leaves');
  expect(result.stdout).not.toContain('Tram is counted');
});
