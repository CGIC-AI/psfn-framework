import { describe, expect, it } from 'vitest';
import { backfillLegacyTurnId } from '../../core/turns/id.js';
import type { TurnID, TurnRecord } from '../../shared/contracts/runtime.js';
import { DUPLICATE_TOOL_CALL_SKIP_RESULT } from '../../shared/contracts/tool-call-outcome.js';
import { recordedTurn } from '../../test-support/recorded-turns.js';
import { settleTurnRecordTexts, turnRecordRowsOfLine, type TurnRecordRow } from './turn-record-rows.js';

const CHANNEL = 'api:rows';
const FIRST = '019d2326-d9e1-701d-bcee-250d2cbb0e41';
const SECOND = '019d2326-d9e1-701d-bcee-250d2cbb0e42';

function recordOf(turnId: string, overrides: Partial<TurnRecord> = {}): TurnRecord {
  return recordedTurn(0, {
    channelId: CHANNEL,
    turnId: turnId as TurnID,
    requestId: `request-${turnId}`,
    userMessage: { role: 'user', content: 'what was said', timestamp: 1_742_000_000_000, sessionEntryId: 1 },
    assistantMessage: { role: 'assistant', content: 'what was answered', timestamp: 1_742_000_000_500, sessionEntryId: 2 },
    ...overrides,
  });
}

function rowsOf(line: string, offset = 100): TurnRecordRow[] {
  const bytes = Buffer.from(line);
  return turnRecordRowsOfLine(bytes, CHANNEL, { offset, bytes: bytes.length });
}

/** What a row says about whose line it is. */
function claimOf({ offset, bytes, turnId, record }: TurnRecordRow): object {
  return { offset, bytes, turnId, isReadable: record !== null };
}

describe('the row of a recorded turn', () => {
  it('holds neither a text nor anything that was captured beside its texts', () => {
    const [row] = rowsOf(JSON.stringify(recordOf(FIRST, {
      toolCalls: [{ toolName: 'search', toolCallId: 'call-1', arguments: { q: 'asked for' }, resultText: 'found it', isError: false }],
      observability: {
        stages: [],
        retrievals: [],
        snapshot: {
          turnId: FIRST,
          requestId: `request-${FIRST}`,
          channelId: CHANNEL,
          capturedAt: 1_742_000_000_000,
          trustLevel: 'regular',
          sessionContext: { channelId: 'api:chat', recentEntries: [{ id: 1, content: 'what was said' }] },
        },
      } as unknown as TurnRecord['observability'],
    })));

    expect(row).toMatchObject({
      turnId: FIRST,
      logicalSessionId: CHANNEL,
      completedAt: 1_742_000_000_500,
      chatChannelId: 'api:chat',
      userEntryId: 1,
      assistantEntryId: 2,
      userText: 'what was said',
      assistantText: 'what was answered',
    });
    for (const text of ['what was said', 'what was answered', 'asked for', 'found it']) {
      expect(row!.record).not.toContain(text);
    }
  });

  it.each([
    [{ isError: true, resultText: DUPLICATE_TOOL_CALL_SKIP_RESULT }, 'duplicate_skip'],
    [{ isError: true, details: { policyDenied: true } }, 'policy_denial'],
    [{ isError: true }, 'execution_failure'],
    [{ outcome: 'content_withheld', isError: false }, 'content_withheld'],
    [{}, undefined],
  ])('keeps how a tool call ended, also where only its result says so: %j', (call, outcome) => {
    const [row] = rowsOf(JSON.stringify(recordOf(FIRST, {
      toolCalls: [{ toolName: 'search', ...call }] as TurnRecord['toolCalls'],
    })));

    expect((JSON.parse(row!.record!) as TurnRecord).toolCalls[0]?.outcome).toBe(outcome);
  });

  it('leaves the texts of a record without message ids to its file', () => {
    const record = recordOf(FIRST);
    delete record.userMessage.sessionEntryId;
    delete record.assistantMessage!.sessionEntryId;

    expect(rowsOf(JSON.stringify(record))[0]).toMatchObject({ turnId: FIRST, userText: null, assistantText: null });
  });
});

