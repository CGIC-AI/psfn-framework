import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolSchema, TurnRecord } from '../../shared/contracts/runtime.js';
import type { TurnSnapshotRecord } from '../../core/turns/observability.js';
import { backfillLegacyTurnId } from '../../core/turns/id.js';
import {
  createInMemoryTurnRecordStore,
  readCapturedTurnRecords,
  withoutChat,
} from '../../test-support/in-memory-turn-record-rows.js';
import { createTurnRecordSharedStore } from './turn-record-shared-store.js';
import type { TurnRecordStoreOptions } from './turn-record-store.js';
import { sanitizeChannelId } from './store-file-contracts.js';
import { appendTurnRecordWithRotation, normalizeTurnRecord } from './turn-records.js';

/**
 * `node:fs` delegates to the real implementation unless a failure is armed:
 * linkSync EEXIST (which first CREATES the destination, like the racing writer
 * would) simulates a concurrent rotation claiming the same segment number.
 */
const fsFaults = vi.hoisted(() => ({
  linkSyncClaim: { remaining: 0, claimContent: '' },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    linkSync: ((existingPath, newPath) => {
      if (fsFaults.linkSyncClaim.remaining > 0) {
        fsFaults.linkSyncClaim.remaining -= 1;
        // The racing writer claims the destination first...
        actual.writeFileSync(newPath, fsFaults.linkSyncClaim.claimContent, 'utf-8');
        // ...so the exclusive create observes EEXIST, exactly as on POSIX.
        const error = new Error(`EEXIST: file already exists, link '${String(existingPath)}' -> '${String(newPath)}'`) as NodeJS.ErrnoException;
        error.code = 'EEXIST';
        throw error;
      }
      return actual.linkSync(existingPath, newPath);
    }) as typeof actual.linkSync,
  };
});

afterEach(() => {
  fsFaults.linkSyncClaim.remaining = 0;
  fsFaults.linkSyncClaim.claimContent = '';
});

/** Records turns and reads back from the files what was captured, oldest first. */
function openStore(sessionsDir: string, options: TurnRecordStoreOptions = {}): {
  append: (record: TurnRecord) => Promise<void>;
  readBack: (channelId: string, limit: number) => Promise<TurnRecord[]>;
} {
  const store = createInMemoryTurnRecordStore(sessionsDir, options);
  return {
    append: record => store.appendTurnRecord(record, withoutChat),
    readBack: (channelId, limit) => readCapturedTurnRecords(store, channelId, limit),
  };
}

const TURN_RECORDS_DIR = '_turn_records';

function activeSegmentPathFor(sessionsDir: string, channelId: string): string {
  return join(sessionsDir, TURN_RECORDS_DIR, `${sanitizeChannelId(channelId)}.jsonl`);
}

function createTurnRecord(overrides: Partial<TurnRecord> = {}): TurnRecord {
  return {
    schemaVersion: 1,
    turnId: '019d2326-d9e1-701d-bcee-250d2cbb0e4e',
    requestId: 'req-psfn-amica',
    channelId: 'psfn-amica:test:pi5',
    channelType: 'psfn-amica',
    startedAt: 1_742_000_000_000,
    completedAt: 1_742_000_000_500,
    status: 'completed',
    userMessage: {
      role: 'user',
      content: 'hello',
      timestamp: 1_742_000_000_000,
      authorId: 'pi5',
      authorName: 'Pi5',
    },
    assistantMessage: {
      role: 'assistant',
      content: 'ok',
      timestamp: 1_742_000_000_500,
      authorId: 'companion',
      authorName: 'Companion',
    },
    toolCalls: [],
    extractedMemoryIds: [],
    concernDeltaRefs: [],
    contactDeltaRefs: [],
    versionPointers: {
      model: 'psfn',
    },
    provenanceRefs: [],
    ...overrides,
  };
}

