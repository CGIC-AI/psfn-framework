import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const database = vi.hoisted(() => ({
  /** Every statement sent, in order. */
  sent: [] as string[],
  /** The ids of the usage rows sent, in order. */
  rowIds: [] as unknown[],
  /** What the database answers to a usage row. */
  insert: async (): Promise<void> => undefined,
}));

vi.mock('../postgres.js', () => ({
  ensurePostgresSchemaWithAdvisoryLock: async () => undefined,
  queryOne: async (_pool: unknown, sql: string) => {
    database.sent.push(sql.includes('budget_events') ? 'spend' : 'other');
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

function row(logicalCallId = 'finished-call'): ModelUsageEventInput {
  return {
    logicalCallId,
    status: 'success',
    callKind: 'chat',
    attribution: { companionId: COMPANION, callType: 'chat', purpose: 'chat' },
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
    database.insert = async () => undefined;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['a budget', (usage: PostgresModelUsageStore) => usage.getModelBudgetSpend(Date.now(), { companionId: COMPANION }), 'spend'],
    ['a conversation between companions', (usage: PostgresModelUsageStore) => usage.reserveIcpConversationCost(RESERVATION), 'reservation'],
  ] as const)('are in the ledger before %s reads what was spent', async (_reader, read, statement) => {
    const written = Promise.withResolvers<void>();
    database.insert = () => written.promise;
    const usage = store();

    const booking = usage.recordUsageEvent(row());
    const answer = read(usage);
    await vi.advanceTimersByTimeAsync(0);
    expect(database.sent).toEqual(['row']);

    written.resolve();
    await Promise.all([booking, answer]);
    expect(database.sent).toEqual(['row', 'row booked', statement]);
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
    const spend = usage.getModelBudgetSpend(Date.now(), { companionId: COMPANION });
    await vi.runAllTimersAsync();
    await Promise.all([booking, spend]);

    expect(database.sent).toEqual(['row', 'row', 'row', 'row booked', 'spend']);
    expect(new Set(database.rowIds).size).toBe(1);
    expect(lost).not.toHaveBeenCalled();
  });

  it('are given up loudly after a bounded number of tries, and hold nobody up from then on', async () => {
    database.insert = async () => { throw connectionLost(); };
    const usage = store();
    const lost = vi.fn();
    usage.onBookingLost(lost);

    const booking = expect(usage.recordUsageEvent(row())).rejects.toThrow('Connection terminated unexpectedly');
    const spend = usage.getModelBudgetSpend(Date.now(), { companionId: COMPANION });
    await vi.runAllTimersAsync();
    await Promise.all([booking, spend]);

    expect(database.rowIds).toHaveLength(4);
    expect(database.sent.at(-1)).toBe('spend');
    expect(lost).toHaveBeenCalledOnce();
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
});