describe('a line that cannot be read', () => {
  const whole = JSON.stringify(recordOf(SECOND));

  it('still counts for the turn it names', () => {
    const [row] = rowsOf(JSON.stringify({ schemaVersion: 1, turnId: FIRST, broken: true }));
    expect(row).toMatchObject({ turnId: FIRST, record: null, userText: null, assistantText: null });
  });

  it('counts for no particular turn when it does not say', () => {
    expect(rowsOf('this is no json').map(claimOf)).toEqual([{ offset: 100, bytes: 15, turnId: null, isReadable: false }]);
    expect(rowsOf('{"hello":"world"}')[0]).toMatchObject({ turnId: null, record: null });
  });

  it('counts for the turn whose id stands whole before the cut', () => {
    const line = JSON.stringify(recordOf(FIRST));
    const idEnds = line.indexOf(FIRST) + FIRST.length + 1;
    expect(rowsOf(line.slice(0, idEnds))[0]).toMatchObject({ turnId: FIRST, record: null });
    expect(rowsOf(line.slice(0, idEnds - 2))[0]).toMatchObject({ turnId: null, record: null });
    expect(rowsOf(line.slice(0, -20))[0]).toMatchObject({ turnId: FIRST, record: null });
  });

  it('counts for a turn of the old form once everything stands there that its id is made of', () => {
    const { turnId: _, schemaVersion: __, ...old } = recordOf(FIRST);
    const line = JSON.stringify(old);
    const turnId = backfillLegacyTurnId(`${CHANNEL}:${old.requestId}:${String(old.startedAt)}:${String(old.completedAt)}`);
    const completedEnds = line.indexOf(`${String(old.completedAt)},`) + String(old.completedAt).length;

    expect(rowsOf(line)[0]).toMatchObject({ turnId });
    expect(rowsOf(line.slice(0, completedEnds + 1))[0]).toMatchObject({ turnId, record: null });
    // The number might have gone on.
    expect(rowsOf(line.slice(0, completedEnds))[0]).toMatchObject({ turnId: null, record: null });
  });

  it('does not take the record with it that was written behind a half one', () => {
    const half = JSON.stringify(recordOf(FIRST)).slice(0, 150);

    expect(rowsOf(half + whole).map(claimOf)).toEqual([
      { offset: 100, bytes: 150, turnId: FIRST, isReadable: false },
      { offset: 250, bytes: whole.length, turnId: SECOND, isReadable: true },
    ]);
    // Too short to say whose it was: nothing is known of that turn anyway.
    expect(rowsOf(half.slice(0, 20) + whole).map(claimOf)).toEqual([
      { offset: 120, bytes: whole.length, turnId: SECOND, isReadable: true },
    ]);
  });

  it('counts for every turn that has a broken record on it', () => {
    const half = JSON.stringify(recordOf(FIRST)).slice(0, 150);
    const broken = JSON.stringify({ schemaVersion: 1, turnId: SECOND, broken: true });

    expect(rowsOf(half + broken).map(row => row.turnId)).toEqual([FIRST, SECOND]);
    expect(rowsOf(`${half}this is no json`).map(row => row.turnId)).toEqual([FIRST]);
  });
});

describe('what the table keeps of the texts', () => {
  const [row] = rowsOf(JSON.stringify(recordOf(FIRST)));

  it('is nothing where the chat holds the same', () => {
    expect(settleTurnRecordTexts(row!, new Map([[1, '  what was said\n'], [2, 'what was answered']])))
      .toMatchObject({ userText: true, assistantText: true });
  });

  it('is its own text where the chat holds another one', () => {
    expect(settleTurnRecordTexts(row!, new Map([[1, '[a picture]\nwhat was said'], [2, 'what was answered']])))
      .toMatchObject({ userText: 'what was said', assistantText: true });
  });

  it('is nothing of a message that is no longer in the chat', () => {
    expect(settleTurnRecordTexts(row!, new Map([[2, 'what was answered']])))
      .toMatchObject({ userText: null, assistantText: true });
    expect(settleTurnRecordTexts(row!, new Map())).toMatchObject({ userText: null, assistantText: null });
  });

  it('depends on the other message where one of the two has no place in the chat', () => {
    const hidden = { ...row!, userEntryId: null };
    expect(settleTurnRecordTexts(hidden, new Map([[2, 'what was answered']])))
      .toMatchObject({ userText: 'what was said', assistantText: true });
    expect(settleTurnRecordTexts(hidden, new Map())).toMatchObject({ userText: null, assistantText: null });
  });

  it('is both texts of a turn that keeps no chat', () => {
    expect(settleTurnRecordTexts({ ...row!, userEntryId: null, assistantEntryId: null }, new Map()))
      .toMatchObject({ userText: 'what was said', assistantText: 'what was answered' });
  });
});