describe('turn-records', () => {
  it('round-trips tool-call fields through the journal persistence boundary', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-tool-call-fields-'));
    const turnRecordStore = openStore(sessionsDir);
    const record = createTurnRecord({
      toolCalls: [{
        toolName: 'world',
        toolCallId: 'call-world-list',
        outcome: 'success',
        isError: false,
        provenanceRefs: ['source:tool:world|invocation:call-world-list'],
        arguments: { action: 'list', place_id: 'living_room' },
        resultText: 'The living room is quiet.',
        details: { placeCount: 1 },
        rationale: 'Inspect the available world state.',
        thoughtSignature: 'sig-world-list',
      }],
    });

    await turnRecordStore.append(record);

    const rawRows = readFileSync(
      activeSegmentPathFor(sessionsDir, record.channelId),
      'utf8',
    ).trim().split('\n');
    const persisted = JSON.parse(rawRows[0]!) as TurnRecord;
    expect(persisted.toolCalls).toEqual(record.toolCalls);
    expect((await turnRecordStore.readBack(record.channelId, 5))[0]?.toolCalls)
      .toEqual(record.toolCalls);
  });

  it('round-trips the tool-call custody edge and its admitting envelope', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-tool-custody-'));
    const turnRecordStore = openStore(sessionsDir);
    const record = createTurnRecord({
      custodySnapshotRef: 'turn:019d2326-d9e1-701d-bcee-250d2cbb0e4e',
      toolCalls: [{
        toolName: 'wiki_read',
        toolCallId: 'call-wiki-1',
        outcome: 'success',
        isError: false,
        intakeEnvelope: {
          envelopeId: '019d2326-0000-7000-8000-0000000000aa',
          sourceClass: 'tool_output',
          sourceRiskTier: 'untrusted',
          state: 'released',
          riskLabels: [],
          subject: { kind: 'body' },
        },
        resultCustody: {
          envelopeId: '019d2326-0000-7000-8000-0000000000aa',
          contentSha256: createHash('sha256').update('admitted result', 'utf8').digest('hex'),
        },
      }],
    });

    await turnRecordStore.append(record);

    const reloaded = (await turnRecordStore.readBack(record.channelId, 5))[0];
    expect(reloaded?.custodySnapshotRef).toBe('turn:019d2326-d9e1-701d-bcee-250d2cbb0e4e');
    expect(reloaded?.toolCalls[0]?.intakeEnvelope).toEqual(record.toolCalls[0]?.intakeEnvelope);
    expect(reloaded?.toolCalls[0]?.resultCustody).toEqual(record.toolCalls[0]?.resultCustody);
  });

  it('refuses a custody edge that claims neither a hash nor a reason', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-tool-custody-empty-'));
    const turnRecordStore = openStore(sessionsDir);
    const malformed = createTurnRecord({
      toolCalls: [{
        toolName: 'wiki_read',
        toolCallId: 'call-wiki-1',
        resultCustody: { envelopeId: '019d2326-0000-7000-8000-0000000000aa' },
      }] as unknown as TurnRecord['toolCalls'],
    });

    await expect(turnRecordStore.append(malformed))
      .rejects.toThrow(/must carry exactly one of contentSha256 or absenceReason/);
  });

  it('refuses a custody edge bound to a different envelope than its snapshot', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-tool-custody-crossbind-'));
    const turnRecordStore = openStore(sessionsDir);
    const crossBound = createTurnRecord({
      toolCalls: [{
        toolName: 'wiki_read',
        toolCallId: 'call-wiki-1',
        intakeEnvelope: {
          envelopeId: '019d2326-0000-7000-8000-0000000000aa',
          sourceClass: 'tool_output',
          sourceRiskTier: 'untrusted',
          state: 'released',
          riskLabels: [],
          subject: { kind: 'body' },
        },
        resultCustody: {
          envelopeId: '019d2326-0000-7000-8000-0000000000bb',
          contentSha256: createHash('sha256').update('admitted result', 'utf8').digest('hex'),
        },
      }] as unknown as TurnRecord['toolCalls'],
    });

    await expect(turnRecordStore.append(crossBound))
      .rejects.toThrow(/names a different envelope than its snapshot/);
  });

  it('round-trips a named custody absence instead of a bare missing ref', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-custody-absence-'));
    const turnRecordStore = openStore(sessionsDir);
    const record = createTurnRecord({ custodySnapshotAbsence: 'write_failed' });

    await turnRecordStore.append(record);

    const reloaded = (await turnRecordStore.readBack(record.channelId, 5))[0];
    expect(reloaded?.custodySnapshotAbsence).toBe('write_failed');
    expect(reloaded?.custodySnapshotRef).toBeUndefined();
  });

  it('refuses an unknown custody absence reason rather than dropping it', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-custody-absence-bad-'));
    const turnRecordStore = openStore(sessionsDir);
    const malformed = createTurnRecord({
      custodySnapshotAbsence: 'store_was_grumpy' as never,
    });

    await expect(turnRecordStore.append(malformed))
      .rejects.toThrow(/must be a known absence reason/);
  });

  it('refuses a turn that claims both a custody ref and a custody absence', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-custody-both-'));
    const turnRecordStore = openStore(sessionsDir);
    const contradictory = createTurnRecord({
      custodySnapshotRef: 'turn:019d2326-d9e1-701d-bcee-250d2cbb0e4e',
      custodySnapshotAbsence: 'write_failed',
    });

    await expect(turnRecordStore.append(contradictory))
      .rejects.toThrow(/exactly one is allowed/);
  });

  it('refuses a custody snapshot ref that names a different turn', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-custody-ref-'));
    const turnRecordStore = openStore(sessionsDir);
    const crossBound = createTurnRecord({
      custodySnapshotRef: 'turn:019d2326-d9e1-701d-bcee-ffffffffffff',
    });

    await expect(turnRecordStore.append(crossBound))
      .rejects.toThrow(/must be turn:<turnId> for this turn/);
  });

  it('rejects malformed tool-call fields instead of silently dropping them', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-tool-call-malformed-'));
    const turnRecordStore = openStore(sessionsDir);
    const malformed = createTurnRecord({
      toolCalls: [{
        toolName: 'world',
        arguments: ['list'],
      }] as unknown as TurnRecord['toolCalls'],
    });

    await expect(turnRecordStore.append(malformed))
      .rejects.toThrow('TurnRecord field "toolCalls[0].arguments" must be an object');
  });

  it('persists and reads psfn-amica turn records', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-psfn-amica-turn-records-'));
    const record = createTurnRecord();
    const turnRecordStore = openStore(sessionsDir);

    await turnRecordStore.append(record);

    expect(await turnRecordStore.readBack(record.channelId, 5)).toEqual([record]);
  });

  it('round-trips a bounded background handoff and rejects cross-turn bindings', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-background-handoff-'));
    const base = createTurnRecord();
    const job = {
      jobId: 'bgw_test',
      idempotencyKey: 'background-work:v1:test',
      logicalSessionId: base.channelId,
      kind: 'memory_extraction' as const,
      payload: { schemaVersion: 1, kind: 'memory_extraction' },
      payloadFingerprint: 'a'.repeat(64),
      sourceTurnId: base.turnId,
      sourceRequestId: base.requestId,
      sourceChannelId: base.channelId,
      createdAtMs: base.completedAt,
      maxAttempts: 5,
    };
    const record = createTurnRecord({
      backgroundWorkHandoff: { schemaVersion: 1, jobs: [job] },
    });
    const turnRecordStore = openStore(sessionsDir);

    await turnRecordStore.append(record);
    expect(await turnRecordStore.readBack(record.channelId, 5)).toEqual([record]);
    await expect(turnRecordStore.append(createTurnRecord({
      turnId: backfillLegacyTurnId('different-turn'),
      backgroundWorkHandoff: { schemaVersion: 1, jobs: [job] },
    }))).rejects.toThrow('does not bind to its owning turn');
  });

  it('round-trips the typed content-free parent-turn continuation stop', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-continuation-stop-'));
    const record = createTurnRecord({
      status: 'failed',
      assistantMessage: undefined,
      continuationStop: {
        schemaVersion: 1,
        reason: 'wall_clock_limit',
        outcome: 'failed',
        promptEntries: 9,
        maxPromptEntries: 36,
        elapsedMs: 300_000,
        maxWallTimeMs: 300_000,
      },
    });
    const turnRecordStore = openStore(sessionsDir);

    await turnRecordStore.append(record);

    expect(await turnRecordStore.readBack(record.channelId, 5)).toEqual([record]);
    expect(JSON.stringify(record.continuationStop)).not.toContain(record.userMessage.content);
  });

  it('keeps why somebody ended a turn, and refuses a reason it does not know or on a turn that was completed', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-called-off-'));
    const record = createTurnRecord({ status: 'failed', assistantMessage: undefined, calledOff: 'withdrawn' });
    const turnRecordStore = openStore(sessionsDir);

    await turnRecordStore.append(record);

    expect(await turnRecordStore.readBack(record.channelId, 5)).toEqual([record]);
    for (const wrong of [{ calledOff: 'bored' }, { calledOff: '' }, { status: 'completed' }]) {
      expect(() => normalizeTurnRecord({ ...record, ...wrong }, record.channelId)).toThrow('"calledOff"');
    }
  });

  it('round-trips a durable satellite/place location', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-location-'));
    const record = createTurnRecord({
      location: { placeId: 'living_room', satelliteId: 'pi-voice' },
    });
    const turnRecordStore = openStore(sessionsDir);

    await turnRecordStore.append(record);

    const read = await turnRecordStore.readBack(record.channelId, 5);
    expect(read).toEqual([record]);
    expect(read[0]?.location).toEqual({ placeId: 'living_room', satelliteId: 'pi-voice' });
  });

  it('round-trips a durable ICP suppression correlation', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-icp-correlation-'));
    const companionA = '11111111-1111-4111-8111-111111111111';
    const companionB = '22222222-2222-4222-8222-222222222222';
    const channelId = `companion-dm:${companionA}:${companionB}`;
    const turnId = '019d2326-d9e1-701d-bcee-250d2cbb0e4e';
    const requestId = 'companion-reply-11111111-1111-4111-8111-111111111111-prior-turn';
    const record = createTurnRecord({
      channelId,
      channelType: 'companion',
      turnId,
      requestId,
      assistantMessage: undefined,
      icpCorrelation: {
        conversationId: '33333333-3333-4333-8333-333333333333',
        rootInitiationId: '44444444-4444-4444-8444-444444444444',
        initiatedByCompanionId: companionA,
        localCompanionId: companionB,
        peerCompanionId: companionA,
        peerContactId: 'contact-a',
        channelId,
        turnId,
        messageId: requestId,
        requestId,
        chargeLane: 'companion_social',
        surface: 'companion_dm',
        costPurpose: 'conversation_turn',
        costOriginStage: 'reply',
        fatigueDecision: 'suppress',
        fatigueReasonCode: 'fatigue_exhausted',
      },
    });
    const turnRecordStore = openStore(sessionsDir);

    await turnRecordStore.append(record);

    expect(await turnRecordStore.readBack(channelId, 5)).toEqual([record]);
  });

  it('omits location for turns that carried no place binding (legacy rows load fine)', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-nolocation-'));
    const record = createTurnRecord();
    const turnRecordStore = openStore(sessionsDir);

    await turnRecordStore.append(record);

    const read = await turnRecordStore.readBack(record.channelId, 5);
    expect(read).toEqual([record]);
    expect(read[0]).not.toHaveProperty('location');
  });

  it('round-trips assistant runtime fallback provenance', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-runtime-fallback-'));
    const record = createTurnRecord({
      assistantMessage: {
        role: 'assistant',
        content: 'The image reader failed before I could inspect the attachment.',
        timestamp: 1_742_000_000_500,
        runtimeFallbackProvenance: {
          schemaVersion: 1,
          authoredBy: 'runtime',
          model: 'runtime-fallback',
          strategy: 'runtime_nonfabricating_notice',
        },
      },
    });
    const turnRecordStore = openStore(sessionsDir);

    await turnRecordStore.append(record);

    expect(await turnRecordStore.readBack(record.channelId, 5)).toEqual([record]);
  });
});

