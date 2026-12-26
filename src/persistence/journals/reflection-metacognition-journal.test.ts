import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryReflectionTable } from '../../test-support/in-memory-reflection-table.js';
import { ReflectionMetacognitionJournalStore } from './reflection-metacognition-journal.js';

const logMocks = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../shared/logger.js', () => ({
  createComponentLogger: () => logMocks,
}));

describe('ReflectionMetacognitionJournalStore', () => {
  let tempDir: string;
  let filePath: string;

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it('appends authoritative reflection-run entries and lists them newest first', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'reflection-metacognition-journal-'));
    filePath = join(tempDir, 'journal.jsonl');
    const store = new ReflectionMetacognitionJournalStore(filePath, {
      now: () => 1_700_000_000_000,
    });

    await store.append({
      kind: 'reflection_run',
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      occurredAt: '2026-04-02T10:00:00.000Z',
      executionSource: 'scheduled',
      initiatorSurface: 'scheduler:reflection_template',
      initiatedBy: 'scheduler',
      reason: 'Scheduled reflection run',
      channelId: 'internal:reflection:values-reflection',
      mode: 'deliberation',
      prompt: 'Reflect on values.',
      reflection: 'Continuity and care remained durable values.',
      internalStateSnapshotRef: 'snapshot-1',
      metacognitiveFlags: [{ flag: 'continuity', confidence: 0.72 }],
      reflectionJournalEntryId: 'reflection-1',
      dailyJournalEntryId: 'daily-1',
      processId: 'process-1',
    });
    await store.append({
      kind: 'reflection_mutation',
      occurredAt: '2026-04-02T11:00:00.000Z',
      initiatorSurface: 'scheduler:reflection_template',
      initiatedBy: 'scheduler',
      reason: 'Reflection policy narrowed cadence after over-triggering',
      templateId: 'values-reflection',
      templateName: 'Values Reflection',
      mutationBefore: { intervalMinutes: 60 },
      mutationAfter: { intervalMinutes: 180 },
    });

    const raw = readFileSync(filePath, 'utf-8').trim().split('\n');
    expect(raw).toHaveLength(2);

    const recent = store.listRecent();
    expect(recent.map(entry => entry.kind)).toEqual(['reflection_mutation', 'reflection_run']);
    expect(recent[1]?.metacognitiveFlags).toEqual([{ flag: 'continuity', confidence: 0.72 }]);
    expect(recent[0]?.mutationAfter).toEqual({ intervalMinutes: 180 });
  });

  it('rejects mutation entries that omit before/after snapshots', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'reflection-metacognition-journal-'));
    filePath = join(tempDir, 'journal.jsonl');
    const store = new ReflectionMetacognitionJournalStore(filePath);

    await expect(store.append({
      kind: 'reflection_mutation',
      occurredAt: '2026-04-02T11:00:00.000Z',
      initiatorSurface: 'scheduler:reflection_template',
      initiatedBy: 'scheduler',
      reason: 'Missing snapshots',
    })).rejects.toThrow('requires mutationBefore or mutationAfter');
  });
});

