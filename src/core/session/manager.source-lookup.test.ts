import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionStore } from '../../persistence/sessions/store.js';
import type { TurnID } from '../../shared/contracts/runtime.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { SessionManager } from './manager.js';

const CHANNEL = 'api:source-lookup';
const TURN = '018f22a2-52b8-7a3a-8c16-25b7b14f7081' as TurnID;
const MINUTE = 60_000;
const START = Date.parse('2026-08-20T09:00:00.000Z');
const directories: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function newDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'psfn-source-lookup-'));
  directories.push(directory);
  return directory;
}

function openManager(directory: string): SessionManager {
  return new SessionManager(new SessionStore(join(directory, 'sessions')), {
    dataDir: directory,
    companionDataDir: directory,
    sessionMessageLimit: 30,
    memoryRetrievalLimit: 15,
    extractionInterval: 5,
    maintenanceIntervalMs: 300_000,
    defaultContextWindow: 128_000,
    extractionThresholdPct: 30,
    compactionThresholdPct: 70,
  } as SubstrateConfig);
}

/** One line a minute from the present moment on. */
function talk(manager: SessionManager, lineCount: number): void {
  for (let line = 1; line <= lineCount; line += 1) {
    vi.setSystemTime(Date.now() + MINUTE);
    manager.recordUserMessage(CHANNEL, `line ${String(line)}`, 'user:nova', 'Nova', true);
  }
}

describe('the lookup of a message by its source id', () => {
  it('reads no lines older than the message when the message is not there', () => {
    const lookups: Record<string, (manager: SessionManager, id: string, sinceMs: number) => unknown> = {
      source: (manager, id, since) => manager.findRecordedSourceMessageEntry(CHANNEL, id, since),
      reply: (manager, id, since) => manager.findAssistantEntryForSourceMessage(CHANNEL, id, since),
      initiation: (manager, id, since) => manager.findRecordedIcpInitiation(CHANNEL, id, since),
      deliveryNote: (manager, id, since) => manager.findIcpDeliveryObservation(CHANNEL, id, since),
    };
    const [short, long] = [200, 1_000].map((lineCount) => {
      vi.setSystemTime(START);
      const directory = newDirectory();
      talk(openManager(directory), lineCount);
      const restarted = openManager(directory);
      restarted.getRecentSessionEntries(CHANNEL, 1);
      return Object.entries(lookups).map(([name, look]) => {
        const parse = vi.spyOn(JSON, 'parse');
        const found = look(restarted, 'message:unknown', Date.now());
        const parsed = parse.mock.calls.length;
        parse.mockRestore();
        return { name, found, parsed };
      });
    });
    expect(short?.map(({ found }) => found)).toEqual([null, null, null, null]);
    expect(long).toEqual(short);
  });

  it('finds the line of a message that was held back for days', () => {
    vi.setSystemTime(START);
    const manager = openManager(newDirectory());
    talk(manager, 10);
    const heldAt = Date.now();
    vi.setSystemTime(heldAt + 5 * 24 * 60 * MINUTE);
    talk(manager, 10);
    manager.recordUserMessage(CHANNEL, 'released', 'user:nova', 'Nova', true, undefined, {
      turnId: TURN,
      sourceMessageId: 'message:held',
    });
    talk(manager, 10);

    expect(manager.findRecordedSourceMessageEntry(CHANNEL, 'message:held', heldAt)?.content).toBe('released');
  });

  it('finds the line when the clock that dated the message is ahead', () => {
    vi.setSystemTime(START);
    const manager = openManager(newDirectory());
    manager.recordUserMessage(CHANNEL, 'from a slower clock', 'user:nova', 'Nova', true, undefined, {
      turnId: TURN,
      sourceMessageId: 'message:ahead',
    });
    talk(manager, 10);

    expect(manager.findRecordedSourceMessageEntry(CHANNEL, 'message:ahead', START + 30 * MINUTE)?.content)
      .toBe('from a slower clock');
  });
});