const ROTATION_CHANNEL = 'psfn-amica:rotation:pi5';

function sequencedRecord(index: number, channelId = ROTATION_CHANNEL): TurnRecord {
  const startedAt = 1_742_000_000_000 + index * 1_000;
  return createTurnRecord({
    channelId,
    requestId: `req-${index}`,
    startedAt,
    completedAt: startedAt + 500,
    userMessage: {
      role: 'user',
      content: `message-${index}`,
      timestamp: startedAt,
      authorId: 'device',
      authorName: 'Device',
    },
    assistantMessage: {
      role: 'assistant',
      content: `reply-${index}`,
      timestamp: startedAt + 500,
      authorId: 'companion',
      authorName: 'Companion',
    },
  });
}

describe('turn-records rotation', () => {
  it('rotates past the cap and reads records spanning segment boundaries in order', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-rotation-'));
    const store = openStore(sessionsDir, { segmentMaxBytes: 10 });

    const records = [0, 1, 2, 3].map((i) => sequencedRecord(i));
    for (const record of records) await store.append(record);

    // A tiny cap forces a rotation on every append after the first, so multiple
    // numbered segments plus an active file must exist.
    const dir = join(sessionsDir, TURN_RECORDS_DIR);
    const sanitized = sanitizeChannelId(ROTATION_CHANNEL);
    const names = readdirSync(dir);
    expect(names).toContain(`${sanitized}.jsonl`);
    const segmentNames = names.filter((n) => /\.\d{5}\.jsonl$/.test(n));
    expect(segmentNames.length).toBeGreaterThanOrEqual(2);

    // The stream reads as one logical sequence across every segment, oldest-first.
    expect(await store.readBack(ROTATION_CHANNEL, 10)).toEqual(records);

    // A limit smaller than the total returns only the newest, still ordered.
    expect(await store.readBack(ROTATION_CHANNEL, 2)).toEqual([records[2], records[3]]);
  });

  it('reads correctly from a pre-existing file larger than the cap and rotates on next append', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-oversized-'));
    // Build one oversized active file BEFORE any rotation knowledge exists.
    const bigStore = openStore(sessionsDir, {
      segmentMaxBytes: 1024 * 1024,
    });
    const existing = [0, 1, 2, 3, 4].map((i) => sequencedRecord(i));
    for (const record of existing) await bigStore.append(record);

    const activePath = activeSegmentPathFor(sessionsDir, ROTATION_CHANNEL);
    const oversizedBytes = statSync(activePath).size;
    expect(oversizedBytes).toBeGreaterThan(0);

    // Reads work on the oversized file regardless of the (now smaller) cap.
    const smallCapStore = openStore(sessionsDir, {
      segmentMaxBytes: 8,
    });
    expect(await smallCapStore.readBack(ROTATION_CHANNEL, 10)).toEqual(existing);

    // Next append notices the oversized active file and rotates it into a segment.
    const next = sequencedRecord(5);
    await smallCapStore.append(next);
    const dir = join(sessionsDir, TURN_RECORDS_DIR);
    const sanitized = sanitizeChannelId(ROTATION_CHANNEL);
    expect(readdirSync(dir).some((n) => new RegExp(`^${sanitized}\\.\\d{5}\\.jsonl$`).test(n))).toBe(true);
    expect(await smallCapStore.readBack(ROTATION_CHANNEL, 10)).toEqual([...existing, next]);
  });

  it('directly exercises rotation via appendTurnRecordWithRotation', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-direct-'));
    appendTurnRecordWithRotation(sessionsDir, sequencedRecord(0), 8);
    appendTurnRecordWithRotation(sessionsDir, sequencedRecord(1), 8);

    const dir = join(sessionsDir, TURN_RECORDS_DIR);
    const sanitized = sanitizeChannelId(ROTATION_CHANNEL);
    expect(readdirSync(dir).filter((n) => new RegExp(`^${sanitized}\\.\\d{5}\\.jsonl$`).test(n)).length)
      .toBe(1);
    expect(await openStore(sessionsDir).readBack(ROTATION_CHANNEL, 5)).toEqual([
      sequencedRecord(0),
      sequencedRecord(1),
    ]);
  });
});

