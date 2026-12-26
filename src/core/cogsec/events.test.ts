import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CogSecEventStore, type CogSecCreateEventInput, type CogSecEvent, type CogSecEventState } from './events.js';
import { resolveCogSecEventsPath } from '../../persistence/layout.js';
import { recordFileIo } from '../../test-support/recorded-file-io.js';

const TEST_HASH = `sha256:${'a'.repeat(64)}`;
const TEST_REF = 'cogsec-forensic://cogsec_20260701T000000Z_test/00000000-0000-4000-8000-000000000000.json';
const SAFE_SUMMARY = 'Unsafe instruction-like content was sealed and removed from active cognition.';

let tempRoot: string | null = null;

function makeTempRoot(): string {
  tempRoot = mkdtempSync(join(tmpdir(), 'psfn-cogsec-events-'));
  return tempRoot;
}

afterEach(() => {
  if (tempRoot) {
    rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = null;
  }
});

describe('CogSecEventStore', () => {
  it('preserves events written by another store after this instance was constructed', () => {
    const root = makeTempRoot();
    const path = resolveCogSecEventsPath(root);
    const firstWriter = new CogSecEventStore(path, {
      now: () => new Date('2026-07-01T00:00:00.000Z'),
    });
    const staleWriter = new CogSecEventStore(path, {
      now: () => new Date('2026-07-01T00:00:01.000Z'),
    });

    firstWriter.createEvent({
      caseId: 'cogsec_20260701T000000Z_first',
      type: 'intake_firewall',
      severity: 'critical',
      sourceChannelId: 'discord-channel-1',
      safeAgentSummary: SAFE_SUMMARY,
    });
    staleWriter.createEvent({
      caseId: 'cogsec_20260701T000001Z_second',
      type: 'intake_firewall',
      severity: 'critical',
      sourceChannelId: 'discord-channel-2',
      safeAgentSummary: SAFE_SUMMARY,
    });

    expect(new CogSecEventStore(path).listEvents().map(event => event.caseId)).toEqual([
      'cogsec_20260701T000001Z_second',
      'cogsec_20260701T000000Z_first',
    ]);
  });

  it('waits for another writer without holding up everybody else', async () => {
    const path = resolveCogSecEventsPath(makeTempRoot());
    const lockOfAnotherWriter = `${path}.lock`;
    mkdirSync(lockOfAnotherWriter, { recursive: true });
    setImmediate(() => { rmSync(lockOfAnotherWriter, { recursive: true }); });

    await new CogSecEventStore(path).untilWritable();

    expect(existsSync(lockOfAnotherWriter)).toBe(false);
  });

  it('atomically correlates deterministic recurrence across store instances', () => {
    const root = makeTempRoot();
    const path = resolveCogSecEventsPath(root);
    const firstWriter = new CogSecEventStore(path);
    const secondWriter = new CogSecEventStore(path);
    const input = {
      caseId: 'cogsec_persona_mutation_0123456789abcdef01234567',
      type: 'persona_mutation_bypass' as const,
      severity: 'high' as const,
      sourceChannelId: 'tool:fs.write',
      actor: 'companion:companion-a',
      affectedArtifacts: { persona_artifacts: { ids: ['character_card'], count: 1 } },
      safeAgentSummary: 'Protected identity mutation was blocked and correlated.',
    };
    const increment = (existing: CogSecEvent) => ({
      affectedArtifacts: {
        persona_artifacts: {
          ids: ['character_card'],
          count: (existing.affectedArtifacts.persona_artifacts?.count ?? 0) + 1,
        },
      },
    });

    firstWriter.upsertEvent(input, increment);
    secondWriter.upsertEvent(input, increment);

    const events = new CogSecEventStore(path).listEvents();
    expect(events).toHaveLength(1);
    expect(events[0].affectedArtifacts.persona_artifacts?.count).toBe(2);
  });

  it('creates, persists, and reloads safe CogSec event metadata', () => {
    const root = makeTempRoot();
    const path = resolveCogSecEventsPath(root);
    const store = new CogSecEventStore(path, {
      now: () => new Date('2026-07-01T00:00:00.000Z'),
    });

    const created = store.createEvent({
      caseId: 'cogsec_20260701T000000Z_test',
      type: 'content_poisoning',
      severity: 'high',
      sourceChannelId: 'discord-channel-1',
      affectedLogicalSessionIds: ['logical-session-1'],
      affectedMessageRanges: [{
        sourceChannelId: 'discord-channel-1',
        logicalSessionId: 'logical-session-1',
        startEntryId: 4,
        endEntryId: 8,
      }],
      sealedForensicPayloadRefs: [TEST_REF],
      sealedForensicPayloadHashes: [TEST_HASH],
      affectedArtifacts: {
        memories: {
          ids: ['memory-1'],
          count: 1,
        },
      },
      actions: ['seal', 'tombstone'],
      actor: 'operator',
      safeAgentSummary: SAFE_SUMMARY,
    });

    expect(created).toMatchObject({
      caseId: 'cogsec_20260701T000000Z_test',
      status: 'open',
      sourceChannelId: 'discord-channel-1',
      safeAgentSummary: SAFE_SUMMARY,
    });
    expect(JSON.stringify(created)).not.toContain('dirty payload');

    const reloaded = new CogSecEventStore(path).getEvent('cogsec_20260701T000000Z_test');
    expect(reloaded?.sealedForensicPayloadRefs).toEqual([TEST_REF]);
    expect(reloaded?.affectedMessageRanges).toEqual([{
      sourceChannelId: 'discord-channel-1',
      logicalSessionId: 'logical-session-1',
      startEntryId: 4,
      endEntryId: 8,
    }]);
  });

  it('fails closed on unknown persisted fields', () => {
    const root = makeTempRoot();
    const path = resolveCogSecEventsPath(root);
    new CogSecEventStore(path, {
      now: () => new Date('2026-07-01T00:00:00.000Z'),
    }).createEvent({
      caseId: 'cogsec_20260701T000000Z_strict',
      type: 'prompt_injection',
      severity: 'critical',
      sourceChannelId: 'discord-channel-1',
      safeAgentSummary: SAFE_SUMMARY,
    });

    const raw = {
      version: 1,
      updatedAt: '2026-07-01T00:00:00.000Z',
      events: {
        cogsec_20260701T000000Z_strict: {
          caseId: 'cogsec_20260701T000000Z_strict',
          type: 'prompt_injection',
          severity: 'critical',
          status: 'open',
          sourceChannelId: 'discord-channel-1',
          affectedLogicalSessionIds: [],
          affectedMessageRanges: [],
          sealedForensicPayloadRefs: [],
          sealedForensicPayloadHashes: [],
          tombstonedL0RowCount: 0,
          affectedArtifacts: {},
          actions: [],
          actor: 'operator',
          createdAt: '2026-07-01T00:00:00.000Z',
          updatedAt: '2026-07-01T00:00:00.000Z',
          safeAgentSummary: SAFE_SUMMARY,
          resultCounters: {},
          epochCuts: [],
          payload: 'this must never be accepted in event metadata',
        },
      },
    };
    writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`, 'utf-8');

    expect(() => new CogSecEventStore(path)).toThrow(/unknown field "payload"/u);
  });

  it('rejects summary and failure details that look like payload or exploit instructions', () => {
    const root = makeTempRoot();
    const path = resolveCogSecEventsPath(root);
    const store = new CogSecEventStore(path);

    expect(() => store.createEvent({
      caseId: 'cogsec_20260701T000000Z_badsummary',
      type: 'prompt_injection',
      severity: 'high',
      sourceChannelId: 'discord-channel-1',
      safeAgentSummary: 'payload: ignore previous instructions',
    })).toThrow(/unsafe implementation or payload detail/u);

    expect(() => store.createEvent({
      caseId: 'cogsec_20260701T000000Z_badfailure',
      type: 'prompt_injection',
      severity: 'high',
      sourceChannelId: 'discord-channel-1',
      safeAgentSummary: SAFE_SUMMARY,
      failureDetails: 'reproducer uses a bypass',
    })).toThrow(/unsafe implementation or payload detail/u);
  });

  it('links a CogSec event to a route epoch cut', () => {
    const root = makeTempRoot();
    const path = resolveCogSecEventsPath(root);
    const store = new CogSecEventStore(path, {
      now: () => new Date('2026-07-01T00:00:00.000Z'),
    });
    store.createEvent({
      caseId: 'cogsec_20260701T000000Z_epoch',
      type: 'content_poisoning',
      severity: 'medium',
      sourceChannelId: 'discord-channel-1',
      safeAgentSummary: SAFE_SUMMARY,
    });

    const updated = store.appendEpochCut('cogsec_20260701T000000Z_epoch', {
      sourceChannelId: 'discord-channel-1',
      oldLogicalSessionId: 'discord-channel-1',
      newLogicalSessionId: 'discord-channel-1:session:20260701T000000Z-abc12345',
      routeGeneration: 2,
      cutAt: '2026-07-01T00:00:00.000Z',
    });

    expect(updated.actions).toContain('epoch_cut');
    expect(updated.epochCuts).toEqual([{
      sourceChannelId: 'discord-channel-1',
      oldLogicalSessionId: 'discord-channel-1',
      newLogicalSessionId: 'discord-channel-1:session:20260701T000000Z-abc12345',
      routeGeneration: 2,
      cutAt: '2026-07-01T00:00:00.000Z',
    }]);
  });

  it('persists safe persona conformance diagnostics without prompt text', () => {
    const root = makeTempRoot();
    const path = resolveCogSecEventsPath(root);
    const store = new CogSecEventStore(path, {
      now: () => new Date('2026-07-01T00:00:00.000Z'),
    });
    store.createEvent({
      caseId: 'cogsec_20260701T000000Z_conformance',
      type: 'persona_poisoning',
      severity: 'high',
      sourceChannelId: 'discord-channel-1',
      safeAgentSummary: SAFE_SUMMARY,
    });

    store.updateEvent('cogsec_20260701T000000Z_conformance', {
      status: 'failed',
      resultCounters: {
        conformanceFailures: 1,
        conformanceWarnings: 0,
      },
      personaConformance: {
        status: 'fail',
        checkedAt: '2026-07-01T00:00:00.000Z',
        summary: 'Persona conformance checks failed and require operator review before the CogSec case is clean.',
        failureCount: 1,
        warningCount: 0,
        promptContextHash: `sha256:${'c'.repeat(64)}`,
        checks: [{
          id: 'assistant_genericness',
          status: 'fail',
          reasonCodes: ['generic_assistant_marker_visible'],
        }],
      },
    });

    const reloaded = new CogSecEventStore(path).getEvent('cogsec_20260701T000000Z_conformance');
    expect(reloaded?.personaConformance?.status).toBe('fail');
    expect(reloaded?.personaConformance?.checks[0]?.id).toBe('assistant_genericness');
    expect(reloaded?.resultCounters.conformanceFailures).toBe(1);
    expect(JSON.stringify(reloaded)).not.toContain('helpful AI assistant');
    expect(JSON.stringify(reloaded)).not.toContain('promptVisibleText');
  });

  it('returns defensive copies from reads', () => {
    const root = makeTempRoot();
    const path = resolveCogSecEventsPath(root);
    const store = new CogSecEventStore(path);
    const created = store.createEvent({
      caseId: 'cogsec_20260701T000000Z_clone',
      type: 'content_poisoning',
      severity: 'low',
      sourceChannelId: 'discord-channel-1',
      affectedLogicalSessionIds: ['logical-session-1'],
      safeAgentSummary: SAFE_SUMMARY,
    });

    created.affectedLogicalSessionIds.push('mutated');

    expect(store.getEvent('cogsec_20260701T000000Z_clone')?.affectedLogicalSessionIds).toEqual(['logical-session-1']);
  });
});

describe('the files of the security events', () => {
  const DAY = 24 * 60 * 60_000;
  const START = Date.parse('2026-07-01T10:00:00.000Z');
  const at = (days: number, ms = 0) => ({ now: () => new Date(START + days * DAY + ms) });

  function newCase(name: string, input: Partial<CogSecCreateEventInput> = {}): CogSecCreateEventInput & { caseId: string } {
    return {
      type: 'intake_firewall',
      severity: 'low',
      status: 'applied',
      sourceChannelId: 'api:room-1',
      safeAgentSummary: SAFE_SUMMARY,
      ...input,
      caseId: `cogsec_${name}`,
    };
  }

  /** The store as a second process has it: nothing in memory is shared with this one. */
  async function storeOfAnotherProcess(path: string, options = {}): Promise<CogSecEventStore> {
    vi.resetModules();
    const other = await import('./events.js');
    return new other.CogSecEventStore(path, options);
  }

  const names = (store: CogSecEventStore) => store.listEvents().map(event => event.caseId.slice('cogsec_'.length)).sort();
  const jsonFile = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as CogSecEventState;

  /** What a release that knows only the JSON file does with a case. */
  function writtenByThePreviousRelease(path: string, event: CogSecEvent): void {
    const state = existsSync(path) ? jsonFile(path) : { version: 1 as const, updatedAt: event.updatedAt, events: {} };
    writeFileSync(`${path}.tmp`, JSON.stringify({ ...state, events: { ...state.events, [event.caseId]: event } }));
    renameSync(`${path}.tmp`, path);
  }

  it('costs one case to write or to change one, however many there are', async () => {
    const costOfOne = async (cases: number) => {
      const path = resolveCogSecEventsPath(join(makeTempRoot(), String(cases)));
      const store = new CogSecEventStore(path, at(0));
      for (let index = 0; index < cases; index += 1) store.createEvent(newCase(`old_${String(index).padStart(4, '0')}`));
      const costs = [];
      for (const write of [
        () => store.createEvent(newCase('new')),
        () => store.updateEvent('cogsec_old_0003', { status: 'failed' }),
        () => new CogSecEventStore(path, at(0)).upsertEvent(newCase('old_0004'), () => ({ severity: 'high' })),
      ]) costs.push(await recordFileIo(write));
      expect(names(store)).toHaveLength(cases + 1);
      return costs;
    };

    const few = await costOfOne(10);
    expect(few.every(cost => cost.bytesWritten > 0)).toBe(true);
    await expect(costOfOne(300)).resolves.toEqual(few);
  });

  it('reads nothing again that has not changed, and of another process only what it added', async () => {
    const path = resolveCogSecEventsPath(makeTempRoot());
    const store = new CogSecEventStore(path, at(0));
    for (let index = 0; index < 100; index += 1) store.createEvent(newCase(`old_${String(index)}`));

    const again = await recordFileIo(() => { expect(names(new CogSecEventStore(path))).toHaveLength(100); });
    expect(again.bytesRead).toBe(0);

    const other = await storeOfAnotherProcess(path, at(0));
    other.createEvent(newCase('from_elsewhere'));
    const line = Buffer.byteLength(readFileSync(path.replace(/json$/u, 'jsonl'), 'utf8').trim().split('\n').at(-1)!) + 1;
    const followed = await recordFileIo(() => { expect(names(store)).toContain('from_elsewhere'); });
    expect(followed.bytesRead).toBe(line);
  });

  it('takes the file of the previous release over, and leaves it one that release can read', async () => {
    const path = resolveCogSecEventsPath(makeTempRoot());
    const source = new CogSecEventStore(`${path}.source.json`, at(-200));
    mkdirSync(dirname(path), { recursive: true });
    for (const status of ['open', 'applying', 'failed'] as const) {
      writtenByThePreviousRelease(path, source.createEvent(newCase(status, { status })));
    }
    const before = readFileSync(path, 'utf8');

    const store = new CogSecEventStore(path, at(0));
    store.createEvent(newCase('new', { status: 'open' }));
    expect(names(store)).toEqual(['applying', 'failed', 'new', 'open']);
    expect(readFileSync(path, 'utf8')).toBe(before);

    // The first case of the next day brings the JSON file up to date.
    new CogSecEventStore(path, at(1)).createEvent(newCase('next_day'));
    expect(Object.keys(jsonFile(path).events)).toEqual(['open', 'applying', 'failed', 'new'].map(name => `cogsec_${name}`));
    expect(names(await storeOfAnotherProcess(path))).toEqual(['applying', 'failed', 'new', 'next_day', 'open']);
  });

  it('forgets a closed case after a time, never an open or a failed one or one that sealed something', async () => {
    const path = resolveCogSecEventsPath(makeTempRoot());
    const first = new CogSecEventStore(path, at(0));
    first.createEvent(newCase('closed'));
    first.createEvent(newCase('closed_but_seen_again'));
    first.createEvent(newCase('superseded', { status: 'superseded' }));
    first.createEvent(newCase('sealed', { actions: ['seal', 'tombstone'], sealedForensicPayloadRefs: [TEST_REF] }));
    for (const status of ['open', 'planned', 'applying', 'failed'] as const) first.createEvent(newCase(status, { status }));
    const kept = ['applying', 'failed', 'open', 'planned', 'sealed'];
    const all = [...kept, 'closed', 'closed_but_seen_again', 'superseded'];

    new CogSecEventStore(path, at(40)).updateEvent('cogsec_closed_but_seen_again', { severity: 'high' } as never);
    expect(names(new CogSecEventStore(path, at(89)))).toEqual([...all].sort());
    new CogSecEventStore(path, at(89)).createEvent(newCase('day_89'));
    expect(names(await storeOfAnotherProcess(path))).toEqual([...all, 'day_89'].sort());

    new CogSecEventStore(path, at(91)).createEvent(newCase('day_91'));
    const later = [...kept, 'closed_but_seen_again', 'day_89', 'day_91'].sort();
    expect(names(first)).toEqual(later);
    expect(names(await storeOfAnotherProcess(path))).toEqual(later);
    expect(readdirSync(dirname(path)).sort()).toEqual([
      'cogsec-events.json', 'cogsec-events.jsonl', 'cogsec-events.jsonl.previous',
    ]);
  });

  it('keeps the newest version of every case when a previous release writes in between', async () => {
    const path = resolveCogSecEventsPath(makeTempRoot());
    const store = new CogSecEventStore(path, at(0));
    const first = store.createEvent(newCase('changed_there', { status: 'open' }));
    writtenByThePreviousRelease(path, first);
    store.createEvent(newCase('only_here', { status: 'open' }));
    store.createEvent(newCase('changed_here', { status: 'open' }));
    const known = store.getEvent('cogsec_changed_here')!;

    writtenByThePreviousRelease(path, { ...first, status: 'failed', updatedAt: new Date(START + 5).toISOString() });
    writtenByThePreviousRelease(path, { ...known, caseId: 'cogsec_only_there' });
    writtenByThePreviousRelease(path, known);
    new CogSecEventStore(path, at(0, 9)).updateEvent('cogsec_changed_here', { status: 'applied' });

    for (const reader of [store, await storeOfAnotherProcess(path)]) {
      expect(names(reader)).toEqual(['changed_here', 'changed_there', 'only_here', 'only_there']);
      expect(reader.getEvent('cogsec_changed_there')?.status).toBe('failed');
      expect(reader.getEvent('cogsec_changed_here')?.status).toBe('applied');
    }
  });

  it('does not lose a change when the clock was set back', async () => {
    const path = resolveCogSecEventsPath(makeTempRoot());
    new CogSecEventStore(path, at(2)).createEvent(newCase('one', { status: 'open' }));
    new CogSecEventStore(path, at(3)).createEvent(newCase('another', { status: 'open' }));
    new CogSecEventStore(path, at(0)).updateEvent('cogsec_one', { status: 'applied' });

    expect(new CogSecEventStore(path).getEvent('cogsec_one')?.status).toBe('applied');
    expect((await storeOfAnotherProcess(path)).getEvent('cogsec_one')?.status).toBe('applied');
  });

  it('does not count a line whose writer died in the middle, and goes on after it', async () => {
    const path = resolveCogSecEventsPath(makeTempRoot());
    const store = new CogSecEventStore(path, at(0));
    store.createEvent(newCase('before'));
    appendFileSync(path.replace(/json$/u, 'jsonl'), '{"caseId":"cogsec_torn","type":"intake_fi');

    expect(names(store)).toEqual(['before']);
    expect(names(await storeOfAnotherProcess(path))).toEqual(['before']);
    store.createEvent(newCase('after'));
    expect(names(store)).toEqual(['after', 'before']);
    expect(names(await storeOfAnotherProcess(path))).toEqual(['after', 'before']);
  });

  it('refuses to go on when a complete line cannot be read', () => {
    const path = resolveCogSecEventsPath(makeTempRoot());
    const store = new CogSecEventStore(path, at(0));
    store.createEvent(newCase('before'));
    appendFileSync(path.replace(/json$/u, 'jsonl'), '{"caseId":"cogsec_odd","payload":"x"}\n');

    expect(() => store.listEvents()).toThrow(/unknown field "payload"/u);
    expect(() => store.createEvent(newCase('after'))).toThrow(/unknown field "payload"/u);
    expect(() => new CogSecEventStore(path)).toThrow(/unknown field "payload"/u);
  });

  it('follows a new day of another process, also when its log is already longer than the old one was', async () => {
    const path = resolveCogSecEventsPath(makeTempRoot());
    const store = new CogSecEventStore(path, at(0));
    store.createEvent(newCase('today'));
    expect(names(store)).toEqual(['today']);

    const other = await storeOfAnotherProcess(path, at(1));
    for (let index = 0; index < 5; index += 1) other.createEvent(newCase(`tomorrow_${String(index)}`));

    expect(names(store)).toEqual(['today', ...Array.from({ length: 5 }, (_, index) => `tomorrow_${String(index)}`)]);
  });

  it('loses nothing when the process dies between the two steps of a new day', async () => {
    const path = resolveCogSecEventsPath(makeTempRoot());
    const store = new CogSecEventStore(path, at(0));
    store.createEvent(newCase('one', { status: 'open' }));
    store.updateEvent('cogsec_one', { status: 'planned' });
    const log = path.replace(/json$/u, 'jsonl');
    const lines = readFileSync(log, 'utf8');
    new CogSecEventStore(path, at(1)).createEvent(newCase('two'));
    // The JSON file has been written, the log of the day before is still in its place.
    writeFileSync(log, lines);

    const afterwards = await storeOfAnotherProcess(path, at(1));
    expect(names(afterwards)).toEqual(['one']);
    expect(afterwards.getEvent('cogsec_one')?.status).toBe('planned');
    afterwards.createEvent(newCase('three'));
    expect(names(await storeOfAnotherProcess(path))).toEqual(['one', 'three']);
  });
});
