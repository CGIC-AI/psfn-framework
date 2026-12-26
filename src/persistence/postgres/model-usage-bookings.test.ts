import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const database = vi.hoisted(() => ({
  /** Every statement sent, in order. */
  sent: [] as string[],
  /** The ids of the usage rows sent, in order. */
  rowIds: [] as unknown[],
  /** What the latest spend question adds to the rows of the ledger. */
  added: [] as Record<string, unknown>[],
  /** What the database answers to a usage row. */
  insert: async (): Promise<void> => undefined,
}));

vi.mock('../postgres.js', () => ({
  ensurePostgresSchemaWithAdvisoryLock: async () => undefined,
  queryOne: async (_pool: unknown, sql: string, values: unknown[]) => {
    if (!sql.includes('budget_events')) throw new Error('Not a spend question');
    database.sent.push('spend');
    database.added = JSON.parse(String(values.at(-1))) as Record<string, unknown>[];
    return undefined;
  },
  withPostgresClient: async (_pool: unknown, operation: (client: unknown) => Promise<unknown>) => await operation({
    query: async (sql: string, values: unknown[] = []) => {
      if (!sql.includes('INSERT INTO model_usage_events')) {
        if (sql.includes('pg_advisory_xact_lock')) database.sent.push('reservation');
        return { rows: sql.includes('reservation_totals') ? [{}] : [] };
      }
      database.sent.push('row');
      database.rowIds.push(values[0]);
      await database.insert();
      database.sent.push('row booked');
      return { rows: [{ id: values[0] }] };
    },
  }),
}));

import type {
  IcpConversationCostReservationInput,
  ModelUsageEventInput,
} from '../../shared/telemetry/model-usage.js';
import { PostgresModelUsageStore } from './model-usage-store.js';

const COMPANION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PEER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const RESERVATION: IcpConversationCostReservationInput = {
  logicalCallId: 'next-call',
  attempt: 1,
  projectedCostUsd: 0.01,
  correlation: {
    conversationId: '44444444-4444-4444-8444-444444444444',
    rootInitiationId: '99999999-9999-4999-8999-999999999999',
    initiatedByCompanionId: COMPANION,
    localCompanionId: COMPANION,
    peerCompanionId: PEER,
    peerContactId: `contact-${PEER}`,
    channelId: `companion-dm:${COMPANION}:${PEER}`,
    turnId: '018f22a2-52b8-7a3a-8c16-25b7b14f7082',
    messageId: 'message-next-call',
    requestId: 'request-next-call',
    chargeLane: 'companion_social',
    surface: 'companion_dm',
    costPurpose: 'conversation_turn',
    costOriginStage: 'reply',
    fatigueDecision: 'allow',
  },
  policy: {
    enabled: true,
    warningThresholdUsd: 0.8,
    hardLimitUsd: 1,
    finalCloseoutReserveUsd: 0.2,
    pendingReservationStaleAfterMs: 60_000,
    includedCostPurposes: { conversation_turn: true, tool: true, summary: true, extraction: true, sidecar: true },
  },
};

function row(logicalCallId = 'finished-call', conversationId?: string): ModelUsageEventInput {
  return {
    logicalCallId,
    status: 'success',
    callKind: 'chat',
    attribution: {
      companionId: COMPANION, callType: 'chat', purpose: 'chat', ...(conversationId ? { conversationId } : {}),
    },
    provider: 'provider-a',
    model: 'model-a',
    inputTokens: 100,
    outputTokens: 20,
    estimatedCostUsd: 0.02,
  };
}

function store(): PostgresModelUsageStore {
  return new PostgresModelUsageStore({} as Pool, { fleetAggregation: true });
}

async function askWhatWasSpent(usage: PostgresModelUsageStore): Promise<void> {
  await usage.getModelBudgetSpend(Date.now(), { companionId: COMPANION });
}

function connectionLost(): Error {
  return new Error('Connection terminated unexpectedly');
}

function refused(sqlState: string): Error {
  return Object.assign(new Error('refused'), { code: sqlState });
}