describe('a record file whose last line was cut off', () => {
  it.each([
    ['in the middle of the record', 20],
    ['right before its end of line', 1],
  ])('%s gets the next record on a line of its own', (_where, missingBytes) => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-cut-off-'));
    const activePath = activeSegmentPathFor(sessionsDir, ROTATION_CHANNEL);
    appendTurnRecordWithRotation(sessionsDir, sequencedRecord(0), 1 << 26);
    truncateSync(activePath, statSync(activePath).size - missingBytes);
    const cutOff = readFileSync(activePath, 'utf-8');

    appendTurnRecordWithRotation(sessionsDir, sequencedRecord(1), 1 << 26);
    appendTurnRecordWithRotation(sessionsDir, sequencedRecord(2), 1 << 26);

    const [first, ...next] = readFileSync(activePath, 'utf-8').split('\n');
    expect(first).toBe(cutOff);
    expect(next).toEqual([...[1, 2].map(index => JSON.stringify(sequencedRecord(index))), '']);
  });
});

describe('turn-records rotation beside other writers (hgw3 review findings)', () => {
  it('rotates around a pre-existing destination segment without clobbering it', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-preexisting-'));
    const dir = join(sessionsDir, TURN_RECORDS_DIR);
    const sanitized = sanitizeChannelId(ROTATION_CHANNEL);

    // A completed segment already occupies the first number (e.g. written by
    // another process); its bytes must survive the next rotation untouched.
    const preexisting = `${JSON.stringify(sequencedRecord(90))}\n`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${sanitized}.00001.jsonl`), preexisting, 'utf-8');

    const store = openStore(sessionsDir, { segmentMaxBytes: 8 });
    await store.append(sequencedRecord(0));
    await store.append(sequencedRecord(1)); // triggers rotation of record 0

    expect(readFileSync(join(dir, `${sanitized}.00001.jsonl`), 'utf-8')).toBe(preexisting);
    expect(readFileSync(join(dir, `${sanitized}.00002.jsonl`), 'utf-8')).toContain('"message-0"');
    expect(await store.readBack(ROTATION_CHANNEL, 10)).toEqual([
      sequencedRecord(90),
      sequencedRecord(0),
      sequencedRecord(1),
    ]);
  });

  it('retries with the next number when a concurrent writer claims the destination between scan and link', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-linkrace-'));
    const dir = join(sessionsDir, TURN_RECORDS_DIR);
    const sanitized = sanitizeChannelId(ROTATION_CHANNEL);
    const store = openStore(sessionsDir, { segmentMaxBytes: 8 });
    await store.append(sequencedRecord(0));

    // Arm the race: the first exclusive-create attempt finds the destination
    // freshly claimed by "another writer" and must NOT clobber it.
    const claimed = `${JSON.stringify(sequencedRecord(91))}\n`;
    fsFaults.linkSyncClaim.remaining = 1;
    fsFaults.linkSyncClaim.claimContent = claimed;

    await store.append(sequencedRecord(1)); // rotation collides, then retries

    expect(readFileSync(join(dir, `${sanitized}.00001.jsonl`), 'utf-8')).toBe(claimed);
    expect(readFileSync(join(dir, `${sanitized}.00002.jsonl`), 'utf-8')).toContain('"message-0"');
    expect(await store.readBack(ROTATION_CHANNEL, 10)).toEqual([
      sequencedRecord(91),
      sequencedRecord(0),
      sequencedRecord(1),
    ]);
  });

  it('completes an interrupted rotation (active hard-linked to a segment) without duplicating records', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-interrupted-'));
    const dir = join(sessionsDir, TURN_RECORDS_DIR);
    const sanitized = sanitizeChannelId(ROTATION_CHANNEL);
    const store = openStore(sessionsDir, { segmentMaxBytes: 8 });
    await store.append(sequencedRecord(0));

    // Simulate a crash between linkSync and unlinkSync: the active name and a
    // segment name now point at the same inode.
    const activePath = activeSegmentPathFor(sessionsDir, ROTATION_CHANNEL);
    linkSync(activePath, join(dir, `${sanitized}.00001.jsonl`));

    // Reads must not double-count the shared inode.
    expect(await store.readBack(ROTATION_CHANNEL, 10)).toEqual([sequencedRecord(0)]);

    // The next over-cap append completes the rotation (drops the active name)
    // instead of linking the same content under a second segment number.
    await store.append(sequencedRecord(1));
    expect(existsSync(join(dir, `${sanitized}.00002.jsonl`))).toBe(false);
    expect(await store.readBack(ROTATION_CHANNEL, 10)).toEqual([
      sequencedRecord(0),
      sequencedRecord(1),
    ]);
  });

});

function buildToolDefinitions(marker: string): ToolSchema[] {
  return [
    {
      name: `fixture_tool_${marker}`,
      description: `Fixture tool ${marker} description.`,
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Generic fixture query.' } },
        required: ['query'],
      },
    },
  ];
}

function buildSnapshotWithPlan(record: TurnRecord, toolDefinitions: ToolSchema[]): TurnSnapshotRecord {
  return {
    turnId: record.turnId,
    requestId: record.requestId,
    channelId: record.channelId,
    capturedAt: record.startedAt,
    trustLevel: 'regular',
    plan: {
      schemaVersion: 1,
      blocks: [],
      variables: {},
      messages: [],
      toolDefinitions,
      scope: { scopeKey: 'dm:fixture', kind: 'dm' },
    } as unknown as TurnSnapshotRecord['plan'],
  };
}

function createSnapshotTurnRecord(
  toolDefinitions: ToolSchema[],
  overrides: Partial<TurnRecord> = {},
): TurnRecord {
  const record = createTurnRecord(overrides);
  return {
    ...record,
    observability: {
      stages: [],
      retrievals: [],
      snapshot: buildSnapshotWithPlan(record, toolDefinitions),
    },
  };
}

function tooldefsDir(sessionsDir: string): string {
  return join(sessionsDir, '_turn_records', '_shared', 'tooldefs');
}


describe('turn-records content-addressed tool definitions (bead hgw3.3)', () => {
  it('persists toolDefinitionsRef with the defs in the sidecar and resolves transparently on read', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-tooldefs-'));
    const record = createSnapshotTurnRecord(buildToolDefinitions('alpha'));
    const store = openStore(sessionsDir);

    await store.append(record);

    const rawLine = readFileSync(join(sessionsDir, '_turn_records', 'psfn-amica%3Atest%3Api5.jsonl'), 'utf-8');
    expect(rawLine).toContain('"toolDefinitionsRef"');
    expect(rawLine).not.toContain('fixture_tool_alpha');
    const sidecarFiles = readdirSync(tooldefsDir(sessionsDir));
    expect(sidecarFiles).toHaveLength(1);

    expect(await store.readBack(record.channelId, 5)).toEqual([record]);
  });

  it('stores identical tool-definition sets once and distinct sets separately', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-tooldefs-dedupe-'));
    const store = openStore(sessionsDir);
    const sharedDefs = buildToolDefinitions('shared');

    await store.append(createSnapshotTurnRecord(sharedDefs, { requestId: 'req-1' }));
    await store.append(createSnapshotTurnRecord(sharedDefs, {
      requestId: 'req-2',
      turnId: '019d2326-d9e1-701d-bcee-250d2cbb0e4f',
    }));
    expect(readdirSync(tooldefsDir(sessionsDir))).toHaveLength(1);

    await store.append(createSnapshotTurnRecord(buildToolDefinitions('other'), {
      requestId: 'req-3',
      turnId: '019d2326-d9e1-701d-bcee-250d2cbb0e50',
    }));
    expect(readdirSync(tooldefsDir(sessionsDir))).toHaveLength(2);
  });

  it('is write-once: an existing hash file is never rewritten, and hash mismatches fail loudly', () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-tooldefs-once-'));
    const sharedStore = createTurnRecordSharedStore(join(sessionsDir, '_turn_records'));
    const defs = buildToolDefinitions('immutable');

    const hash = sharedStore.internToolDefinitions(defs);
    const path = join(tooldefsDir(sessionsDir), `${hash}.json`);
    const sentinel = JSON.stringify(buildToolDefinitions('tampered'));
    writeFileSync(path, sentinel, 'utf-8');

    // Interning the same set again skips the write (the file already exists).
    expect(sharedStore.internToolDefinitions(defs)).toBe(hash);
    expect(readFileSync(path, 'utf-8')).toBe(sentinel);

    // A fresh store hits the disk and fails closed on the content mismatch.
    const freshStore = createTurnRecordSharedStore(join(sessionsDir, '_turn_records'));
    expect(() => freshStore.resolveToolDefinitions(hash)).toThrow(/corrupt/);
  });

  it('fails closed when interning against an existing sidecar whose content no longer matches its hash', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-tooldefs-tampered-intern-'));
    const sharedStore = createTurnRecordSharedStore(join(sessionsDir, '_turn_records'));
    const defs = buildToolDefinitions('verified');

    const hash = sharedStore.internToolDefinitions(defs);
    writeFileSync(
      join(tooldefsDir(sessionsDir), `${hash}.json`),
      JSON.stringify(buildToolDefinitions('rewritten')),
      'utf-8',
    );

    // A fresh process (cache miss) must verify the existing file and refuse to
    // keep referencing content-addressed data that was rewritten underneath it.
    const freshStore = createTurnRecordSharedStore(join(sessionsDir, '_turn_records'));
    expect(() => freshStore.internToolDefinitions(defs))
      .toThrow(/corrupt.*does not match ref/);

    // Appends through a fresh port fail closed the same way instead of
    // emitting records whose ref every fresh reader would then choke on.
    const freshPort = openStore(sessionsDir);
    await expect(freshPort.append(createSnapshotTurnRecord(defs)))
      .rejects.toThrow(/corrupt.*does not match ref/);
  });

  it('fails loudly on a dangling toolDefinitionsRef', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-tooldefs-dangling-'));
    const record = createSnapshotTurnRecord(buildToolDefinitions('gone'));
    await openStore(sessionsDir).append(record);

    const [sidecarFile] = readdirSync(tooldefsDir(sessionsDir));
    rmSync(join(tooldefsDir(sessionsDir), sidecarFile!));

    // Fresh port: no in-memory memoization of the interned set.
    const freshStore = openStore(sessionsDir);
    await expect(freshStore.readBack(record.channelId, 5))
      .rejects.toThrow(/toolDefinitionsRef .* is dangling/);
  });

  it('rejects a record carrying both inline toolDefinitions and a ref', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-tooldefs-ambiguous-'));
    const record = createSnapshotTurnRecord(buildToolDefinitions('both'));
    const store = openStore(sessionsDir);
    await store.append(record);

    const path = join(sessionsDir, '_turn_records', 'psfn-amica%3Atest%3Api5.jsonl');
    const persisted = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    const snapshot = (persisted.observability as Record<string, unknown>).snapshot as Record<string, unknown>;
    const plan = snapshot.plan as Record<string, unknown>;
    plan.toolDefinitions = buildToolDefinitions('both');
    writeFileSync(path, `${JSON.stringify(persisted)}\n`, 'utf-8');

    await expect(openStore(sessionsDir).readBack(record.channelId, 5))
      .rejects.toThrow(/both inline toolDefinitions/);
  });

  it('reads old fat records (inline defs, wire messages, activeTools) exactly as written', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-fat-compat-'));
    const defs = buildToolDefinitions('fat');
    const record = createSnapshotTurnRecord(defs);
    const snapshot = record.observability!.snapshot! as TurnSnapshotRecord & Record<string, unknown>;
    snapshot.promptContext = {
      currentTurnInput: 'fixture input',
      providerObservability: {
        routeKind: 'registered_model',
        requestedProvider: 'fixture-provider',
        requestedModel: 'fixture-model',
        backendProvider: 'fixture-provider',
        backendModel: 'fixture-model',
        backendApi: 'anthropic-messages',
        systemRole: {
          transport: 'anthropic_system',
          supportsSystemRole: true,
          supportsDeveloperRole: false,
          usesOutOfBandSystemPrompt: false,
        },
        promptCaching: { configured: false, engaged: false },
        providerWireMessages: [
          { role: 'system', source: 'system_prompt', content: 'fixture system prompt' },
          { role: 'user', source: 'message', content: 'fixture input' },
        ],
      },
    };
    snapshot.toolContext = { activeTools: buildToolDefinitions('fat') };

    // Historical fat line: written directly, bypassing the slimming append.
    const path = join(sessionsDir, '_turn_records', 'psfn-amica%3Atest%3Api5.jsonl');
    mkdirSync(join(sessionsDir, '_turn_records'), { recursive: true });
    appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf-8');

    const [readBack] = await openStore(sessionsDir).readBack(record.channelId, 5);
    expect(readBack).toEqual(record);
    const readSnapshot = readBack!.observability!.snapshot!;
    expect(readSnapshot.promptContext?.providerObservability?.providerWireMessages).toHaveLength(2);
    expect(readSnapshot.toolContext?.activeTools?.[0]?.name).toBe('fixture_tool_fat');
    expect(readSnapshot.plan?.toolDefinitions[0]?.name).toBe('fixture_tool_fat');
  });
});

function wirebodiesDir(sessionsDir: string): string {
  return join(sessionsDir, '_turn_records', '_shared', 'wirebodies');
}

function createWireCaptureTurnRecord(
  body: unknown,
  overrides: Partial<TurnRecord> = {},
): TurnRecord {
  const record = createSnapshotTurnRecord(buildToolDefinitions('wire'), overrides);
  const snapshot = record.observability!.snapshot! as TurnSnapshotRecord & Record<string, unknown>;
  snapshot.promptContext = {
    currentTurnInput: 'wire fixture input',
    providerObservability: {
      routeKind: 'registered_model',
      requestedProvider: 'fixture-provider',
      requestedModel: 'fixture-model',
      backendProvider: 'fixture-provider',
      backendModel: 'fixture-model',
      backendApi: 'anthropic-messages',
      systemRole: {
        transport: 'anthropic_system',
        supportsSystemRole: true,
        supportsDeveloperRole: false,
        usesOutOfBandSystemPrompt: false,
      },
      promptCaching: { configured: false, engaged: false },
      capturedWirePayload: {
        api: 'anthropic-messages',
        model: 'fixture-model',
        capturedAtMs: 1_700_000_000_000,
        byteLength: Buffer.byteLength(JSON.stringify(body), 'utf8'),
        toolCount: 2,
        body,
      },
    },
  };
  return record;
}

/**
 * Byte-identity is the turn-record STORE PORT contract: with no L0 access and no
 * redaction, the port round-trips the captured body verbatim from the sidecar.
 * CogSec redaction gating of the wire body (bead psfn-framework-eb14) lives one
 * layer up, at the SessionManager store read boundary (resolveTurnRecordSessionEntries
 * → gateRenderedViews), which owns L0 tombstone authority; a body is withheld
 * there only when a source L0 entry it embedded is redacted/removed. These
 * port-level tests therefore stay byte-identical — the gated contract reduces to
 * "verbatim" whenever nothing is redacted. See store-turn-record-session-refs.test.ts
 * for the redaction-gating coverage.
 */
describe('turn-records content-addressed captured wire payload (bead hgw3-80f6)', () => {
  const wireBody = {
    model: 'fixture-model',
    max_tokens: 1024,
    system: 'a big static system prompt',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'search', input_schema: {} }, { name: 'recall', input_schema: {} }],
  };

  it('persists bodyRef with the body in the sidecar, keeps the summary inline, and resolves on read', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-wire-'));
    const record = createWireCaptureTurnRecord(wireBody);
    const store = openStore(sessionsDir);

    await store.append(record);

    const rawLine = readFileSync(join(sessionsDir, '_turn_records', 'psfn-amica%3Atest%3Api5.jsonl'), 'utf-8');
    expect(rawLine).toContain('"bodyRef"');
    // The big body left the hot JSONL; the summary attestation stays inline.
    expect(rawLine).not.toContain('a big static system prompt');
    expect(rawLine).toContain('"byteLength"');
    expect(rawLine).toContain('"toolCount":2');
    expect(readdirSync(wirebodiesDir(sessionsDir))).toHaveLength(1);

    // Read restores the inline body transparently — byte-identical round-trip.
    expect(await store.readBack(record.channelId, 5)).toEqual([record]);
    const [readBack] = await store.readBack(record.channelId, 5);
    const captured = readBack!.observability!.snapshot!.promptContext?.providerObservability?.capturedWirePayload;
    expect(JSON.stringify(captured?.body)).toBe(JSON.stringify(wireBody));
  });

  it('fails loudly on a dangling bodyRef', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-wire-dangling-'));
    const record = createWireCaptureTurnRecord(wireBody);
    await openStore(sessionsDir).append(record);

    const [sidecarFile] = readdirSync(wirebodiesDir(sessionsDir));
    rmSync(join(wirebodiesDir(sessionsDir), sidecarFile!));

    const freshStore = openStore(sessionsDir);
    await expect(freshStore.readBack(record.channelId, 5))
      .rejects.toThrow(/bodyRef .* is dangling/);
  });

  it('keeps no body in memory, neither after writing nor after reading it', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-wire-memory-'));
    const record = createWireCaptureTurnRecord(wireBody);
    const store = openStore(sessionsDir);
    await store.append(record);
    expect(await store.readBack(record.channelId, 5)).toEqual([record]);

    const [sidecarFile] = readdirSync(wirebodiesDir(sessionsDir));
    rmSync(join(wirebodiesDir(sessionsDir), sidecarFile!));

    await expect(store.readBack(record.channelId, 5)).rejects.toThrow(/bodyRef .* is dangling/);
  });

  it('checks a stored body before a second record refers to it', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-wire-rewritten-'));
    const store = openStore(sessionsDir);
    await store.append(createWireCaptureTurnRecord(wireBody));
    const [sidecarFile] = readdirSync(wirebodiesDir(sessionsDir));
    writeFileSync(join(wirebodiesDir(sessionsDir), sidecarFile!), '{"model":"another"}', 'utf-8');

    await expect(store.append(createWireCaptureTurnRecord(wireBody))).rejects.toThrow(/is corrupt/);
  });

  it('rejects a record carrying both an inline body and a bodyRef', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-wire-ambiguous-'));
    const record = createWireCaptureTurnRecord(wireBody);
    const store = openStore(sessionsDir);
    await store.append(record);

    const path = join(sessionsDir, '_turn_records', 'psfn-amica%3Atest%3Api5.jsonl');
    const persisted = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    const snapshot = (persisted.observability as Record<string, unknown>).snapshot as Record<string, unknown>;
    const promptContext = snapshot.promptContext as Record<string, unknown>;
    const providerObservability = promptContext.providerObservability as Record<string, unknown>;
    (providerObservability.capturedWirePayload as Record<string, unknown>).body = wireBody;
    writeFileSync(path, `${JSON.stringify(persisted)}\n`, 'utf-8');

    await expect(openStore(sessionsDir).readBack(record.channelId, 5))
      .rejects.toThrow(/both an inline body and bodyRef/);
  });
});

function staticpromptsDir(sessionsDir: string): string {
  return join(sessionsDir, '_turn_records', '_shared', 'staticprompts');
}

function buildStaticPrefixTemplate(marker: string): string {
  // A realistically-sized, session-stable static prefix: the amplified,
  // byte-identical-across-turns material bead auiu content-addresses.
  return [
    `<character marker="${marker}">`,
    'You are a long-lived companion. Your identity lives in data, not weights.',
    ...Array.from({ length: 40 }, (_, index) => `Static operator directive line ${index}: {{companion_name}} holds continuity.`),
    '</character>',
  ].join('\n');
}

function createStaticPromptTurnRecord(
  template: string,
  overrides: Partial<TurnRecord> = {},
): TurnRecord {
  const record = createSnapshotTurnRecord(buildToolDefinitions('static'), overrides);
  const snapshot = record.observability!.snapshot! as TurnSnapshotRecord & Record<string, unknown>;
  snapshot.prompt = {
    staticPrefixTemplate: template,
    dynamicSuffixTemplate: 'Per-turn dynamic suffix for {{channel_id}}.',
    staticHash: 'fixture-static-hash',
    versionPointer: 'fixture-version-pointer',
  } as unknown as TurnSnapshotRecord['prompt'];
  return record;
}

describe('turn-records content-addressed static prompt prefix (bead auiu)', () => {
  it('persists staticPrefixTemplateRef, drops the inline template, and resolves byte-identically on read', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-static-'));
    const template = buildStaticPrefixTemplate('alpha');
    const record = createStaticPromptTurnRecord(template);
    const store = openStore(sessionsDir);

    await store.append(record);

    const rawLine = readFileSync(join(sessionsDir, '_turn_records', 'psfn-amica%3Atest%3Api5.jsonl'), 'utf-8');
    expect(rawLine).toContain('"staticPrefixTemplateRef"');
    // The big session-stable template left the hot JSONL.
    expect(rawLine).not.toContain('Static operator directive line 0');
    expect(rawLine).not.toContain(template);
    // The per-turn dynamic suffix stays inline (non-goal).
    expect(rawLine).toContain('Per-turn dynamic suffix');
    expect(readdirSync(staticpromptsDir(sessionsDir))).toHaveLength(1);

    // Read restores the inline template transparently — byte-identical round-trip.
    expect(await store.readBack(record.channelId, 5)).toEqual([record]);
    const [readBack] = await store.readBack(record.channelId, 5);
    expect(readBack!.observability!.snapshot!.prompt?.staticPrefixTemplate).toBe(template);
  });

  it('stores an identical static prefix once and distinct prefixes separately', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-static-dedupe-'));
    const store = openStore(sessionsDir);
    const shared = buildStaticPrefixTemplate('shared');

    await store.append(createStaticPromptTurnRecord(shared, { requestId: 'req-1' }));
    await store.append(createStaticPromptTurnRecord(shared, {
      requestId: 'req-2',
      turnId: '019d2326-d9e1-701d-bcee-250d2cbb0e4f',
    }));
    expect(readdirSync(staticpromptsDir(sessionsDir))).toHaveLength(1);

    await store.append(createStaticPromptTurnRecord(buildStaticPrefixTemplate('other'), {
      requestId: 'req-3',
      turnId: '019d2326-d9e1-701d-bcee-250d2cbb0e50',
    }));
    expect(readdirSync(staticpromptsDir(sessionsDir))).toHaveLength(2);
  });

  it('fails loudly on a dangling staticPrefixTemplateRef', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-static-dangling-'));
    const record = createStaticPromptTurnRecord(buildStaticPrefixTemplate('gone'));
    await openStore(sessionsDir).append(record);

    const [sidecarFile] = readdirSync(staticpromptsDir(sessionsDir));
    rmSync(join(staticpromptsDir(sessionsDir), sidecarFile!));

    const freshStore = openStore(sessionsDir);
    await expect(freshStore.readBack(record.channelId, 5))
      .rejects.toThrow(/staticPrefixTemplateRef .* is dangling/);
  });

  it('rejects a record carrying both an inline template and a staticPrefixTemplateRef', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-static-ambiguous-'));
    const record = createStaticPromptTurnRecord(buildStaticPrefixTemplate('both'));
    const store = openStore(sessionsDir);
    await store.append(record);

    const path = join(sessionsDir, '_turn_records', 'psfn-amica%3Atest%3Api5.jsonl');
    const persisted = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
    const snapshot = (persisted.observability as Record<string, unknown>).snapshot as Record<string, unknown>;
    (snapshot.prompt as Record<string, unknown>).staticPrefixTemplate = buildStaticPrefixTemplate('both');
    writeFileSync(path, `${JSON.stringify(persisted)}\n`, 'utf-8');

    await expect(openStore(sessionsDir).readBack(record.channelId, 5))
      .rejects.toThrow(/both an inline staticPrefixTemplate/);
  });

  it('fails closed when interning against a static-prefix sidecar that was rewritten', () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-static-tampered-'));
    const sharedStore = createTurnRecordSharedStore(join(sessionsDir, '_turn_records'));
    const template = buildStaticPrefixTemplate('verified');

    const hash = sharedStore.internStaticPrompt(template);
    writeFileSync(
      join(staticpromptsDir(sessionsDir), `${hash}.json`),
      JSON.stringify(buildStaticPrefixTemplate('rewritten')),
      'utf-8',
    );

    const freshStore = createTurnRecordSharedStore(join(sessionsDir, '_turn_records'));
    expect(() => freshStore.internStaticPrompt(template))
      .toThrow(/corrupt.*does not match ref/);
    expect(() => freshStore.resolveStaticPrompt(hash)).toThrow(/corrupt/);
  });

  it('reads old fat records with an inline staticPrefixTemplate exactly as written', async () => {
    const sessionsDir = mkdtempSync(join(tmpdir(), 'psfn-turn-records-static-fat-compat-'));
    const template = buildStaticPrefixTemplate('fat');
    const record = createStaticPromptTurnRecord(template);

    // Historical fat line: written directly, bypassing the slimming append.
    const path = join(sessionsDir, '_turn_records', 'psfn-amica%3Atest%3Api5.jsonl');
    mkdirSync(join(sessionsDir, '_turn_records'), { recursive: true });
    appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf-8');

    const [readBack] = await openStore(sessionsDir).readBack(record.channelId, 5);
    expect(readBack).toEqual(record);
    expect(readBack!.observability!.snapshot!.prompt?.staticPrefixTemplate).toBe(template);
    // No sidecar was created for a directly-written fat record.
    expect(existsSync(staticpromptsDir(sessionsDir))).toBe(false);
  });
});
