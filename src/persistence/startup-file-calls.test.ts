import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fileCalls } from '../test-support/recorded-file-calls.js';
import { assertPersistenceCutoverReady } from './cutover.js';
import { migrateLegacyPersistenceLayout, resolveSessionsDir } from './layout.js';

vi.mock('node:fs', async (importOriginal) => {
  const { recordFileCalls } = await import('../test-support/recorded-file-calls.js');
  return recordFileCalls(await importOriginal<typeof import('node:fs')>());
});

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A companion that has talked in `conversations` rooms, each with a rolled and a sealed part. */
function createCompanion(conversations: number) {
  const root = mkdtempSync(join(tmpdir(), 'psfn-start-file-calls-'));
  roots.push(root);
  const companionDataDir = join(root, 'companion-data');
  const sessionsDir = resolveSessionsDir(companionDataDir);
  const recordsDir = join(sessionsDir, '_turn_records');
  mkdirSync(recordsDir, { recursive: true });
  for (let index = 0; index < conversations; index += 1) {
    const line = `${JSON.stringify({
      type: 'message', id: 1, channelId: `api:room-${index}`, role: 'user', content: 'hello', timestamp: 1_000,
    })}\n`;
    const stem = `20260801_api-room-${index}_gardener_${String(index).padStart(6, '0')}`;
    for (const name of [`${stem}.jsonl`, `${stem}.segment-0002.jsonl`, `${stem}.00001.jsonl`]) {
      writeFileSync(join(sessionsDir, name), line);
    }
    writeFileSync(join(recordsDir, `api%3Aroom-${index}.jsonl`), line);
  }
  return {
    companionDataDir,
    systemDataDir: join(root, 'system-data'),
    legacySharedDataDir: join(root, 'data'),
    legacyCompanionDir: join(root, 'companion'),
  };
}

/** Which saved files a step of the start opens, and how many folders it lists. */
function callsOf(step: () => void): { opened: string[]; listings: number } {
  fileCalls.clear();
  step();
  return {
    opened: fileCalls.opened.filter(path => path.includes('/state/sessions/')),
    listings: fileCalls.listed.length,
  };
}

describe('a start of an install that has long been moved', () => {
  it.each([1, 30])('looks into no saved file when there is no old folder (%i conversations)', (conversations) => {
    const folders = createCompanion(conversations);
    expect(callsOf(() => { assertPersistenceCutoverReady(folders); })).toEqual({ opened: [], listings: 0 });
  });

  it('opens no conversation to look for reflections among them, however many there are', () => {
    const [few, many] = [1, 30].map((conversations) => {
      const { companionDataDir } = createCompanion(conversations);
      migrateLegacyPersistenceLayout(companionDataDir);
      return callsOf(() => { migrateLegacyPersistenceLayout(companionDataDir); });
    });
    expect(many).toEqual(few);
    expect(many!.opened).toEqual([]);
  });
});