describe('model usage rows that are still being written', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    database.sent.length = 0;
    database.rowIds.length = 0;
    database.added = [];
    database.insert = async () => undefined;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('count as spent from the start, and a question about it does not wait for them', async () => {
    const written = Promise.withResolvers<void>();
    database.insert = () => written.promise;
    const usage = store();

    const booking = usage.recordUsageEvent(row());
    await askWhatWasSpent(usage);
    expect(database.sent).not.toContain('row booked');
    expect(database.added).toEqual([expect.objectContaining({ id: database.rowIds[0], provider_cost_usd: 0.02 })]);

    written.resolve();
    await booking;
    await askWhatWasSpent(usage);
    expect(database.added).toEqual([]);
  });

  it('are waited for by the next call of the conversation they settle', async () => {
    const written = Promise.withResolvers<void>();
    database.insert = () => written.promise;
    const usage = store();

    const booking = usage.recordUsageEvent(row('settling', RESERVATION.correlation.conversationId));
    const reserved = usage.reserveIcpConversationCost(RESERVATION);
    await vi.advanceTimersByTimeAsync(0);
    expect(database.sent).toEqual(['row']);

    written.resolve();
    await Promise.all([booking, reserved]);
    expect(database.sent).toEqual(['row', 'row booked', 'reservation']);
  });

  it('hold up no call of another conversation, and none for long', async () => {
    database.insert = () => new Promise<void>(() => undefined);
    const usage = store();

    void usage.recordUsageEvent(row('elsewhere', 'another-conversation'));
    await usage.reserveIcpConversationCost(RESERVATION);

    void usage.recordUsageEvent(row('settling', RESERVATION.correlation.conversationId));
    const reserved = usage.reserveIcpConversationCost(RESERVATION);
    await vi.runAllTimersAsync();
    await reserved;
    expect(database.sent.filter(statement => statement === 'reservation')).toHaveLength(2);
    expect(database.sent).not.toContain('row booked');
  });

  it('are written again when the database was away, as the same row', async () => {
    const answers = [connectionLost(), refused('57P01')];
    database.insert = async () => {
      const answer = answers.shift();
      if (answer) throw answer;
    };
    const usage = store();
    const lost = vi.fn();
    usage.onBookingLost(lost);

    const booking = usage.recordUsageEvent(row());
    await vi.runAllTimersAsync();
    await booking;

    expect(database.sent).toEqual(['row', 'row', 'row', 'row booked']);
    expect(new Set(database.rowIds).size).toBe(1);
    expect(lost).not.toHaveBeenCalled();
  });

  it('are given up loudly after a bounded number of tries, and go on counting as spent', async () => {
    database.insert = async () => { throw connectionLost(); };
    const usage = store();
    const lost = vi.fn();
    usage.onBookingLost(lost);

    const booking = expect(usage.recordUsageEvent(row())).rejects.toThrow('Connection terminated unexpectedly');
    await vi.runAllTimersAsync();
    await booking;

    expect(database.rowIds).toHaveLength(4);
    expect(lost).toHaveBeenCalledOnce();
    await askWhatWasSpent(usage);
    expect(database.added).toEqual([expect.objectContaining({ provider_cost_usd: 0.02 })]);
  });

  it('do not fill the memory while the ledger takes none', async () => {
    database.insert = async () => { throw refused('42501'); };
    const usage = store();

    for (let call = 0; call < 50; call += 1) {
      await expect(usage.recordUsageEvent(row(`priced-${String(call)}`))).rejects.toThrow('refused');
      await expect(usage.recordUsageEvent({ ...row(`unpriced-${String(call)}`), estimatedCostUsd: undefined }))
        .rejects.toThrow('refused');
    }

    await askWhatWasSpent(usage);
    expect(database.added).toEqual([
      expect.objectContaining({ provider_cost_usd: expect.closeTo(1, 9) as unknown }),
      expect.objectContaining({ provider_cost_usd: null, input_tokens: 5_000, output_tokens: 1_000 }),
    ]);
  });

  it.each([
    ['a value the table does not take', '23514'],
    ['text the database cannot store', '22P05'],
    ['a table it may not write', '42501'],
  ])('are not tried again after a refusal that stays one: %s', async (_reason, sqlState) => {
    database.insert = async () => { throw refused(sqlState); };
    const usage = store();
    const lost = vi.fn();
    usage.onBookingLost(lost);

    await expect(usage.recordUsageEvent(row())).rejects.toThrow('refused');

    expect(database.rowIds).toHaveLength(1);
    expect(lost).toHaveBeenCalledOnce();
  });

  it('are reported once more when the ledger takes rows again: the first report can be lost with the database', async () => {
    database.insert = async () => { throw refused('42501'); };
    const usage = store();
    const lost = vi.fn();
    usage.onBookingLost(lost);
    await expect(usage.recordUsageEvent(row('lost'))).rejects.toThrow('refused');
    await expect(usage.recordUsageEvent(row('lost-as-well'))).rejects.toThrow('refused');
    expect(lost).toHaveBeenCalledTimes(2);

    database.insert = async () => undefined;
    await usage.recordUsageEvent(row('written'));
    expect(lost).toHaveBeenCalledTimes(3);
    await usage.recordUsageEvent(row('written-too'));
    expect(lost).toHaveBeenCalledTimes(3);
  });

  it('are finished before the database closes, the ones waiting for their next try included', async () => {
    const written = Promise.withResolvers<void>();
    const answers = [() => written.promise, async () => { throw connectionLost(); }, async () => undefined];
    database.insert = () => answers.shift()!();
    const usage = store();
    const finished = vi.fn();

    void usage.recordUsageEvent(row('slow'));
    void usage.recordUsageEvent(row('failed-once'));
    void usage.finishOpenBookings().then(finished);
    await vi.runAllTimersAsync();
    expect(finished).not.toHaveBeenCalled();

    written.resolve();
    await vi.runAllTimersAsync();
    expect(finished).toHaveBeenCalledOnce();
    expect(database.sent.filter(statement => statement === 'row booked')).toHaveLength(2);
  });

  it('hold up a stop only as long as asked for, and the rows still open are counted', async () => {
    const written = Promise.withResolvers<void>();
    database.insert = () => written.promise;
    const usage = store();
    await expect(usage.finishOpenBookings(1_000)).resolves.toBe(0);

    const booking = usage.recordUsageEvent(row('stuck'));
    const finished = usage.finishOpenBookings(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(finished).resolves.toBe(1);

    written.resolve();
    await booking;
    await expect(usage.finishOpenBookings()).resolves.toBe(0);
  });
});