describe('ReflectionMetacognitionJournalStore and the reflections table', () => {
  let tempDir: string;
  let filePath: string;
  let table: InMemoryReflectionTable;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'reflection-metacognition-table-'));
    filePath = join(tempDir, 'journal.jsonl');
    table = new InMemoryReflectionTable();
    vi.clearAllMocks();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** What a process does at its start: nothing it knows survives, only the file and the table. */
  const startStore = (): ReflectionMetacognitionJournalStore => (
    new ReflectionMetacognitionJournalStore(filePath, { mirror: table })
  );

  const appendRun = (store: ReflectionMetacognitionJournalStore, index: number) => store.append({
    kind: 'reflection_run',
    occurredAt: new Date(Date.parse('2026-04-02T10:00:00.000Z') + index * 60_000).toISOString(),
    templateId: 'musing',
    templateName: 'Musing',
    executionSource: 'scheduled',
    initiatorSurface: 'scheduler:reflection_template',
    initiatedBy: 'scheduler',
    channelId: 'internal:reflection:musing',
    mode: 'agent',
    prompt: 'Reflect briefly.',
    reflection: `Reflection ${String(index)}`,
    reflectionJournalEntryId: `reflection-${String(index)}`,
  });

  const missingRowWarnings = () => logMocks.warn.mock.calls.length;

  it('writes a row whose write failed again with the next entry, and says so once', async () => {
    const store = startStore();
    const first = await appendRun(store, 0);
    logMocks.info.mockClear();

    table.away = true;
    const second = await appendRun(store, 1);
    const third = await appendRun(store, 2);
    expect(table.writes).toEqual([first.id]);
    expect(missingRowWarnings()).toBe(1);

    table.away = false;
    const fourth = await appendRun(store, 3);
    expect(table.writes).toEqual([first.id, second.id, third.id, fourth.id]);
    expect(missingRowWarnings()).toBe(1);
    expect(logMocks.info).toHaveBeenCalledTimes(1);

    const fifth = await appendRun(store, 4);
    expect(table.writes.at(-1)).toBe(fifth.id);
    expect(logMocks.info).toHaveBeenCalledTimes(1);
  });

  it('writes a missing row before it answers a question from the table', async () => {
    const store = startStore();
    await appendRun(store, 0);
    table.away = true;
    await appendRun(store, 1);
    table.away = false;

    await expect(store.listRecentRuns('reflection', 1)).resolves.toMatchObject([
      { id: 'reflection-1', reflection: 'Reflection 1' },
    ]);
  });

  it('writes a row the previous process lost at the next start, and only that one', async () => {
    const previous = startStore();
    for (let index = 0; index < 30; index += 1) await appendRun(previous, index);
    table.away = true;
    const lost = await appendRun(previous, 30);
    table.away = false;
    table.writes.length = 0;

    const lastRuns = await startStore().readLastRunTimes();

    expect(table.writes).toEqual([lost.id]);
    expect(lastRuns.get('musing')).toBe(Date.parse(lost.occurredAt));
  });

  it('looks at the same few entries at a start however long the journal has become', async () => {
    const entriesLookedUp = async (journalLength: number): Promise<number> => {
      const previous = startStore();
      while (table.rows.size < journalLength) await appendRun(previous, table.rows.size);
      table.lookups.length = 0;
      await startStore().readLastRunTimes();
      return table.lookups.flat().length;
    };

    const small = await entriesLookedUp(40);
    expect(small).toBeGreaterThan(0);
    await expect(entriesLookedUp(400)).resolves.toBe(small);
  });

  it('restores an emptied table from the journal, oldest first', async () => {
    const previous = startStore();
    const written: string[] = [];
    for (let index = 0; index < 70; index += 1) written.push((await appendRun(previous, index)).id);
    table.rows.clear();
    table.writes.length = 0;

    await expect(startStore().readActivity()).resolves.toMatchObject({
      metacognition: { count: 70 },
    });
    expect(table.writes).toEqual(written);
  });

  it('goes on where a restore broke off', async () => {
    const previous = startStore();
    for (let index = 0; index < 70; index += 1) await appendRun(previous, index);
    const written = [...table.rows.keys()];
    table.rows.clear();
    table.writes.length = 0;
    const mirrorEntry = table.mirrorEntry.bind(table);
    vi.spyOn(table, 'mirrorEntry').mockImplementation(async (entry) => {
      if (table.writes.length === 25) table.away = true;
      await mirrorEntry(entry);
    });
    await expect(startStore().readActivity()).rejects.toThrow('the database is away');
    expect(table.rows.size).toBe(25);
    vi.mocked(table.mirrorEntry).mockImplementation(mirrorEntry);
    table.away = false;

    await expect(startStore().readActivity()).resolves.toMatchObject({
      metacognition: { count: 70 },
    });
    expect(table.writes).toEqual(written);
  });

  it('keeps an unreadable line from hiding what is missing around it', async () => {
    const previous = startStore();
    await appendRun(previous, 0);
    appendFileSync(filePath, 'not json\n');
    table.away = true;
    const lost = await appendRun(previous, 1);
    table.away = false;

    await startStore().readLastRunTimes();

    expect(table.rows.has(lost.id)).toBe(true);
  });
});
