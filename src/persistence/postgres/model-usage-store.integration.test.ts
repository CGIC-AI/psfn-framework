import type { Pool } from 'pg';
import { fromPartial } from '@total-typescript/shoehorn';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createPostgresPool, PostgresPoolOwner, runWithPostgresPoolOwner } from '../postgres.js';
import {
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { countReceivedRows } from '../../test-support/received-rows.js';
import { recordStatements } from '../../test-support/recorded-statements.js';
import { PostgresModelUsageStore } from './model-usage-store.js';
import type {
  ModelUsageEventInput,
  ModelUsageGroupDimension,
} from '../../shared/telemetry/model-usage.js';
import { EventBus } from '../../shared/event-bus.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import { SessionManager } from '../../core/session/manager.js';
import { SessionStore } from '../sessions/store.js';
import { TurnSupportRuntime } from '../../core/agent/substrate-agent/turn-support-runtime.js';
import { createTurnId } from '../../core/turns/id.js';
import { withEmbeddingUsageAccounting } from '../../faculties/memory/embedding-accounting.js';
import { runWithRequestContext } from '../../primitives/llm/request-context.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { AdminModelUsageDataService } from '../../operator/garden/services/model-usage-service.js';
import { AdminChargeCostReconciliationDataService } from '../../operator/garden/services/charge-cost-reconciliation-service.js';
import { AdminDashboardDataService } from '../../operator/garden/services/dashboard-service.js';
import { startOfDashboardUtcDay } from '../../operator/garden/services/dashboard-cost-windows.js';
import type { Scheduler } from '../../core/scheduler/scheduler.js';
import type { ShardExecutionPort } from '../../faculties/shards/port.js';
import { LLMClient } from '../../primitives/llm/client.js';
import { ModelBudgetController } from '../../primitives/llm/model-budget.js';
import type { ProviderRuntime } from '../../primitives/llm/provider-runtime.js';
import { DefaultImageVisionReviewer } from '../../primitives/images/vision-reviewer.js';
import { createGenerateImageTool } from '../../primitives/images/tools.js';
import {
  getRunChargeSnapshot,
  runWithChargeContext,
} from '../../shared/telemetry/run-charge.js';
import type { ChargePolicyConfig, ChargePolicySurface } from '../../shared/contracts/charge-policy.js';
import { makeTestFatiguePolicyConfig } from '../../test-support/charge-policy.js';
import type { AdminModelUsageService } from '../../operator/garden/services/types.js';
import { RunChargeLedger, type RunChargeLedgerEntry } from '../../shared/telemetry/charge-ledger.js';
import { RUNTIME_LANE_CLASSES } from '../../shared/contracts/runtime-lanes.js';
import { MODEL_USAGE_RUNTIME_LANE_CLASSES } from '../../shared/telemetry/model-usage-attribution.js';
import { createModelBudgetThresholdAlertHandler } from '../../app/startup/support/operator-alerts.js';
import type { NotificationPort } from '../../core/tools/ntfy.js';
import type {
  ModelBudgetOperatorAlertClaim,
  ModelBudgetOperatorAlertClaimStorePort,
} from '../../shared/contracts/model-budget-alert.js';

const piMocks = vi.hoisted(() => ({
  completeSimple: vi.fn(),
}));

vi.mock('@earendil-works/pi-ai', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  completeSimple: piMocks.completeSimple,
}));

const TEST_IMAGE = 'postgres:16.8-alpine';
const INTEGRATION_TIMEOUT_MS = 120_000;

let harness: PostgresTestHarness | null = null;

beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: TEST_IMAGE });
}, INTEGRATION_TIMEOUT_MS);

afterAll(async () => {
  if (harness) await harness.stop();
}, INTEGRATION_TIMEOUT_MS);

async function withStore<T>(handler: (
  store: PostgresModelUsageStore,
  pool: Pool,
  statements: readonly string[],
  receivedRows: () => number,
) => Promise<T>): Promise<T> {
  if (!harness) throw new Error('Postgres integration harness is unavailable');
  const database = await harness.createDatabase();
  const pool = createPostgresPool(database.databaseUrl, {
    applicationName: 'model-usage-private-telemetry-test',
    allowExitOnIdle: true,
    max: 2,
  });
  const statements = recordStatements(pool);
  const receivedRows = countReceivedRows(pool);
  try {
    return await handler(
      new PostgresModelUsageStore(pool, { companionId: 'companion-a' }),
      pool,
      statements,
      receivedRows,
    );
  } finally {
    await pool.end();
  }
}

describe('PostgresModelUsageStore fleet token summary', () => {
  it('returns zero-safe authorized rows and a conserved combined total without widening the allowlist', async () => {
    if (!harness) throw new Error('Postgres integration harness is unavailable');
    const database = await harness.createDatabase();
    const pool = createPostgresPool(database.databaseUrl, {
      applicationName: 'model-usage-fleet-summary-test',
      allowExitOnIdle: true,
      max: 2,
    });
    const companionA = '11111111-1111-4111-8111-111111111111';
    const companionB = '22222222-2222-4222-8222-222222222222';
    const unauthorizedCompanion = '33333333-3333-4333-8333-333333333333';
    const zeroUseCompanion = '44444444-4444-4444-8444-444444444444';
    try {
      const store = new PostgresModelUsageStore(pool, { fleetAggregation: true });
      await store.recordUsageEvent({
        logicalCallId: 'fleet-summary-a',
        recordedAtMs: Date.parse('2026-07-10T12:00:00.000Z'),
        status: 'success',
        callKind: 'chat',
        attribution: { companionId: companionA, callType: 'chat', purpose: 'chat' },
        provider: 'litellm',
        model: 'model-a',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 3,
        cacheWriteTokens: 2,
      });
      await store.recordUsageEvent({
        logicalCallId: 'fleet-summary-b-private',
        recordedAtMs: Date.parse('2026-07-11T12:00:00.000Z'),
        status: 'success',
        callKind: 'completion',
        telemetryVisibility: 'companion_private',
        attribution: { companionId: companionB, callType: 'background', purpose: 'background' },
        provider: 'litellm',
        model: 'model-b',
        inputTokens: 20,
        outputTokens: 7,
        cacheWriteTokens: 3,
      });
      await store.recordUsageEvent({
        logicalCallId: 'fleet-summary-a-before-custom-range',
        recordedAtMs: Date.parse('2026-06-15T12:00:00.000Z'),
        status: 'success',
        callKind: 'chat',
        attribution: { companionId: companionA, callType: 'chat', purpose: 'chat' },
        provider: 'litellm',
        model: 'model-a',
        inputTokens: 1,
        outputTokens: 1,
      });
      await store.recordUsageEvent({
        logicalCallId: 'fleet-summary-unauthorized',
        recordedAtMs: Date.parse('2026-06-01T12:00:00.000Z'),
        status: 'success',
        callKind: 'chat',
        attribution: {
          companionId: unauthorizedCompanion,
          callType: 'chat',
          purpose: 'chat',
        },
        provider: 'litellm',
        model: 'model-c',
        inputTokens: 100,
        outputTokens: 100,
      });

      const result = await store.getFleetModelUsageSummary({
        range: 'custom',
        timezone: 'UTC',
        sinceMs: Date.parse('2026-07-01T00:00:00.000Z'),
        untilMs: Date.parse('2026-08-01T00:00:00.000Z'),
      }, [zeroUseCompanion, companionB, companionA], Date.parse('2026-07-18T16:00:00.000Z'));

      expect(result.companions).toEqual([
        {
          companionId: companionA,
          usage: {
            calls: 1,
            inputTokens: 10,
            outputTokens: 5,
            cacheReadTokens: 3,
            cacheWriteTokens: 2,
            totalTokens: 20,
          },
        },
        {
          companionId: companionB,
          usage: {
            calls: 1,
            inputTokens: 20,
            outputTokens: 7,
            cacheReadTokens: 0,
            cacheWriteTokens: 3,
            totalTokens: 30,
          },
        },
        { companionId: zeroUseCompanion, usage: {
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
        } },
      ]);
      expect(result.combined).toEqual({
        calls: 2,
        inputTokens: 30,
        outputTokens: 12,
        cacheReadTokens: 3,
        cacheWriteTokens: 5,
        totalTokens: 50,
      });
      expect(JSON.stringify(result)).not.toContain(unauthorizedCompanion);

      const implicitCustomRange = await store.getFleetModelUsageSummary({
        timezone: 'UTC',
        sinceMs: Date.parse('2026-07-01T00:00:00.000Z'),
        untilMs: Date.parse('2026-08-01T00:00:00.000Z'),
      }, [companionA, companionB, zeroUseCompanion], Date.parse('2026-07-18T16:00:00.000Z'));
      expect(implicitCustomRange.resolvedRange.range).toBe('custom');
      expect(implicitCustomRange.combined.totalTokens).toBe(50);

      const querySpy = vi.spyOn(pool, 'query');
      const allRange = await store.getFleetModelUsageSummary(
        { range: 'all', timezone: 'UTC' },
        [companionA, companionB, zeroUseCompanion],
        Date.parse('2026-07-18T16:00:00.000Z'),
      );
      const allRangeLedgerReads = querySpy.mock.calls.filter(([statement]) => (
        typeof statement === 'string' && statement.includes('FROM model_usage_events')
      ));
      querySpy.mockRestore();
      expect(allRangeLedgerReads).toHaveLength(1);
      expect(allRange.resolvedRange.sinceMs).toBe(Date.parse('2026-06-15T12:00:00.000Z'));
      expect(allRange.combined.totalTokens).toBe(52);
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('serializes model-budget alert claims and remembers durable delivery across restart', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'psfn-model-budget-alert-claim',
      allowExitOnIdle: true,
      max: 4,
    });
    const identity = {
      companionId: '11111111-1111-4111-8111-111111111111',
      thresholdReason: 'daily_budget_exceeded' as const,
      windowKey: '2026-08-20',
    };
    try {
      const firstStore = new PostgresModelUsageStore(pool, { fleetAggregation: true });
      const concurrentStore = new PostgresModelUsageStore(pool, { fleetAggregation: true });
      await Promise.all([firstStore.waitUntilReady(), concurrentStore.waitUntilReady()]);

      const firstClaim = await firstStore.claimModelBudgetOperatorAlert(identity);
      expect(firstClaim).not.toBeNull();
      let concurrentClaimSettled = false;
      const concurrentClaimPromise = concurrentStore.claimModelBudgetOperatorAlert(identity)
        .then((claim) => {
          concurrentClaimSettled = true;
          return claim;
        });
      await new Promise(resolve => setImmediate(resolve));
      expect(concurrentClaimSettled).toBe(false);

      await firstClaim!.recordDelivery({
        timestampMs: Date.parse('2026-08-20T16:00:00.000Z'),
        dedupeKey: `${identity.companionId}:daily_budget_exceeded:2026-08-20`,
        thresholdReason: identity.thresholdReason,
        windowKey: identity.windowKey,
        status: 'sent',
        topic: 'operator-alerts',
        messageId: 'message-1',
      });

      expect(await concurrentClaimPromise).toBeNull();
      const restartedStore = new PostgresModelUsageStore(pool, { fleetAggregation: true });
      expect(await restartedStore.claimModelBudgetOperatorAlert(identity)).toBeNull();
      expect(await restartedStore.listModelBudgetOperatorAlertEvidence(identity)).toEqual([
        expect.objectContaining({
          status: 'sent',
          messageId: 'message-1',
        }),
      ]);
      await expect(pool.query(
        `
          UPDATE model_budget_operator_alert_delivery_events
          SET topic = 'rewritten'
          WHERE companion_id = $1
            AND threshold_reason = $2
            AND window_key = $3
        `,
        [identity.companionId, identity.thresholdReason, identity.windowKey],
      )).rejects.toThrow('append-only');
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('keeps failed and rejected evidence attempts durably retryable', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'psfn-model-budget-alert-retry',
      allowExitOnIdle: true,
      max: 2,
    });
    const identity = {
      companionId: '11111111-1111-4111-8111-111111111111',
      thresholdReason: 'monthly_budget_exceeded' as const,
      windowKey: '2026-08',
    };
    const dedupeKey = `${identity.companionId}:monthly_budget_exceeded:2026-08`;
    try {
      const store = new PostgresModelUsageStore(pool, { fleetAggregation: true });
      const failedClaim = await store.claimModelBudgetOperatorAlert(identity);
      expect(failedClaim?.attempt).toBe(1);
      await failedClaim!.recordDelivery({
        timestampMs: Date.parse('2026-08-20T16:00:00.000Z'),
        dedupeKey,
        thresholdReason: identity.thresholdReason,
        windowKey: identity.windowKey,
        status: 'failed',
        error: 'Operator alerting has zero configured sinks',
      });

      const retryClaim = await store.claimModelBudgetOperatorAlert(identity);
      expect(retryClaim?.attempt).toBe(2);
      await retryClaim!.recordDelivery({
        timestampMs: Date.parse('2026-08-20T16:01:00.000Z'),
        dedupeKey,
        thresholdReason: identity.thresholdReason,
        windowKey: identity.windowKey,
        status: 'sent',
        topic: 'operator-alerts',
      });
      expect(await store.listModelBudgetOperatorAlertEvidence(identity)).toEqual([
        expect.objectContaining({
          status: 'failed',
          error: 'Operator alerting has zero configured sinks',
        }),
        expect.objectContaining({ status: 'sent', topic: 'operator-alerts' }),
      ]);

      const rejectedIdentity = {
        ...identity,
        windowKey: '2026-09',
      };
      const rejectedClaim = await store.claimModelBudgetOperatorAlert(rejectedIdentity);
      await expect(rejectedClaim!.recordDelivery({
        timestampMs: Date.parse('2026-09-01T00:00:00.000Z'),
        dedupeKey: `${identity.companionId}:monthly_budget_exceeded:2026-09`,
        thresholdReason: rejectedIdentity.thresholdReason,
        windowKey: rejectedIdentity.windowKey,
        status: 'sent',
        error: 'invalid success evidence',
      })).rejects.toThrow();
      expect(await store.listModelBudgetOperatorAlertEvidence(rejectedIdentity)).toEqual([]);
      const recoveredClaim = await store.claimModelBudgetOperatorAlert(rejectedIdentity);
      expect(recoveredClaim?.attempt).toBe(1);
      await recoveredClaim!.release();
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('reuses canonical provider idempotency after accepted delivery loses its evidence connection', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'psfn-model-budget-alert-crash-recovery',
      allowExitOnIdle: true,
      max: 4,
    });
    const companionId = '11111111-1111-4111-8111-111111111111';
    const identity = {
      companionId,
      thresholdReason: 'daily_budget_exceeded' as const,
      windowKey: '2026-08-20',
    };
    const dedupeKey = `${companionId}:daily_budget_exceeded:2026-08-20`;
    const acceptedProviderKeys = new Set<string>();
    let externalDeliveries = 0;
    const notifier: NotificationPort = {
      notify: vi.fn(async (params) => {
        const providerKey = (params as typeof params & { idempotencyKey?: string })
          .idempotencyKey?.trim();
        if (!providerKey) throw new Error('canonical provider idempotency key is required');
        if (!acceptedProviderKeys.has(providerKey)) {
          acceptedProviderKeys.add(providerKey);
          externalDeliveries += 1;
        }
        return { status: 'sent', topic: 'operator-alerts', messageId: providerKey };
      }),
    };
    const thresholdEvent = {
      timestampMs: Date.parse('2026-08-20T16:00:00.000Z'),
      reason: 'daily_budget_exceeded' as const,
      purpose: 'chat',
      provider: 'provider-a',
      model: 'model-a',
      service: 'gateway',
      process: 'model-budget',
      estimatedRequestCostUsd: 0.1,
      enforcementEnabled: false,
      companionId,
      budget: {
        dayKey: '2026-08-20',
        monthKey: '2026-08',
        dailySpentUsd: 5.1,
        dailyLimitUsd: 5,
        monthlySpentUsd: 80,
        monthlyLimitUsd: 100,
        dailyUnknownCostAttempts: 0,
        monthlyUnknownCostAttempts: 0,
      },
    };
    try {
      const firstStore = new PostgresModelUsageStore(pool, { fleetAggregation: true });
      await firstStore.waitUntilReady();
      const crashAfterAcceptanceStore: ModelBudgetOperatorAlertClaimStorePort = {
        async claimModelBudgetOperatorAlert(claimIdentity) {
          const claim = await firstStore.claimModelBudgetOperatorAlert(claimIdentity);
          if (!claim) return null;
          const durableClaim = claim as ModelBudgetOperatorAlertClaim & {
            providerIdempotencyKey?: string;
            recovered?: boolean;
          };
          return {
            attempt: durableClaim.attempt,
            providerIdempotencyKey: durableClaim.providerIdempotencyKey,
            recovered: durableClaim.recovered,
            async recordDelivery() {
              await claim.release();
              throw new Error('connection lost before evidence commit');
            },
            release: async () => claim.release(),
          };
        },
      };
      const firstHandler = createModelBudgetThresholdAlertHandler({
        notifier,
        companionName: 'PSFN',
        companionId,
        alertStore: crashAfterAcceptanceStore,
        recordDelivery: vi.fn(),
      });

      await expect(firstHandler(thresholdEvent)).rejects.toThrow(
        'connection lost before evidence commit',
      );

      const restartedStore = new PostgresModelUsageStore(pool, { fleetAggregation: true });
      const recoveredClaims: Array<ModelBudgetOperatorAlertClaim | null> = [];
      const recoveryStore: ModelBudgetOperatorAlertClaimStorePort = {
        async claimModelBudgetOperatorAlert(claimIdentity) {
          const claim = await restartedStore.claimModelBudgetOperatorAlert(claimIdentity);
          recoveredClaims.push(claim);
          return claim;
        },
      };
      const restartedHandler = createModelBudgetThresholdAlertHandler({
        notifier,
        companionName: 'PSFN',
        companionId,
        alertStore: recoveryStore,
        recordDelivery: vi.fn(),
      });

      await restartedHandler(thresholdEvent);

      expect(recoveredClaims[0]).toMatchObject({
        attempt: 1,
        providerIdempotencyKey: dedupeKey,
        recovered: true,
      });
      expect(notifier.notify).toHaveBeenCalledTimes(2);
      expect(externalDeliveries).toBe(1);
      expect(await restartedStore.listModelBudgetOperatorAlertEvidence(identity)).toEqual([
        expect.objectContaining({ status: 'sent', messageId: dedupeKey }),
      ]);
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('answers a budget question while the alerts of several companions wait for their notifier', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const companionIds = [1, 2, 3].map(n => createCompanionId(`${n}1111111-1111-4111-8111-111111111111`));
    const nowMs = Date.parse('2026-08-20T16:00:00.000Z');
    const answer = Promise.withResolvers<{ status: 'sent'; topic: string }>();
    const waiting = Promise.withResolvers<void>();
    const notify = vi.fn(async () => {
      if (notify.mock.calls.length === 2) waiting.resolve();
      return await answer.promise;
    });
    const owner = new PostgresPoolOwner('test');
    try {
      await runWithPostgresPoolOwner(owner, async () => {
        const store = PostgresModelUsageStore.connect(databaseUrl, { fleetAggregation: true });
        await store.waitUntilReady();
        const handler = createModelBudgetThresholdAlertHandler({
          notifier: fromPartial<NotificationPort>({ notify }),
          companionName: 'PSFN',
          companionId: companionIds[0]!,
          alertStore: store,
          recordDelivery: vi.fn(),
        });
        const alerts = companionIds.map(companionId => handler({
          timestampMs: nowMs,
          reason: 'daily_budget_exceeded',
          purpose: 'chat',
          provider: 'provider-a',
          model: 'model-a',
          service: 'gateway',
          process: 'model-budget',
          estimatedRequestCostUsd: 0.1,
          enforcementEnabled: false,
          companionId,
          budget: {
            dayKey: '2026-08-20',
            monthKey: '2026-08',
            dailySpentUsd: 5.1,
            dailyLimitUsd: 5,
            monthlySpentUsd: 80,
            monthlyLimitUsd: 100,
            dailyUnknownCostAttempts: 0,
            monthlyUnknownCostAttempts: 0,
          },
        }));
        await waiting.promise;

        await expect(store.getModelBudgetSpend(nowMs, { companionId: companionIds[0]! }))
          .resolves.toMatchObject({ dailyEstimatedCostUsd: 0 });

        answer.resolve({ status: 'sent', topic: 'operator-alerts' });
        await Promise.all(alerts);
        for (const companionId of companionIds) {
          expect(await store.listModelBudgetOperatorAlertEvidence({
            companionId,
            thresholdReason: 'daily_budget_exceeded',
            windowKey: '2026-08-20',
          })).toEqual([expect.objectContaining({ status: 'sent' })]);
        }
      });
    } finally {
      answer.resolve({ status: 'sent', topic: 'operator-alerts' });
      await owner.close();
    }
  }, INTEGRATION_TIMEOUT_MS);
});

describe('PostgresModelUsageStore attribution gaps', () => {
  it('persists a session-less system call as unknown and counts it as a gap', async () => {
    await withStore(async (store) => {
      await store.recordUsageEvent({
        logicalCallId: 'sessionless-system-work',
        recordedAtMs: Date.parse('2026-07-31T12:00:00.000Z'),
        status: 'success',
        callKind: 'completion',
        attribution: {
          companionId: 'companion-a',
          callType: 'tool',
          purpose: 'reasoning',
          originType: 'tool',
          originStage: 'reasoning',
        },
        provider: 'litellm',
        model: 'model-a',
        inputTokens: 1,
        outputTokens: 1,
      });

      const usage = await store.getUsageData({ range: 'all' }, ['recentEvents', 'attributionCoverage']);
      expect(usage.recentEvents[0]?.attribution).toMatchObject({
        sessionId: 'unknown',
        chargeLane: 'unknown',
      });
      expect(usage.attributionCoverage.byDimension).toMatchObject({
        chargeLane: { knownCalls: 0, unknownCalls: 1, coveragePercent: 0 },
        sessionId: { knownCalls: 0, unknownCalls: 1, coveragePercent: 0 },
      });
    });
  }, INTEGRATION_TIMEOUT_MS);
});

describe('PostgresModelUsageStore private telemetry', () => {
  it('retains aggregate cost while filtering private details and source correlation', async () => {
    await withStore(async (store) => {
      await store.recordUsageEvent({
        logicalCallId: 'visible-call',
        status: 'success',
        callKind: 'completion',
        attribution: {
          companionId: 'companion-a',
          callType: 'background',
          purpose: 'background',
        },
        provider: 'litellm',
        model: 'visible-model',
        inputTokens: 10,
        outputTokens: 5,
        providerCostUsd: 0.1,
      });
      await store.recordUsageEvent({
        logicalCallId: 'private-call',
        status: 'success',
        callKind: 'completion',
        telemetryVisibility: 'companion_private',
        attribution: {
          companionId: 'companion-a',
          callType: 'background',
          purpose: 'background',
          turnId: 'source-turn',
          requestId: 'source-request',
          channelId: 'source-channel',
        },
        provider: 'litellm',
        model: 'private-model',
        inputTokens: 20,
        outputTokens: 10,
        providerCostUsd: 0.5,
      });

      const parts = ['totals', 'recentEvents'] as const;
      const aggregate = await store.getUsageData({ limit: 10 }, parts);
      const operator = await store.getUsageData({ limit: 10, telemetryVisibility: 'operator_visible' }, parts);
      const privateEvent = aggregate.recentEvents.find(event => event.logicalCallId === 'private-call');

      expect(aggregate.totals).toMatchObject({ calls: 2, totalTokens: 45, totalCostUsd: 0.6 });
      expect(operator.totals).toMatchObject({ calls: 1, totalTokens: 15, totalCostUsd: 0.1 });
      expect(operator.recentEvents.map(event => event.logicalCallId)).toEqual(['visible-call']);
      expect(privateEvent).toMatchObject({ telemetryVisibility: 'companion_private' });
      // companion_private events never persist re-identifying source correlation.
      expect(privateEvent?.attribution.turnId).toBe('unknown');
      expect(privateEvent?.attribution.requestId).toBe('unknown');
      expect(privateEvent?.attribution.channelId).toBe('unknown');
    });
  }, INTEGRATION_TIMEOUT_MS);
});

describe('PostgresModelUsageStore per-lane spend attribution (mmo9.7.3)', () => {
  it('projects and exports sessionless local embedding usage under its originating lane', async () => {
    if (!harness) throw new Error('Postgres integration harness is unavailable');
    const database = await harness.createDatabase();
    const pool = createPostgresPool(database.databaseUrl, {
      applicationName: 'model-usage-local-embedding-attribution-test',
      allowExitOnIdle: true,
      max: 2,
    });
    try {
      const store = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
      const accountedEmbedding = withEmbeddingUsageAccounting({
        kind: 'transformers' as const,
        model: 'local-test-embedding',
        dims: 2,
        async embed() { return new Float32Array([1, 2]); },
        async embedBatch() { return [new Float32Array([1, 2])]; },
      }, store, { companionId: 'companion-a' });

      await accountedEmbedding.embed('canonical finding', {
        usageProvenance: {
          callType: 'background',
          purpose: 'automata_bus.indexing',
          originType: 'background',
          originStage: 'automata_bus.indexing',
          service: 'automata_bus',
          process: 'finding-index',
          runtimeLaneClass: 'background_continuation',
          workloadType: 'automata_bus_indexing',
          workloadId: 'finding-7',
        },
      });

      await store.finishOpenBookings();
      const projection = await store.getUsageData({
        workloadType: 'automata_bus_indexing',
        groupBy: ['chargeLane', 'workloadType'],
      }, ['totals', 'recentEvents', 'groups']);
      expect(projection.totals).toMatchObject({ calls: 1, totalTokens: 0, totalCostUsd: 0 });
      expect(projection.recentEvents[0]).toMatchObject({
        provider: 'transformers',
        model: 'local-test-embedding',
        costSource: 'none',
        attribution: {
          companionId: 'companion-a',
          service: 'automata_bus',
          purpose: 'automata_bus.indexing',
          process: 'finding-index',
          runtimeLaneClass: 'background_continuation',
          chargeLane: 'background',
          workloadType: 'automata_bus_indexing',
          workloadId: 'finding-7',
        },
      });
      expect(projection.groups).toEqual([
        expect.objectContaining({
          dimensions: {
            chargeLane: 'background',
            workloadType: 'automata_bus_indexing',
          },
          metrics: expect.objectContaining({ calls: 1, totalCostUsd: 0 }),
        }),
      ]);

      const exported = await store.exportUsageEvents({ workloadType: 'automata_bus_indexing' });
      expect(exported.rows).toHaveLength(1);
      expect(exported.rows[0]).toMatchObject({
        provider: 'transformers',
        model: 'local-test-embedding',
        costSource: 'none',
        effectiveCost: {},
        attribution: {
          runtimeLaneClass: 'background_continuation',
          chargeLane: 'background',
          workloadType: 'automata_bus_indexing',
          workloadId: 'finding-7',
        },
      });
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('persists, filters, and aggregates per-companion x lane x model spend', async () => {
    if (!harness) throw new Error('Postgres integration harness is unavailable');
    const database = await harness.createDatabase();
    const pool = createPostgresPool(database.databaseUrl, {
      applicationName: 'model-usage-lane-attribution-test',
      allowExitOnIdle: true,
      max: 2,
    });
    try {
      const store = new PostgresModelUsageStore(pool, { fleetAggregation: true });
      await store.recordUsageEvent({
        logicalCallId: 'a-chat',
        status: 'success',
        callKind: 'chat',
        attribution: {
          companionId: 'companion-a',
          callType: 'chat',
          purpose: 'chat',
          runtimeLaneClass: 'foreground_chat',
        },
        provider: 'litellm',
        model: 'model-x',
        inputTokens: 10,
        outputTokens: 5,
        providerCostUsd: 0.1,
      });
      await store.recordUsageEvent({
        logicalCallId: 'a-maintenance',
        status: 'success',
        callKind: 'completion',
        attribution: {
          companionId: 'companion-a',
          callType: 'background',
          purpose: 'memory',
          originStage: 'memory.sleeptime.run',
          runtimeLaneClass: 'maintenance_reflection',
        },
        provider: 'litellm',
        model: 'model-y',
        inputTokens: 20,
        outputTokens: 10,
        providerCostUsd: 0.4,
      });
      await store.recordUsageEvent({
        logicalCallId: 'b-background',
        status: 'success',
        callKind: 'completion',
        attribution: {
          companionId: 'companion-b',
          callType: 'background',
          purpose: 'background',
          runtimeLaneClass: 'background_continuation',
        },
        provider: 'litellm',
        model: 'model-x',
        inputTokens: 30,
        outputTokens: 15,
        providerCostUsd: 0.9,
      });

      // Round-trip: the gate-resolved lane persists and reads back.
      const all = await store.getUsageData({ limit: 10 }, ['recentEvents']);
      const maintenanceEvent = all.recentEvents.find(event => event.logicalCallId === 'a-maintenance');
      expect(maintenanceEvent?.attribution.runtimeLaneClass).toBe('maintenance_reflection');

      // Filter by lane returns only the matching autonomous spend.
      const maintenanceOnly = await store.getUsageData({
        limit: 10,
        runtimeLaneClass: 'maintenance_reflection',
      }, ['totals', 'recentEvents']);
      expect(maintenanceOnly.totals.calls).toBe(1);
      expect(maintenanceOnly.recentEvents.map(event => event.logicalCallId)).toEqual(['a-maintenance']);

      // Per-companion x lane aggregation is visible for Garden.
      const grouped = await store.getUsageData({
        limit: 10,
        groupBy: ['companionId', 'runtimeLaneClass'],
      }, ['groups']);
      const laneGroup = (companionId: string, runtimeLaneClass: string) => grouped.groups.find(
        group => group.dimensions.companionId === companionId
          && group.dimensions.runtimeLaneClass === runtimeLaneClass,
      );
      expect(laneGroup('companion-a', 'foreground_chat')?.metrics.calls).toBe(1);
      expect(laneGroup('companion-a', 'maintenance_reflection')?.metrics.totalCostUsd).toBeCloseTo(0.4);
      expect(laneGroup('companion-b', 'background_continuation')?.metrics.calls).toBe(1);
      expect(laneGroup('companion-a', 'background_continuation')).toBeUndefined();
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  // d8vq.3: the runtime_lane_class CHECK enumerates lane values independently of the
  // RUNTIME_LANE_CLASSES source of truth. This round-trip drift guard proves every
  // declared lane class is accepted by the shipped CHECK against real Postgres. If a
  // lane class is added to worker-lanes.ts without extending the CHECK, the insert
  // below fails closed and this test goes red.
  it('accepts every RUNTIME_LANE_CLASSES value through the runtime_lane_class CHECK', async () => {
    if (!harness) throw new Error('Postgres integration harness is unavailable');
    const database = await harness.createDatabase();
    const pool = createPostgresPool(database.databaseUrl, {
      applicationName: 'model-usage-lane-check-drift-test',
      allowExitOnIdle: true,
      max: 2,
    });
    try {
      const store = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
      // RUNTIME_LANE_CLASSES is the gate-resolved source of truth. Every value must
      // survive normalization AND the DB CHECK; a drift makes recordUsageEvent throw.
      const laneClasses = Object.values(RUNTIME_LANE_CLASSES);
      expect(laneClasses.length).toBeGreaterThan(0);
      for (const [index, laneClass] of laneClasses.entries()) {
        await store.recordUsageEvent({
          logicalCallId: `lane-check-${laneClass}`,
          recordedAtMs: 1_752_800_000_000 + index,
          startedAtMs: 1_752_799_999_900 + index,
          status: 'success',
          callKind: 'completion',
          attribution: {
            companionId: 'companion-a',
            callType: 'background',
            purpose: 'lane-check-drift',
            runtimeLaneClass: laneClass,
          },
          provider: 'litellm',
          model: 'model-x',
          inputTokens: 1,
          totalTokens: 1,
          costSource: 'none',
        });
      }

      // Every lane class round-trips back exactly as stored.
      const persisted = await store.getUsageData({ limit: 50 }, ['recentEvents']);
      const persistedLaneClasses = new Set(
        persisted.recentEvents.map(event => event.attribution.runtimeLaneClass),
      );
      for (const laneClass of laneClasses) {
        expect(persistedLaneClasses.has(laneClass)).toBe(true);
      }

      // The 'unknown' sentinel (the column default, part of the CHECK) is also accepted:
      // an event with no gate-resolved lane class persists as 'unknown'.
      await store.recordUsageEvent({
        logicalCallId: 'lane-check-unknown',
        recordedAtMs: 1_752_800_000_500,
        startedAtMs: 1_752_800_000_400,
        status: 'success',
        callKind: 'completion',
        attribution: { companionId: 'companion-a', callType: 'background', purpose: 'lane-check-drift' },
        provider: 'litellm',
        model: 'model-x',
        inputTokens: 1,
        totalTokens: 1,
        costSource: 'none',
      });
      const withUnknown = await store.getUsageData({ limit: 50, runtimeLaneClass: 'unknown' }, ['recentEvents']);
      expect(withUnknown.recentEvents.map(event => event.logicalCallId)).toContain('lane-check-unknown');

      // The exported source-of-truth list is exactly RUNTIME_LANE_CLASSES + 'unknown'.
      expect(new Set(MODEL_USAGE_RUNTIME_LANE_CLASSES)).toEqual(new Set([...laneClasses, 'unknown']));

      // The CHECK is live: a value outside the enumerated list is rejected by Postgres.
      await expect(pool.query(
        `UPDATE model_usage_events SET runtime_lane_class = 'not_a_lane_class'
         WHERE logical_call_id = 'lane-check-unknown'`,
      )).rejects.toThrow(/model_usage_events_runtime_lane_class_check/);
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  // d8vq.3: verify the (companion_id, runtime_lane_class, model, recorded_at_ms DESC)
  // index actually serves the Garden per-companion x lane [x model] spend queries that
  // buildWhere emits (companion_id is always injected for the tenant store; lane/model
  // are equality filters). EXPLAIN proves the column order is right: the index is used
  // for the lane-filtered spend query and its leading equality columns match the filter.
  it('serves Garden per-lane spend queries with the runtime_lane_class index', async () => {
    if (!harness) throw new Error('Postgres integration harness is unavailable');
    const database = await harness.createDatabase();
    const pool = createPostgresPool(database.databaseUrl, {
      applicationName: 'model-usage-lane-index-explain-test',
      allowExitOnIdle: true,
      max: 2,
    });
    try {
      const store = new PostgresModelUsageStore(pool, { fleetAggregation: true });
      const laneClasses = Object.values(RUNTIME_LANE_CLASSES);
      const companions = ['companion-a', 'companion-b', 'companion-c'];
      const models = ['model-x', 'model-y', 'model-z'];
      // Populate enough distinct (companion, lane, model, time) rows that the planner's
      // cost model can meaningfully prefer the lane index for a lane-filtered scan.
      let seq = 0;
      for (const companionId of companions) {
        for (const laneClass of laneClasses) {
          for (const model of models) {
            for (let repeat = 0; repeat < 12; repeat += 1) {
              seq += 1;
              await store.recordUsageEvent({
                logicalCallId: `spend-${companionId}-${laneClass}-${model}-${repeat}`,
                recordedAtMs: 1_752_900_000_000 + seq * 1_000,
                startedAtMs: 1_752_900_000_000 + seq * 1_000 - 100,
                status: 'success',
                callKind: 'completion',
                attribution: {
                  companionId,
                  callType: 'background',
                  purpose: 'spend-index-explain',
                  runtimeLaneClass: laneClass,
                },
                provider: 'litellm',
                model,
                inputTokens: 5,
                outputTokens: 2,
                providerCostUsd: 0.01,
              });
            }
          }
        }
      }
      // Refresh planner statistics so EXPLAIN reflects the populated distribution.
      await pool.query('ANALYZE model_usage_events');

      const explainPlan = async (sql: string, values: unknown[]): Promise<string> => {
        // enable_seqscan is disabled only to force an index-access plan on a small test
        // table; the assertion is about WHICH index the planner picks for the predicate.
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          await client.query('SET LOCAL enable_seqscan = off');
          const result = await client.query(`EXPLAIN (FORMAT JSON) ${sql}`, values);
          await client.query('ROLLBACK');
          return JSON.stringify(result.rows[0]?.['QUERY PLAN'] ?? result.rows);
        } finally {
          client.release();
        }
      };

      const sinceMs = 1_752_900_000_000;
      const untilMs = 1_752_900_000_000 + (seq + 1) * 1_000;

      // (1) Lane-filtered spend query (buildWhere shape for companionId + runtimeLaneClass
      //     + range). Only the runtime_lane_class index leads with (companion_id,
      //     runtime_lane_class); it must be chosen.
      const lanePlan = await explainPlan(
        `SELECT COALESCE(SUM(effective_cost_usd), 0) AS spend
         FROM model_usage_events
         WHERE companion_id = $1 AND runtime_lane_class = $2
           AND recorded_at_ms >= $3 AND recorded_at_ms < $4`,
        ['companion-a', 'maintenance_reflection', sinceMs, untilMs],
      );
      expect(lanePlan).toContain('idx_model_usage_events_runtime_lane_class_time');

      // (2) Lane + model drill-down (companionId + runtimeLaneClass + model + range): a
      //     pure equality prefix on the index's first three columns plus the trailing
      //     recorded_at_ms range. This is the exact shape the column order optimizes.
      const laneModelPlan = await explainPlan(
        `SELECT COALESCE(SUM(effective_cost_usd), 0) AS spend
         FROM model_usage_events
         WHERE companion_id = $1 AND runtime_lane_class = $2 AND model = $3
           AND recorded_at_ms >= $4 AND recorded_at_ms < $5`,
        ['companion-a', 'foreground_chat', 'model-x', sinceMs, untilMs],
      );
      expect(laneModelPlan).toContain('idx_model_usage_events_runtime_lane_class_time');

      // Note on column order: the index leads with (companion_id, runtime_lane_class,
      // model) — the always-injected tenant filter followed by the two spend dimensions,
      // matching the sibling attribution indexes (origin_time, service_process_time). It
      // is the ONLY index whose prefix an equality lane (± model) predicate can use, so
      // the planner selects it for the lane-scoped spend queries above. An unfiltered
      // GROUP BY runtime_lane_class over a whole companion legitimately prefers a
      // narrower companion-prefixed index + hash aggregate (only a handful of lane
      // groups), which does not depend on this index — so no additive reorder is needed.
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);
});

function makeSessionConfig(dataDir: string): SubstrateConfig {
  return {
    primaryModel: 'test-model',
    primaryProvider: 'test',
    extractionModel: 'test-model',
    extractionProvider: 'test',
    discordToken: '',
    discordBotId: '',
    characterCardPath: '',
    dataDir,
    databasePath: '',
    sessionHistoryBudgetPct: 6,
    memoryRetrievalBudgetPct: 2,
    sessionMessageLimit: 50,
    memoryRetrievalLimit: 15,
    extractionInterval: 5,
    primaryMaxTokens: 16_384,
    extractionMaxTokens: 8_192,
    maintenanceIntervalMs: 300_000,
    defaultContextWindow: 128_000,
    memoryBudgetPct: 20,
    extractionThresholdPct: 30,
    compactionThresholdPct: 70,
    compactionEmotionalSalienceThresholdPct: 75,
    modelRoster: {
      chat: { model: 'test-model', provider: 'test', maxTokens: 16_384, contextWindow: 1_000 },
    },
  };
}

function makeVisionConfig(dataDir: string): SubstrateConfig {
  return {
    ...makeSessionConfig(dataDir),
    companionId: 'companion-a',
    primaryModel: 'vision-model',
    primaryProvider: 'openrouter',
    openRouterApiBaseUrl: 'http://litellm.test/v1',
    modelRegistry: {
      schemaVersion: 1,
      models: [{
        id: 'vision',
        rank: 10,
        identity: {
          provider: 'openrouter',
          model: 'vision-model',
          source: { type: 'openrouter' },
        },
        purposes: [{ purpose: 'vision', primary: true }],
        capabilities: {
          maxOutputTokens: 1024,
          contextWindow: 16_384,
          supportsVision: true,
        },
        tuning: { maxOutputTokens: 1024 },
      }],
    },
  };
}

function makeVisionChargePolicy(): ChargePolicyConfig {
  return {
    schemaVersion: 1,
    runChargeQuotaByLane: {
      interactive: 10,
      background: 10,
      maintenance: 10,
      subagent: 10,
      shard: 10,
    },
    surfaceCosts: {
      localImageGeneration: 0,
      paidImageGeneration: 1,
      analysisWorkbenchExtensionBand: 1,
      subagentLaunch: 1,
      shardLaunch: 1,
      externalModelConsult: 1,
      moaRoundBase: 1,
    },
    moa: {
      perRoundMultiplierByReferenceModelClass: {
        local: 1,
        subscription: 1,
        cheap_cloud: 1,
        premium_cloud: 1,
      },
    },
    referenceModelClassPricing: {
      local: 0,
      subscription: 0,
      cheap_cloud: 1,
      premium_cloud: 1,
    },
    fatigue: makeTestFatiguePolicyConfig(),
  };
}

describe('PostgresModelUsageStore reconciliation', () => {
  it('runs one tenant-scoped analytics grammar across DST buckets, groups, cursors, and export', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-analytics-contract',
      allowExitOnIdle: true,
      max: 2,
    });
    const store = new PostgresModelUsageStore(pool, { companionId: 'analytics-companion' });
    const sinceMs = Date.parse('2026-03-08T05:00:00.000Z');
    const untilMs = Date.parse('2026-03-09T04:00:00.000Z');
    const event = (
      id: string,
      recordedAtMs: number,
      provider: string,
      status: 'success' | 'failure',
      totalCost: number,
    ): ModelUsageEventInput => ({
      logicalCallId: id,
      recordedAtMs,
      startedAtMs: recordedAtMs - 250,
      completedAtMs: recordedAtMs,
      durationMs: 250,
      ttftMs: 50,
      status,
      settlement: status === 'success' ? 'complete' : 'partial',
      callKind: 'chat',
      attribution: {
        companionId: 'analytics-companion',
        channelId: `${provider}-channel`,
        channelType: 'api',
        callType: 'chat',
        purpose: 'analytics-contract',
      },
      provider,
      model: `${provider}-model`,
      inputTokens: 10,
      cacheReadTokens: 3,
      cacheWriteTokens: 2,
      outputTokens: 5,
      totalTokens: 20,
      providerCost: {
        input: totalCost / 4,
        cacheRead: totalCost / 4,
        cacheWrite: totalCost / 4,
        output: totalCost / 4,
        total: totalCost,
      },
      effectiveCost: {
        input: totalCost / 4,
        cacheRead: totalCost / 4,
        cacheWrite: totalCost / 4,
        output: totalCost / 4,
        total: totalCost,
      },
      costSource: 'provider',
      currency: 'USD',
    });

    try {
      await store.recordUsageEvent(event(
        'analytics-previous',
        sinceMs - 30 * 60_000,
        'provider-previous',
        'success',
        0.04,
      ));
      await store.recordUsageEvent(event('analytics-a', sinceMs + 30 * 60_000, 'provider-a', 'success', 0.03));
      await store.recordUsageEvent(event('analytics-b', sinceMs + 2.5 * 60 * 60_000, 'provider-b', 'failure', 0.02));
      await store.recordUsageEvent(event('analytics-c', sinceMs + 10 * 60 * 60_000, 'provider-c', 'success', 0.01));

      const query = {
        range: 'custom' as const,
        sinceMs,
        untilMs,
        timezone: 'America/New_York',
        bucket: 'hour' as const,
        groupBy: ['provider', 'status'] as ModelUsageGroupDimension[],
        topN: 1,
        limit: 2,
      };
      const first = await store.getUsageData(query, [
        'resolvedRange', 'totals', 'timeSeries', 'previousPeriod', 'seriesByModel', 'groups', 'eventPage',
      ]);
      const { totalsAndTimeSeries } = await store.getUsageData(query, ['totalsAndTimeSeries']);
      expect(totalsAndTimeSeries).toEqual({ totals: first.totals, timeSeries: first.timeSeries });
      expect(first.resolvedRange).toMatchObject({
        sinceMs,
        untilMs,
        timezone: 'America/New_York',
        bucket: 'hour',
        boundary: '[sinceMs, untilMs)',
      });
      expect(first.totals).toMatchObject({
        calls: 3,
        successfulCalls: 2,
        failedCalls: 1,
        inputTokens: 30,
        cacheReadTokens: 9,
        cacheWriteTokens: 6,
        outputTokens: 15,
        totalTokens: 60,
        providerCostUsd: 0.06,
        totalCostUsd: 0.06,
        totalDurationMs: 750,
        averageTtftMs: 50,
      });
      expect(first.totals.providerCost).toMatchObject({
        inputUsd: 0.015,
        inputKnownCalls: 3,
        cacheReadUsd: 0.015,
        cacheWriteUsd: 0.015,
        outputUsd: 0.015,
        totalKnownCalls: 3,
      });
      expect(first.previousPeriod).toMatchObject({
        sinceMs: sinceMs - (untilMs - sinceMs),
        untilMs: sinceMs,
        totals: {
          calls: 1,
          successfulCalls: 1,
          failedCalls: 0,
          totalTokens: 20,
          totalCostUsd: 0.04,
        },
      });
      expect(first.timeSeries).toHaveLength(23);
      expect(first.timeSeries.reduce((sum, bucket) => sum + bucket.calls, 0)).toBe(3);
      expect(first.timeSeries.filter(bucket => bucket.calls === 0)).toHaveLength(20);
      expect(first.seriesByModel).toEqual([
        expect.objectContaining({
          key: 'provider-a:provider-a-model',
          startMs: sinceMs,
          calls: 1,
          totalTokens: 20,
          totalCostUsd: 0.03,
        }),
        expect.objectContaining({
          key: 'provider-b:provider-b-model',
          startMs: sinceMs + 2 * 60 * 60_000,
          calls: 1,
          totalCostUsd: 0.02,
        }),
        expect.objectContaining({
          key: 'provider-c:provider-c-model',
          startMs: sinceMs + 10 * 60 * 60_000,
          calls: 1,
          totalCostUsd: 0.01,
        }),
      ]);
      expect(first.groups).toHaveLength(2);
      expect(first.groups[0]).toMatchObject({
        dimensions: { provider: 'provider-a', status: 'success' },
        isOther: false,
        metrics: { calls: 1, totalCostUsd: 0.03 },
      });
      expect(first.groups[1]).toMatchObject({ isOther: true, metrics: { calls: 2, totalCostUsd: 0.03 } });
      expect(first.groups.reduce((sum, group) => sum + group.metrics.calls, 0)).toBe(first.totals.calls);

      const ascending = await store.getUsageData({
        ...query,
        sortBy: 'effectiveCostUsd',
        sortDirection: 'asc',
      }, ['groups']);
      expect(ascending.groups[0]).toMatchObject({
        dimensions: { provider: 'provider-c', status: 'success' },
        metrics: { totalCostUsd: 0.01 },
      });

      expect(first.eventPage.items.map(item => item.id)).toEqual(['analytics-c:0', 'analytics-b:0']);
      expect(first.eventPage.hasMore).toBe(true);
      const cursor = first.eventPage.nextCursor ?? undefined;
      const second = await store.getUsageData({ ...query, cursor }, ['eventPage']);
      expect(second.eventPage.items.map(item => item.id)).toEqual(['analytics-a:0']);
      expect(second.eventPage.hasMore).toBe(false);
      await expect(store.getUsageData({ ...query, provider: 'different', cursor }, ['eventPage']))
        .rejects.toThrow('cursor');

      const expensive = await store.getUsageData({ ...query, eventOrder: 'expensive' }, ['eventPage']);
      expect(expensive.eventPage.items.map(item => item.id)).toEqual(['analytics-a:0', 'analytics-b:0']);

      const exported = await store.exportUsageEvents(query);
      expect(exported.rows.map(row => row.id)).toEqual(['analytics-a:0', 'analytics-b:0', 'analytics-c:0']);
      expect(exported.rows[0]).not.toHaveProperty('metadata');
      expect(exported.rows[0]).not.toHaveProperty('errorMessage');
      const injected = { ...query, provider: "provider-a' OR 1=1 --" };
      expect((await store.getUsageData(injected, ['totals'])).totals.calls).toBe(0);
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('reconciles canonical PostgreSQL attempts with the original charge ledger after restart', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const writerPool = createPostgresPool(databaseUrl, {
      applicationName: 'charge-cost-reconciliation-writer',
      allowExitOnIdle: true,
      max: 1,
    });
    const operatorPool = createPostgresPool(databaseUrl, {
      applicationName: 'charge-cost-reconciliation-operator',
      allowExitOnIdle: true,
      max: 1,
    });
    const dataDir = mkdtempSync(join(tmpdir(), 'charge-cost-reconciliation-'));
    const ledgerPath = join(dataDir, 'charge-ledger.jsonl');
    const nowMs = Date.UTC(2026, 6, 14, 12, 0, 0);
    const writer = new PostgresModelUsageStore(writerPool, { companionId: 'companion-a' });
    const firstLedger = new RunChargeLedger(ledgerPath, null, { now: () => nowMs });
    try {
      firstLedger.recordChargeEvent({
        eventId: 'charge-exact',
        timestampMs: nowMs - 1_000,
        lane: 'interactive',
        surface: 'externalModelConsult',
        amount: 3,
        quota: 10,
        spentAfter: 3,
        remainingAfter: 7,
        lineage: { runId: 'run-exact', rootRunId: 'root-exact' },
        companionId: 'companion-a',
        channelId: 'channel-a',
      });
      firstLedger.recordChargeEvent({
        eventId: 'charge-non-model',
        timestampMs: nowMs - 900,
        lane: 'interactive',
        surface: 'subagentLaunch',
        amount: 2,
        quota: 10,
        spentAfter: 5,
        remainingAfter: 5,
        lineage: { runId: 'run-memory', rootRunId: 'root-memory' },
        companionId: 'companion-a',
        channelId: 'channel-a',
      });
      await writer.recordUsageEvent({
        logicalCallId: 'usage-exact',
        attempt: 1,
        recordedAtMs: nowMs - 800,
        status: 'success',
        settlement: 'complete',
        callKind: 'chat',
        attribution: {
          companionId: 'companion-a',
          channelId: 'channel-a',
          callType: 'chat',
          purpose: 'reconciliation-test',
          chargeEventId: 'charge-exact',
          chargeLane: 'interactive',
          chargeSurface: 'externalModelConsult',
          chargeRunId: 'run-exact',
          chargeRootRunId: 'root-exact',
        },
        provider: 'provider-a',
        model: 'model-a',
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        providerCost: { total: 0.5 },
        effectiveCost: { total: 0.5 },
        costSource: 'provider',
        currency: 'USD',
      });
      await writer.recordUsageEvent({
        logicalCallId: 'usage-unmatched',
        attempt: 1,
        recordedAtMs: nowMs - 700,
        status: 'success',
        settlement: 'complete',
        callKind: 'completion',
        attribution: {
          companionId: 'companion-a',
          channelId: 'channel-a',
          callType: 'background',
          purpose: 'reconciliation-test',
          chargeEventId: 'missing-charge',
          chargeLane: 'background',
          chargeSurface: 'externalModelConsult',
          chargeRunId: 'run-missing',
          chargeRootRunId: 'root-missing',
        },
        provider: 'provider-b',
        model: 'model-b',
        inputTokens: 4,
        outputTokens: 1,
        totalTokens: 5,
        providerCost: { total: 0.3 },
        effectiveCost: { total: 0.3 },
        costSource: 'provider',
        currency: 'USD',
      });
      firstLedger.close();

      const restartedLedger = new RunChargeLedger(ledgerPath, null, { now: () => nowMs });
      const operatorStore = new PostgresModelUsageStore(operatorPool, { companionId: 'companion-a' });
      const service = new AdminChargeCostReconciliationDataService(
        restartedLedger,
        operatorStore,
        'companion-a',
      );
      const data = await service.getChargeCostReconciliation({
        sinceMs: nowMs - 2_000,
        untilMs: nowMs,
      });

      expect(data.sourceTotals).toMatchObject({
        chargeUnits: 5,
        chargeEvents: 2,
        calls: 2,
        providerCostUsd: 0.8,
        effectiveCostUsd: 0.8,
      });
      expect(data.buckets.attributable).toMatchObject({
        chargeUnits: 3,
        calls: 1,
        effectiveCostUsd: 0.5,
        dollarsPerChargeUnit: 0.166666666667,
      });
      expect(data.buckets.nonModelCharges).toMatchObject({ chargeUnits: 2, calls: 0 });
      expect(data.buckets.usageWithoutCharge).toMatchObject({
        chargeUnits: 0,
        calls: 1,
        effectiveCostUsd: 0.3,
      });
      expect(data.breakdowns.bySurface).toEqual([
        expect.objectContaining({ key: 'externalModelConsult', chargeUnits: 3, calls: 1 }),
      ]);
      restartedLedger.close();
    } finally {
      firstLedger.close();
      await writerPool.end();
      await operatorPool.end();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('loads only calls a charge can match and lets the ledger add up all others', async () => {
    await withStore(async (store, pool, statements, receivedRows) => {
      const atMs = Date.UTC(2026, 6, 14, 12);
      const call = async (
        logicalCallId: string,
        attribution: Omit<ModelUsageEventInput['attribution'], 'callType' | 'purpose'> = {},
      ): Promise<void> => await store.recordUsageEvent({
        logicalCallId,
        recordedAtMs: atMs,
        status: 'success',
        callKind: 'chat',
        attribution: { companionId: 'companion-a', callType: 'chat', purpose: 'chat', ...attribution },
        provider: 'provider-a',
        model: 'model-a',
        inputTokens: 10,
        outputTokens: 5,
        providerCost: { total: 0.25 },
      });
      await call('exact', {
        chargeEventId: 'charge-exact', chargeSurface: 'externalModelConsult', chargeLane: 'interactive',
        chargeRunId: 'run-exact', chargeRootRunId: 'run-exact',
      });
      await call('lineage', {
        chargeSurface: 'paidImageGeneration', chargeLane: 'interactive',
        chargeRunId: 'run-image', chargeRootRunId: 'run-image',
      });
      await call('charge-gone', { chargeEventId: 'charge-gone' });
      await call('plain-1');
      const charge = (eventId: string, surface: ChargePolicySurface, amount: number, runId: string) => (
        fromPartial<RunChargeLedgerEntry>({
          eventId,
          event: {
            eventId, timestampMs: atMs, lane: 'interactive', surface, amount,
            companionId: 'companion-a', lineage: { runId, rootRunId: runId },
          },
        })
      );
      const service = new AdminChargeCostReconciliationDataService({
        listReconciliationEntries: async () => [
          charge('charge-exact', 'externalModelConsult', 3, 'run-exact'),
          charge('charge-lineage', 'paidImageGeneration', 5, 'run-image'),
          charge('charge-unused', 'externalModelConsult', 2, 'run-unused'),
          charge('charge-non-model', 'subagentLaunch', 1, 'run-launch'),
        ],
      }, store, 'companion-a');

      let plainCalls = 1;
      for (const count of [30, 3_000]) {
        await pool.query(`
          INSERT INTO model_usage_events
          SELECT copy.*
          FROM model_usage_events AS plain,
            generate_series($1::integer, $2::integer) AS n,
            jsonb_populate_record(plain, jsonb_build_object(
              'id', 'plain-' || n || ':0', 'logical_call_id', 'plain-' || n
            )) AS copy
          WHERE plain.logical_call_id = 'plain-1'
        `, [plainCalls + 1, count]);
        plainCalls = count;
        const sent = statements.length;
        const received = receivedRows();
        const data = await service.getChargeCostReconciliation({ sinceMs: atMs, untilMs: atMs + 1 });

        // Three calls a charge can match, and one row with the sum of all others.
        expect({ statements: statements.length - sent, rows: receivedRows() - received })
          .toEqual({ statements: 2, rows: 4 });
        expect(data.sourceTotals).toMatchObject({
          chargeUnits: 11, chargeEvents: 4, calls: count + 3, totalTokens: 15 * (count + 3),
          effectiveCostUsd: 0.25 * (count + 3),
        });
        expect(data.buckets.attributable).toMatchObject({ chargeUnits: 8, calls: 2, effectiveCostUsd: 0.5 });
        expect(data.buckets.usageWithoutCharge).toMatchObject({
          chargeUnits: 0, calls: count + 1, effectiveCostUsd: 0.25 * (count + 1),
        });
        expect(data.buckets.chargedWithoutUsage).toMatchObject({ chargeUnits: 2, calls: 0 });
        expect(data.buckets.nonModelCharges).toMatchObject({ chargeUnits: 1, calls: 0 });
        expect(data.coverage.usage).toEqual({
          totalCalls: count + 3,
          attributableCalls: 2,
          coveragePercent: Math.round(20_000 / (count + 3)) / 100,
        });
        expect(data.ledgerReconciliation.usage.reconciled).toBe(true);
        expect(data).not.toHaveProperty('groups');
      }
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('reconciles the dashboard selected range with canonical usage across process and operator restarts', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const writerPool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-dashboard-writer',
      allowExitOnIdle: true,
      max: 1,
    });
    const operatorPool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-dashboard-operator',
      allowExitOnIdle: true,
      max: 1,
    });
    const nowMs = Date.UTC(2026, 6, 14, 12, 0, 0, 0);
    const writer = new PostgresModelUsageStore(writerPool, { companionId: 'dashboard-companion' });
    const operatorStore = new PostgresModelUsageStore(operatorPool, { companionId: 'dashboard-companion' });
    const modelUsage = new AdminModelUsageDataService(operatorStore);
    const makeDashboard = () => new AdminDashboardDataService({
      getMemoryStatsForRequest: async () => ({ total: 0, avgSalience: 0, byType: {} }),
      sessionStore: {
        listChannels: () => [],
      } as unknown as SessionStore,
      scheduler: { taskCount: 0 } as Scheduler,
      shardManager: {
        getActiveCount: () => 0,
        getActiveShards: () => [],
      } as unknown as ShardExecutionPort,
      eventBus: new EventBus(),
      modelUsageService: modelUsage,
      now: () => nowMs,
    });

    try {
      await writer.recordUsageEvent({
        logicalCallId: 'dashboard-provider-call',
        recordedAtMs: nowMs - 2_000,
        startedAtMs: nowMs - 2_100,
        status: 'success',
        settlement: 'complete',
        callKind: 'chat',
        attribution: {
          companionId: 'dashboard-companion',
          callType: 'chat',
          purpose: 'dashboard-reconciliation',
        },
        provider: 'provider-a',
        model: 'model-a',
        inputTokens: 100,
        outputTokens: 40,
        cacheReadTokens: 30,
        cacheWriteTokens: 20,
        totalTokens: 190,
        providerCost: { input: 0.006, output: 0.008, cacheRead: 0.002, cacheWrite: 0.004, total: 0.02 },
        estimatedCost: { total: 0.03 },
        effectiveCost: { input: 0.006, output: 0.008, cacheRead: 0.002, cacheWrite: 0.004, total: 0.02 },
        providerCostUsd: 0.02,
        estimatedCostUsd: 0.03,
        effectiveCostUsd: 0.02,
        costSource: 'provider',
        currency: 'USD',
      });
      await writer.recordUsageEvent({
        logicalCallId: 'dashboard-estimated-call',
        recordedAtMs: nowMs - 1_000,
        startedAtMs: nowMs - 1_100,
        status: 'failure',
        settlement: 'partial',
        callKind: 'completion',
        attribution: {
          companionId: 'dashboard-companion',
          callType: 'background',
          purpose: 'dashboard-reconciliation',
        },
        provider: 'provider-b',
        model: 'model-b',
        inputTokens: 50,
        outputTokens: 10,
        cacheReadTokens: 5,
        cacheWriteTokens: 2,
        totalTokens: 67,
        estimatedCost: { total: 0.04 },
        effectiveCost: { total: 0.04 },
        estimatedCostUsd: 0.04,
        effectiveCostUsd: 0.04,
        costSource: 'estimate',
        currency: 'USD',
      });

      const query = { sinceMs: startOfDashboardUtcDay(nowMs), untilMs: nowMs, limit: 1 };
      const canonical = await modelUsage.getModelUsageData(query, ['totals']);
      const firstDashboard = await makeDashboard().getDashboardData({ costWindow: 'today' });

      expect(firstDashboard.stats.modelUsage.usage).toEqual({
        calls: canonical.totals.calls,
        successfulCalls: canonical.totals.successfulCalls,
        failedCalls: canonical.totals.failedCalls,
        inputTokens: canonical.totals.inputTokens,
        outputTokens: canonical.totals.outputTokens,
        cacheReadTokens: canonical.totals.cacheReadTokens,
        cacheWriteTokens: canonical.totals.cacheWriteTokens,
        totalTokens: canonical.totals.totalTokens,
        providerCostUsd: canonical.totals.providerCostUsd,
        estimatedCostUsd: canonical.totals.estimatedCostUsd,
        effectiveCostUsd: canonical.totals.totalCostUsd,
      });
      expect(firstDashboard.stats.modelUsage.usage).toMatchObject({
        calls: 2,
        successfulCalls: 1,
        failedCalls: 1,
        inputTokens: 150,
        outputTokens: 50,
        cacheReadTokens: 35,
        cacheWriteTokens: 22,
        totalTokens: 257,
        providerCostUsd: 0.02,
        estimatedCostUsd: 0.07,
        effectiveCostUsd: 0.06,
      });
      expect(firstDashboard.stats.modelUsage.freshness.latestEventAtMs).toBe(nowMs - 1_000);

      await writer.recordUsageEvent({
        logicalCallId: 'dashboard-cross-process-call',
        recordedAtMs: nowMs - 500,
        startedAtMs: nowMs - 600,
        status: 'success',
        settlement: 'complete',
        callKind: 'embedding',
        attribution: {
          companionId: 'dashboard-companion',
          callType: 'memory',
          purpose: 'dashboard-cross-process-refresh',
        },
        provider: 'provider-c',
        model: 'model-c',
        inputTokens: 25,
        totalTokens: 25,
        estimatedCost: { total: 0.01 },
        effectiveCost: { total: 0.01 },
        estimatedCostUsd: 0.01,
        effectiveCostUsd: 0.01,
        costSource: 'estimate',
        currency: 'USD',
      });

      const restartedOperator = await makeDashboard().getDashboardData({ costWindow: 'today' });
      expect(restartedOperator.stats.modelUsage).toMatchObject({
        selected: 'today',
        usage: { calls: 3, totalTokens: 282, effectiveCostUsd: 0.07 },
        freshness: {
          state: 'fresh',
          source: 'postgres_model_usage',
          dataThroughMs: nowMs,
          latestEventAtMs: nowMs - 500,
        },
      });
      expect(restartedOperator.stats.transientSessionTelemetry.turnsSinceOperatorStart).toBe(0);
    } finally {
      await Promise.all([writerPool.end(), operatorPool.end()]);
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('moves the same dashboard from unavailable to fresh to stale across real PostgreSQL outages', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseName, databaseUrl } = await harness.createDatabase();
    if (!/^psfn_[0-9a-f]{32}$/.test(databaseName)) {
      throw new Error(`Unexpected Postgres test database name: ${databaseName}`);
    }
    const adminPool = createPostgresPool(harness.adminDatabaseUrl, {
      applicationName: 'model-usage-dashboard-outage-admin',
      allowExitOnIdle: true,
      max: 1,
    });
    const writerPool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-dashboard-outage-writer',
      allowExitOnIdle: true,
      max: 1,
    });
    const unavailablePool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-dashboard-outage-unavailable',
      allowExitOnIdle: true,
      max: 1,
    });
    // Terminated idle clients emit pool-level errors outside the awaited query path.
    // Capture those expected outage signals so they cannot become unhandled events.
    const expectedPoolErrors: Error[] = [];
    for (const pool of [writerPool, unavailablePool]) {
      pool.on('error', error => expectedPoolErrors.push(error));
    }
    const setDatabaseAvailability = async (available: boolean): Promise<void> => {
      await adminPool.query(
        `ALTER DATABASE "${databaseName}" WITH ALLOW_CONNECTIONS ${available ? 'true' : 'false'}`,
      );
      if (!available) {
        await adminPool.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [databaseName],
        );
      }
    };
    const nowMs = Date.UTC(2026, 6, 14, 13, 0, 0, 0);
    const companionId = 'dashboard-outage-companion';
    const writer = new PostgresModelUsageStore(writerPool, { companionId });
    const unavailableStore = new PostgresModelUsageStore(unavailablePool, { companionId });
    let recoveryPool: Pool | undefined;
    let activeModelUsageService = new AdminModelUsageDataService(unavailableStore);
    const switchableModelUsageService: AdminModelUsageService = {
      getModelUsageData: (query, parts) => activeModelUsageService.getModelUsageData(query, parts),
    };
    const dashboard = new AdminDashboardDataService({
      getMemoryStatsForRequest: async () => ({ total: 0, avgSalience: 0, byType: {} }),
      sessionStore: {
        listChannels: () => [],
      } as unknown as SessionStore,
      scheduler: { taskCount: 0 } as Scheduler,
      shardManager: {
        getActiveCount: () => 0,
        getActiveShards: () => [],
      } as unknown as ShardExecutionPort,
      eventBus: new EventBus(),
      modelUsageService: switchableModelUsageService,
      now: () => nowMs,
    });

    try {
      await writer.recordUsageEvent({
        logicalCallId: 'dashboard-outage-call',
        recordedAtMs: nowMs - 1_000,
        startedAtMs: nowMs - 1_100,
        status: 'success',
        settlement: 'complete',
        callKind: 'completion',
        attribution: {
          companionId,
          callType: 'background',
          purpose: 'dashboard-outage-recovery',
        },
        provider: 'provider-a',
        model: 'model-a',
        inputTokens: 12,
        outputTokens: 3,
        totalTokens: 15,
        providerCost: { total: 0.02 },
        effectiveCost: { total: 0.02 },
        providerCostUsd: 0.02,
        effectiveCostUsd: 0.02,
        costSource: 'provider',
        currency: 'USD',
      });
      await unavailableStore.getUsageData({ limit: 1 }, ['totals']);
      await setDatabaseAvailability(false);

      const unavailable = await dashboard.getDashboardData({ costWindow: 'today' });
      expect(unavailable.stats.modelUsage).toMatchObject({
        usage: null,
        freshness: { state: 'unavailable', source: 'postgres_model_usage' },
      });

      await setDatabaseAvailability(true);
      // Start the recovery store only after PostgreSQL accepts connections again.
      // Its eager migration promise must not race the deliberate outage under load.
      recoveryPool = createPostgresPool(databaseUrl, {
        applicationName: 'model-usage-dashboard-outage-recovery',
        allowExitOnIdle: true,
        max: 1,
      });
      recoveryPool.on('error', error => expectedPoolErrors.push(error));
      const recoveryStore = new PostgresModelUsageStore(recoveryPool, { companionId });
      activeModelUsageService = new AdminModelUsageDataService(recoveryStore);
      const fresh = await dashboard.getDashboardData({ costWindow: 'today' });
      expect(fresh.stats.modelUsage).toMatchObject({
        usage: { calls: 1, totalTokens: 15, effectiveCostUsd: 0.02 },
        freshness: {
          state: 'fresh',
          source: 'postgres_model_usage',
          latestEventAtMs: nowMs - 1_000,
        },
      });

      await setDatabaseAvailability(false);
      const stale = await dashboard.getDashboardData({ costWindow: 'today' });
      expect(stale.stats.modelUsage).toMatchObject({
        usage: { calls: 1, totalTokens: 15, effectiveCostUsd: 0.02 },
        freshness: { state: 'stale', source: 'postgres_model_usage' },
      });
      expect(expectedPoolErrors.every(error => (
        /terminating connection|connection terminated/i.test(error.message)
      ))).toBe(true);
    } finally {
      await setDatabaseAvailability(true);
      await Promise.all([
        writerPool.end(),
        unavailablePool.end(),
        ...(recoveryPool ? [recoveryPool.end()] : []),
      ]);
      await adminPool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('serializes eager migrations across independent stores on a pristine database', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pools = Array.from({ length: 12 }, (_, index) => createPostgresPool(databaseUrl, {
      applicationName: `model-usage-concurrent-${index}`,
      allowExitOnIdle: true,
      max: 1,
    }));
    const stores = pools.map(pool => new PostgresModelUsageStore(pool, {
      companionId: 'companion-concurrent',
    }));

    try {
      await Promise.all(stores.map(async (store, index) => {
        await store.recordUsageEvent({
          logicalCallId: `concurrent-call-${index}`,
          recordedAtMs: 1_752_300_000_000 + index,
          startedAtMs: 1_752_299_999_900 + index,
          status: 'success',
          callKind: 'completion',
          attribution: { callType: 'background', purpose: 'concurrent-startup' },
          provider: 'test-provider',
          model: 'test-model',
          inputTokens: 1,
          totalTokens: 1,
          costSource: 'none',
        });
      }));
      const results = await Promise.all(stores.map(store => store.getUsageData({ limit: 1 }, ['totals'])));
      expect(results).toHaveLength(12);
      expect(results.every(result => result.totals.calls === 12)).toBe(true);
    } finally {
      await Promise.all(pools.map(pool => pool.end()));
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('persists production logical-conversation attribution through embedding accounting', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-conversation-attribution',
      allowExitOnIdle: true,
      max: 1,
    });
    const dataDir = mkdtempSync(join(tmpdir(), 'model-usage-conversation-'));
    try {
      const sessionManager = new SessionManager(
        new SessionStore(dataDir),
        makeSessionConfig(dataDir),
      );
      const runtime = new TurnSupportRuntime({
        eventBus: new EventBus(),
        sessionManager,
        hashPromptText: text => `hash:${text.length}`,
        resolveContextWindow: () => 1_000,
      });
      const sourceChannelId = 'discord:guild:conversation-room';
      const reset = sessionManager.resetSourceChannelSession({
        sourceChannelId,
        actor: 'operator',
        reason: 'clean conversation boundary',
        mode: 'fresh_split',
      });
      const correlation = runtime.buildTurnCorrelation({
        id: 'root-initiation-1',
        channelId: sourceChannelId,
        channelType: 'discord',
        authorId: 'user-1',
        authorName: 'User',
        content: 'begin the new conversation',
        timestamp: new Date('2026-07-14T00:00:00.000Z'),
      }, 'chat', createTurnId(), 'root-initiation-1', reset.newLogicalSessionId);
      const store = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
      const accountedEmbedding = withEmbeddingUsageAccounting({
        kind: 'api' as const,
        model: 'test-embedding-model',
        dims: 2,
        async embed() { return new Float32Array([1, 2]); },
        async embedBatch() { return [new Float32Array([1, 2])]; },
        async embedBatchWithUsage() {
          return {
            embeddings: [new Float32Array([1, 2])],
            usageDetails: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
          };
        },
      }, store, { companionId: 'companion-a' });

      await runWithRequestContext({
        ...correlation,
        originStage: 'extraction',
      }, async () => {
        await accountedEmbedding.embedBatch(['hello']);
      });

      await store.finishOpenBookings();
      const usage = await store.getUsageData({
        conversationId: reset.newLogicalSessionId,
        rootInitiationId: 'root-initiation-1',
        groupBy: ['sessionId', 'channelId'],
      }, ['totals', 'recentEvents', 'attributionCoverage', 'groups']);
      expect(usage.totals.calls).toBe(1);
      expect(usage.recentEvents[0]?.attribution).toMatchObject({
        sessionId: reset.newLogicalSessionId,
        channelId: sourceChannelId,
        conversationId: reset.newLogicalSessionId,
        rootInitiationId: 'root-initiation-1',
        originStage: 'embedding',
        chargeLane: 'background',
        chargeSurface: 'unknown',
      });
      expect(usage.attributionCoverage.byDimension).toMatchObject({
        chargeLane: { knownCalls: 1, unknownCalls: 0, coveragePercent: 100 },
        sessionId: { knownCalls: 1, unknownCalls: 0, coveragePercent: 100 },
      });
      expect(usage.groups.map(group => group.dimensions)).toEqual([
        { sessionId: reset.newLogicalSessionId, channelId: sourceChannelId },
      ]);
    } finally {
      await pool.end();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('persists charged vision provider work with complete logical-conversation attribution', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-vision-attribution',
      allowExitOnIdle: true,
      max: 1,
    });
    const dataDir = mkdtempSync(join(tmpdir(), 'model-usage-vision-'));
    try {
      const config = makeVisionConfig(dataDir);
      const sessionManager = new SessionManager(new SessionStore(dataDir), config);
      const runtime = new TurnSupportRuntime({
        eventBus: new EventBus(),
        sessionManager,
        hashPromptText: text => `hash:${text.length}`,
        resolveContextWindow: () => 16_384,
      });
      const sourceChannelId = 'discord:guild:vision-room';
      const reset = sessionManager.resetSourceChannelSession({
        sourceChannelId,
        actor: 'operator',
        reason: 'fresh vision conversation',
        mode: 'fresh_split',
      });
      const correlation = runtime.buildTurnCorrelation({
        id: 'vision-root-initiation',
        channelId: sourceChannelId,
        channelType: 'discord',
        authorId: 'user-vision',
        authorName: 'Vision User',
        content: 'review these images',
        timestamp: new Date('2026-07-14T00:00:00.000Z'),
      }, 'chat', createTurnId(), 'vision-root-initiation', reset.newLogicalSessionId);
      const store = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
      const providerSurfaces: Array<string | undefined> = [];
      const providerChargeEventIds: Array<string | undefined> = [];
      const mockRuntime: ProviderRuntime = {
        getProviders: () => ['openrouter'],
        getModels: () => [{
          id: 'vision-model',
          provider: 'openrouter',
          name: 'vision-model',
          api: 'openai-completions',
          baseUrl: 'https://openrouter.ai/api/v1',
          input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 16_384,
          maxTokens: 1024,
        }],
        getModel: () => undefined,
        getAuth: async () => undefined,
        resolveProviderApiKey: () => undefined,
        complete: async () => {
          providerSurfaces.push(getRunChargeSnapshot()?.surface);
          providerChargeEventIds.push(getRunChargeSnapshot()?.chargeEventId);
          return {
            content: [{ type: 'text', text: 'The image is clear and consistent.' }],
            model: 'vision-model',
            usage: { input: 10, output: 5, totalTokens: 15 },
            stopReason: 'stop',
          } as never;
        },
        stream: async function* () { /* unused */ },
      } as ProviderRuntime;
      const llmClient = new LLMClient(
        { ...config, openRouterApiBaseUrl: undefined },
        {
          usageRecorder: store,
          runtime: mockRuntime,
        },
      );
      const reviewer = new DefaultImageVisionReviewer({
        llmProvider: llmClient,
        binaryFetcher: vi.fn(async () => ({
          dataBase64: 'AQID',
          mimeType: 'image/png',
          sizeBytes: 3,
        })),
      });
      const tool = createGenerateImageTool({
        create: vi.fn(async () => ({
          provider: 'comfyui' as const,
          mode: 'create' as const,
          model: 'local-vision-image',
          fallbackUsed: false,
          images: [{ url: 'https://images.example.test/generated.png' }],
        })),
        edit: vi.fn(),
      }, reviewer);
      const executeInTurn = async (
        runId: string,
        params: Record<string, unknown>,
      ) => await runWithChargeContext({
        chargePolicy: makeVisionChargePolicy(),
        lane: 'interactive',
        runId,
      }, async () => await runWithRequestContext(correlation, async () => {
          await tool.execute(runId, params, undefined as never);
        }));

      await executeInTurn('vision-generated-review', {
        action: 'generate',
        provider: 'comfyui',
        prompt: 'a quiet reading room',
      });
      await executeInTurn('vision-direct-analyze', {
        action: 'analyze',
        input_urls: ['https://images.example.test/direct.png'],
        question: 'What is visible?',
      });

      expect(providerSurfaces).toEqual([
        'externalModelConsult',
        'externalModelConsult',
      ]);
      expect(providerChargeEventIds).toEqual([
        expect.any(String),
        expect.any(String),
      ]);
      expect(new Set(providerChargeEventIds).size).toBe(2);
      await store.finishOpenBookings();
      const usage = await store.getUsageData({ limit: 10 }, ['totals', 'recentEvents']);
      expect(usage.totals.calls).toBe(2);
      expect(usage.recentEvents).toHaveLength(2);
      expect(usage.recentEvents.every(event => (
        event.attribution.sessionId === reset.newLogicalSessionId
        && event.attribution.channelId === sourceChannelId
        && event.attribution.channelType === 'discord'
        && event.attribution.conversationId === reset.newLogicalSessionId
        && event.attribution.rootInitiationId === 'vision-root-initiation'
        && event.attribution.chargeSurface === 'externalModelConsult'
        && providerChargeEventIds.includes(event.attribution.chargeEventId)
      ))).toBe(true);
      const exactChargeUsage = await store.getUsageData({
        chargeEventId: providerChargeEventIds[0],
      }, ['totals']);
      expect(exactChargeUsage.totals.calls).toBe(1);
    } finally {
      await pool.end();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('keeps unknown historical prices explicit and independent of the event display window', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-garden-cost-hydration',
      allowExitOnIdle: true,
      max: 1,
    });
    try {
      const store = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
      for (const index of [1, 2]) {
        await store.recordUsageEvent({
          logicalCallId: `garden-unpriced-${index}`,
          recordedAtMs: 1_752_600_000_000 + index,
          startedAtMs: 1_752_599_999_900 + index,
          status: 'success',
          settlement: 'complete',
          callKind: 'completion',
          attribution: {
            companionId: 'companion-a',
            sessionId: 'garden-session',
            channelId: 'channel-1',
            channelType: 'api',
            callType: 'background',
            purpose: 'garden-hydration',
          },
          provider: 'litellm',
          model: 'deepseek/deepseek-v4-pro',
          inputTokens: 1000,
          outputTokens: 500,
          totalTokens: 1500,
          costSource: 'none',
        });
      }
      const service = new AdminModelUsageDataService(store);
      const groupBy: ModelUsageGroupDimension[] = ['channelId', 'costSource'];

      const parts = ['recentEvents', 'totals', 'groups', 'byChannel'] as const;
      const atLimitOne = await service.getModelUsageData({ groupBy, limit: 1 }, parts);
      const atLimitTwo = await service.getModelUsageData({ groupBy, limit: 2 }, parts);

      expect(atLimitOne.recentEvents).toHaveLength(1);
      expect(atLimitTwo.recentEvents).toHaveLength(2);
      expect(atLimitOne.totals.totalCostUsd).toBe(0);
      expect(atLimitTwo.totals.totalCostUsd).toBe(0);
      expect(atLimitOne.byChannel).toEqual(atLimitTwo.byChannel);
      expect(atLimitOne.byChannel).toEqual([
        expect.objectContaining({ key: 'channel-1', calls: 2, totalCostUsd: 0 }),
      ]);
      expect(atLimitOne.groups).toEqual(atLimitTwo.groups);
      expect(atLimitOne.groups).toEqual([
        expect.objectContaining({
          dimensions: { channelId: 'channel-1', costSource: 'none' },
          metrics: expect.objectContaining({ calls: 2, totalCostUsd: 0 }),
        }),
      ]);
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('returns stable top-N plus Other independently of the event display window', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-garden-full-group-ranking',
      allowExitOnIdle: true,
      max: 2,
    });
    try {
      const store = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
      await Promise.all(Array.from({ length: 21 }, async (_, offset) => {
        const index = offset + 1;
        const suffix = String(index).padStart(2, '0');
        const isExpensiveOmittedGroup = index === 21;
        await store.recordUsageEvent({
          logicalCallId: `garden-ranked-${suffix}`,
          recordedAtMs: 1_752_700_000_000 + index,
          startedAtMs: 1_752_699_999_900 + index,
          status: 'success',
          settlement: 'complete',
          callKind: 'completion',
          attribution: {
            companionId: 'companion-a',
            sessionId: 'garden-ranked-session',
            channelId: `channel-${suffix}`,
            channelType: 'api',
            callType: 'background',
            purpose: 'garden-full-group-ranking',
          },
          provider: 'litellm',
          model: `model-${suffix}`,
          inputTokens: isExpensiveOmittedGroup ? 1 : 1000,
          totalTokens: isExpensiveOmittedGroup ? 1 : 1000,
          costSource: 'none',
        });
      }));
      const service = new AdminModelUsageDataService(store);

      const parts = ['recentEvents', 'groups', 'totals'] as const;
      const atLimitOne = await service.getModelUsageData({ limit: 1, groupBy: ['channelId'] }, parts);
      const atLimitTwo = await service.getModelUsageData({ limit: 2, groupBy: ['channelId'] }, parts);

      expect(atLimitOne.recentEvents).toHaveLength(1);
      expect(atLimitTwo.recentEvents).toHaveLength(2);
      expect(atLimitOne.groups).toEqual(atLimitTwo.groups);
      expect(atLimitOne.groups).toHaveLength(21);
      expect(atLimitOne.groups.at(-1)).toEqual(expect.objectContaining({
        dimensions: { channelId: 'Other' },
        isOther: true,
        metrics: expect.objectContaining({ calls: 1, totalTokens: 1, totalCostUsd: 0 }),
      }));
      expect(atLimitOne.groups.reduce((sum, group) => sum + group.metrics.calls, 0)).toBe(21);
      expect(atLimitOne.totals.totalCostUsd).toBe(0);
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('persists immutable component economics across restart and rejects conflicting dedupe', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const firstPool = createPostgresPool(databaseUrl, {
      applicationName: 'psfn-model-usage-first',
      allowExitOnIdle: true,
      max: 1,
    });
    const event: ModelUsageEventInput = {
      logicalCallId: 'logical-call-1',
      attempt: 1,
      recordedAtMs: 1_752_400_000_000,
      startedAtMs: 1_752_399_999_900,
      completedAtMs: 1_752_400_000_000,
      status: 'success',
      settlement: 'complete',
      callKind: 'chat',
      attribution: {
        companionId: 'companion-a',
        sessionId: 'session-1',
        channelId: 'channel-1',
        channelType: 'discord',
        callType: 'chat',
        purpose: 'chat',
        originType: 'chat',
        originStage: 'turn',
        service: 'agent',
        process: 'substrate-agent',
        turnId: 'turn-1',
        requestId: 'request-1',
        toolName: 'respond',
        toolCallId: 'tool-call-1',
        chargeLane: 'interactive',
        chargeSurface: 'externalModelConsult',
        chargeRunId: 'run-1',
        chargeRootRunId: 'root-run-1',
        chargeParentRunId: 'parent-run-1',
        conversationId: 'conversation-1',
        rootInitiationId: 'root-initiation-1',
        workloadType: 'conversation',
        workloadId: 'conversation-1',
      },
      provider: 'openrouter',
      model: 'openai/gpt-4.1-mini',
      requestedProvider: 'litellm',
      requestedModel: 'chat-primary',
      inputTokens: 176,
      outputTokens: 2,
      cacheReadTokens: 7,
      cacheWriteTokens: 11,
      totalTokens: 196,
      providerCost: { total: 0.95, currency: 'USD' },
      estimatedCost: {
        input: 0.000352,
        output: 0.000016,
        cacheRead: 0.0000014,
        cacheWrite: 0.0000275,
        total: 0.0003969,
        currency: 'USD',
      },
      effectiveCost: { total: 0.95, currency: 'USD' },
      costSource: 'provider',
      metadata: {
        rawUsage: { prompt_tokens: 194, completion_tokens: 2 },
      },
    };

    try {
      const firstStore = new PostgresModelUsageStore(firstPool, { companionId: 'companion-a' });
      await expect(firstStore.recordUsageEvent({
        ...event,
        logicalCallId: 'invalid-negative-usage',
        inputTokens: -1,
        totalTokens: 19,
      })).rejects.toThrow('inputTokens must be a non-negative integer');
      for (const mismatch of [
        { providerCostUsd: 0.96 },
        { estimatedCostUsd: 0.000397 },
        { effectiveCostUsd: 0.96 },
      ]) {
        await expect(firstStore.recordUsageEvent({
          ...event,
          logicalCallId: `mismatched-${Object.keys(mismatch)[0]}`,
          ...mismatch,
        })).rejects.toThrow('must match the structured total');
      }
      await firstStore.recordUsageEvent(event);
      await firstStore.recordUsageEvent(event);

      await expect(firstStore.recordUsageEvent({
        ...event,
        outputTokens: 3,
        totalTokens: 197,
      })).rejects.toThrow('conflicts with an existing immutable model usage attempt');
    } finally {
      await firstPool.end();
    }

    const secondPool = createPostgresPool(databaseUrl, {
      applicationName: 'psfn-model-usage-second',
      allowExitOnIdle: true,
      max: 1,
    });
    try {
      const restartedStore = new PostgresModelUsageStore(secondPool, { companionId: 'companion-a' });
      const usage = await restartedStore.getUsageData({}, ['totals', 'recentEvents']);
      expect(usage.totals.calls).toBe(1);
      expect(usage.totals.totalTokens).toBe(196);
      expect(usage.totals.totalCostUsd).toBe(0.95);
      expect(usage.recentEvents).toHaveLength(1);
      expect(usage.recentEvents[0]).toMatchObject({
        logicalCallId: 'logical-call-1',
        attempt: 1,
        settlement: 'complete',
        attribution: {
          companionId: 'companion-a',
          sessionId: 'session-1',
          channelId: 'channel-1',
          channelType: 'discord',
          callType: 'chat',
          purpose: 'chat',
          originType: 'chat',
          originStage: 'turn',
          service: 'agent',
          process: 'substrate-agent',
          conversationId: 'conversation-1',
          rootInitiationId: 'root-initiation-1',
          workloadType: 'conversation',
          workloadId: 'conversation-1',
        },
        providerCost: { total: 0.95, currency: 'USD' },
        estimatedCost: {
          input: 0.000352,
          output: 0.000016,
          cacheRead: 0.0000014,
          cacheWrite: 0.0000275,
          total: 0.0003969,
          currency: 'USD',
        },
        effectiveCost: { total: 0.95, currency: 'USD' },
        costSource: 'provider',
      });
      expect(usage.recentEvents[0]?.providerCost.input).toBeUndefined();
    } finally {
      await secondPool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('isolates companion tenants while exposing explicit fleet grouping and attribution coverage', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'psfn-model-usage-attribution',
      allowExitOnIdle: true,
      max: 2,
    });
    for (const invalidScope of [
      undefined,
      null,
      {},
      { fleetAggregation: false },
      { companionId: 'companion-a', fleetAggregation: true },
      { companionId: 'companion-a', unexpected: true },
    ]) {
      expect(() => new PostgresModelUsageStore(pool, invalidScope as never)).toThrow(
        /PostgresModelUsageStore/,
      );
    }
    const companionA = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
    const event = (
      logicalCallId: string,
      companionId: string,
      channelId: string,
    ): ModelUsageEventInput => ({
      logicalCallId,
      recordedAtMs: 1_752_500_000_000,
      startedAtMs: 1_752_499_999_900,
      completedAtMs: 1_752_500_000_000,
      status: 'success',
      settlement: 'complete',
      callKind: 'chat',
      attribution: {
        companionId,
        sessionId: `${companionId}-session`,
        channelId,
        channelType: 'api',
        callType: 'tool',
        purpose: 'research',
        originType: 'chat',
        originStage: 'tool-loop',
        service: 'agent',
        process: 'substrate-agent',
        toolName: 'web_search',
        chargeLane: 'shard',
        chargeSurface: 'shardLaunch',
        conversationId: `${companionId}-conversation`,
        rootInitiationId: `${companionId}-root`,
      },
      provider: 'openrouter',
      model: 'openai/gpt-4.1-mini',
      slotKey: 'tool-primary',
      requestedProvider: 'litellm',
      requestedModel: 'tool-primary',
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: 3,
      cacheWriteTokens: 4,
      totalTokens: 19,
      estimatedCostUsd: 0.01,
      costSource: 'estimate',
      currency: 'USD',
    });

    try {
      await companionA.recordUsageEvent(event('companion-a-call', 'companion-a', 'shard:shard-7'));
      const companionB = new PostgresModelUsageStore(pool, { companionId: 'companion-b' });
      await companionB.recordUsageEvent(event('companion-b-call', 'companion-b', 'channel-b'));
      const fleet = new PostgresModelUsageStore(pool, { fleetAggregation: true });
      await expect(fleet.recordUsageEvent({
        ...event('missing-companion-call', 'companion-a', 'channel-missing'),
        attribution: { callType: 'chat', purpose: 'chat' },
      })).rejects.toThrow('require an explicit companionId');
      await expect(companionA.recordUsageEvent(
        event('cross-tenant-call', 'companion-b', 'channel-cross'),
      )).rejects.toThrow('does not match the store tenant');
      await expect(companionA.getUsageData({ companionId: 'companion-b' }, ['totals']))
        .rejects.toThrow('outside the Garden tenant');
      await expect(companionA.getUsageData({
        groupBy: ['not-a-dimension'] as never,
      }, ['groups'])).rejects.toThrow('unsupported dimension');
      await expect(companionA.getUsageData({
        channelType: 'email' as never,
      }, ['totals'])).rejects.toThrow('unsupported value');
      await expect(companionA.getUsageData({ unexpected: 'value' } as never, ['totals']))
        .rejects.toThrow('unsupported field');

      const usageA = await companionA.getUsageData({
        channelType: 'api',
        shardId: 'shard-7',
        groupBy: ['companionId', 'channelType'],
      }, ['totals', 'groups', 'attributionCoverage', 'recentEvents']);
      expect(usageA.totals).toMatchObject({ calls: 1, totalTokens: 19 });
      expect(usageA.groups).toHaveLength(1);
      expect(usageA.groups[0]).toMatchObject({
        dimensions: { companionId: 'companion-a', channelType: 'api' },
        metrics: { calls: 1, cacheReadTokens: 3, cacheWriteTokens: 4 },
      });
      expect(usageA.attributionCoverage.byDimension.shardId).toEqual({
        knownCalls: 1,
        unknownCalls: 0,
        coveragePercent: 100,
      });
      expect(usageA.attributionCoverage.byDimension.subagentId).toEqual({
        knownCalls: 0,
        unknownCalls: 1,
        coveragePercent: 0,
      });
      expect(usageA.recentEvents[0]?.attribution).toMatchObject({
        companionId: 'companion-a',
        shardId: 'shard-7',
        workloadType: 'shard',
        workloadId: 'shard-7',
      });

      expect((await companionB.getUsageData({}, ['totals'])).totals.calls).toBe(1);
      const fleetUsage = await fleet.getUsageData({ groupBy: ['companionId'] }, ['totals', 'groups']);
      expect(fleetUsage.totals.calls).toBe(2);
      expect(fleetUsage.groups.map(group => [group.dimensions.companionId, group.metrics.calls])).toEqual([
        ['companion-a', 1],
        ['companion-b', 1],
      ]);
      await expect(fleet.getModelBudgetSpend(1_752_500_000_100))
        .rejects.toThrow('require an explicit companionId');
      expect(await fleet.getModelBudgetSpend(
        1_752_500_000_100,
        { companionId: 'companion-a' },
      )).toMatchObject({
        dailyEstimatedCostUsd: 0.01,
        monthlyEstimatedCostUsd: 0.01,
      });
      await expect(companionA.getModelBudgetSpend(
        1_752_500_000_100,
        { companionId: 'companion-b' },
      )).rejects.toThrow('does not match the store tenant');
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('reads and exports historical retired charge surfaces without reopening the writer enum', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'psfn-model-usage-retired-surface-reader',
      allowExitOnIdle: true,
      max: 2,
    });
    const store = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
    const recordedAtMs = Date.now();

    try {
      await expect(store.recordUsageEvent({
        logicalCallId: 'retired-writer-rejection',
        recordedAtMs,
        status: 'success',
        callKind: 'embedding',
        attribution: {
          callType: 'background',
          purpose: 'memory.embedding',
          chargeSurface: 'localEmbedding',
        },
        provider: 'local',
        model: 'embedding-model',
      } as never)).rejects.toThrow('attribution.chargeSurface has unsupported value');

      await store.recordUsageEvent({
        logicalCallId: 'historical-retired-reader',
        recordedAtMs,
        status: 'success',
        callKind: 'embedding',
        attribution: {
          callType: 'background',
          purpose: 'memory.embedding',
        },
        provider: 'local',
        model: 'embedding-model',
        inputTokens: 12,
        totalTokens: 12,
      });
      await pool.query(
        `UPDATE model_usage_events
         SET charge_surface = 'localEmbedding'
         WHERE logical_call_id = 'historical-retired-reader'`,
      );

      const service = new AdminModelUsageDataService(store);
      const usage = await service.getModelUsageData({
        range: 'month',
        groupBy: ['chargeSurface'],
      }, ['totals', 'recentEvents', 'groups']);
      expect(usage.totals.calls).toBe(1);
      expect(usage.recentEvents[0]?.attribution.chargeSurface).toBe('retired');
      expect(usage.groups).toHaveLength(1);
      expect(usage.groups[0]).toMatchObject({
        dimensions: { chargeSurface: 'retired' },
        metrics: { calls: 1 },
      });

      const csv = await service.exportModelUsageData({ range: 'month' }, 'csv');
      expect(csv.rowCount).toBe(1);
      expect(csv.body).toContain('"retired"');
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('keeps the budget gate open after persisting successful cached usage', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-cached-budget-regression',
      allowExitOnIdle: true,
      max: 1,
    });
    const dataDir = mkdtempSync(join(tmpdir(), 'model-usage-cached-budget-'));
    const modelEntry = {
      id: 'background',
      rank: 10,
      identity: {
        provider: 'test-provider',
        model: 'priced-cache-model',
        source: { type: 'configured' },
      },
      purposes: [{ purpose: 'background' as const, primary: true }],
      capabilities: { maxOutputTokens: 1_024, contextWindow: 128_000 },
      tuning: { maxOutputTokens: 1_024 },
      cost: {
        inputPer1MUsd: 3,
        outputPer1MUsd: 15,
        cacheReadPer1MUsd: 3,
        cacheWritePer1MUsd: 3,
        currency: 'USD',
      },
    };
    const config: SubstrateConfig = {
      ...makeSessionConfig(dataDir),
      companionId: 'companion-a',
      modelRoster: {
        background: {
          model: modelEntry.identity.model,
          provider: modelEntry.identity.provider,
          maxTokens: modelEntry.capabilities.maxOutputTokens,
          contextWindow: modelEntry.capabilities.contextWindow,
        },
      },
      modelRegistry: {
        schemaVersion: 1,
        budgetPolicy: {
          enabled: true,
          dailyUsdLimit: 20,
          monthlyUsdLimit: 20,
          currency: 'USD',
        },
        models: [modelEntry],
      },
    };
    const runtime = {
      getProviders: () => ['test-provider'],
      getModels: () => [{
        id: modelEntry.identity.model,
        provider: modelEntry.identity.provider,
        name: modelEntry.identity.model,
        api: 'openai-completions',
        baseUrl: 'https://router.example.test/v1',
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: modelEntry.capabilities.contextWindow,
        maxTokens: modelEntry.capabilities.maxOutputTokens,
      }],
      getModel: () => undefined,
      getAuth: async () => undefined,
      resolveProviderApiKey: () => undefined,
      complete: async () => ({
        content: [{ type: 'text', text: 'cached result' }],
        model: modelEntry.identity.model,
        usage: {
          input: 17_549,
          output: 22,
          cacheRead: 25_472,
          cacheWrite: 0,
          totalTokens: 43_043,
        },
        stopReason: 'stop',
      }),
      stream: async function* () { /* unused */ },
    } as ProviderRuntime;

    try {
      const store = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
      const client = new LLMClient(config, {
        runtime,
        usageRecorder: store,
        usageBudgetQuery: store,
      });
      await client.complete({
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Use the cached prompt.' }],
      }, 'background', { disableRetry: true });

      const nowMs = Date.now();
      expect(await store.getModelBudgetSpend(nowMs)).toMatchObject({
        dailyEstimatedCostUsd: 0.129393,
        monthlyEstimatedCostUsd: 0.129393,
        dailyUnknownCostAttempts: 0,
        monthlyUnknownCostAttempts: 0,
      });
      expect((await store.getUsageData({ limit: 1 }, ['recentEvents'])).recentEvents[0]).toMatchObject({
        status: 'success',
        settlement: 'complete',
        costSource: 'estimate',
        estimatedCostUsd: 0.129393,
      });

      await expect(new ModelBudgetController(config, store).evaluatePreflight({
        candidate: {
          provider: modelEntry.identity.provider,
          model: modelEntry.identity.model,
          maxTokens: modelEntry.capabilities.maxOutputTokens,
          slotKey: modelEntry.id,
        },
        purpose: 'background',
        service: 'background',
        process: 'regression.next-call',
        estimatedInputTokens: () => 1,
        estimatedOutputTokens: 1,
        nowMs,
      })).resolves.toMatchObject({ allowed: true });
    } finally {
      await pool.end();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('projects UTC daily and monthly budgets from canonical chat and completion attempts', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const firstPool = createPostgresPool(databaseUrl, {
      applicationName: 'psfn-model-budget-projection-first',
      allowExitOnIdle: true,
      max: 1,
    });
    const nowMs = Date.parse('2026-03-06T12:00:00.000Z');
    const event = (
      logicalCallId: string,
      recordedAtMs: number,
      callKind: ModelUsageEventInput['callKind'],
      estimatedCostUsd?: number,
    ): ModelUsageEventInput => ({
      logicalCallId,
      attempt: 1,
      recordedAtMs,
      startedAtMs: recordedAtMs - 10,
      completedAtMs: recordedAtMs,
      status: logicalCallId.includes('unknown') ? 'failure' : 'success',
      settlement: estimatedCostUsd === undefined ? 'unknown' : 'complete',
      callKind,
      attribution: {
        callType: callKind === 'chat' ? 'chat' : 'background',
        purpose: callKind,
      },
      provider: 'test-provider',
      model: 'test-model',
      inputTokens: 1,
      totalTokens: 1,
      ...(estimatedCostUsd !== undefined
        ? { estimatedCostUsd, costSource: 'estimate' as const, currency: 'USD' }
        : { costSource: 'none' as const }),
    });

    try {
      const store = new PostgresModelUsageStore(firstPool, { companionId: 'companion-a' });
      await store.recordUsageEvent(event(
        'today-chat', Date.parse('2026-03-06T08:00:00.000Z'), 'chat', 0.1,
      ));
      await store.recordUsageEvent(event(
        'month-completion', Date.parse('2026-03-02T08:00:00.000Z'), 'completion', 0.2,
      ));
      await store.recordUsageEvent(event(
        'previous-month-chat', Date.parse('2026-02-28T23:59:59.000Z'), 'chat', 0.4,
      ));
      await store.recordUsageEvent(event(
        'today-embedding-unknown', Date.parse('2026-03-06T09:00:00.000Z'), 'embedding', undefined,
      ));
      await store.recordUsageEvent(event(
        'today-chat-unknown', Date.parse('2026-03-06T10:00:00.000Z'), 'chat', undefined,
      ));
      await store.recordUsageEvent(event(
        'future-chat', Date.parse('2026-03-06T13:00:00.000Z'), 'chat', 0.9,
      ));
      expect(await store.getModelBudgetSpend(nowMs)).toEqual({
        dayKey: '2026-03-06',
        monthKey: '2026-03',
        dailyEstimatedCostUsd: 0.1,
        monthlyEstimatedCostUsd: 0.3,
        dailyUnknownCostAttempts: 1,
        monthlyUnknownCostAttempts: 1,
      });
    } finally {
      await firstPool.end();
    }

    const restartedPool = createPostgresPool(databaseUrl, {
      applicationName: 'psfn-model-budget-projection-restart',
      allowExitOnIdle: true,
      max: 1,
    });
    try {
      const restartedStore = new PostgresModelUsageStore(restartedPool, { companionId: 'companion-a' });
      expect(await restartedStore.getModelBudgetSpend(nowMs)).toEqual({
        dayKey: '2026-03-06',
        monthKey: '2026-03',
        dailyEstimatedCostUsd: 0.1,
        monthlyEstimatedCostUsd: 0.3,
        dailyUnknownCostAttempts: 1,
        monthlyUnknownCostAttempts: 1,
      });
    } finally {
      await restartedPool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('preserves valid partial and unknown economics exactly across store restart', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const firstPool = createPostgresPool(databaseUrl, {
      applicationName: 'psfn-model-usage-partial-first',
      allowExitOnIdle: true,
      max: 1,
    });
    try {
      const firstStore = new PostgresModelUsageStore(firstPool, { companionId: 'companion-a' });
      await firstStore.recordUsageEvent({
        logicalCallId: 'valid-partial-call',
        attempt: 1,
        recordedAtMs: 1_752_400_100_000,
        startedAtMs: 1_752_400_099_900,
        completedAtMs: 1_752_400_100_000,
        status: 'success',
        settlement: 'partial',
        callKind: 'chat',
        attribution: { callType: 'chat', purpose: 'chat' },
        provider: 'openrouter',
        model: 'unknown-price-model',
        inputTokens: 10,
        outputTokens: 2,
        totalTokens: 12,
        costSource: 'none',
        metadata: {
          providerCostEvidenceConflict: { fields: ['responseUsage.cost.total'] },
        },
      });
      await firstStore.recordUsageEvent({
        logicalCallId: 'valid-unknown-call',
        attempt: 1,
        recordedAtMs: 1_752_400_200_000,
        startedAtMs: 1_752_400_199_900,
        completedAtMs: 1_752_400_200_000,
        status: 'failure',
        settlement: 'unknown',
        callKind: 'embedding',
        attribution: { callType: 'background', purpose: 'memory' },
        provider: 'api',
        model: 'unknown-price-embedding',
        inputTokens: 3,
        totalTokens: 3,
        costSource: 'none',
      });
      await firstStore.getUsageData({}, ['totals']);
    } finally {
      await firstPool.end();
    }

    const restartedPool = createPostgresPool(databaseUrl, {
      applicationName: 'psfn-model-usage-partial-restart',
      allowExitOnIdle: true,
      max: 1,
    });
    try {
      const restartedStore = new PostgresModelUsageStore(restartedPool, { companionId: 'companion-a' });
      const usage = await restartedStore.getUsageData({}, ['recentEvents']);
      const partial = usage.recentEvents.find(event => event.logicalCallId === 'valid-partial-call');
      const unknown = usage.recentEvents.find(event => event.logicalCallId === 'valid-unknown-call');

      expect(partial).toMatchObject({
        settlement: 'partial',
        providerCost: {},
        estimatedCost: {},
        effectiveCost: {},
        costSource: 'none',
        metadata: {
          providerCostEvidenceConflict: { fields: ['responseUsage.cost.total'] },
        },
      });
      expect(partial?.estimatedCostUsd).toBeUndefined();
      expect(partial?.effectiveCostUsd).toBeUndefined();
      expect(unknown).toMatchObject({
        settlement: 'unknown',
        providerCost: {},
        estimatedCost: {},
        effectiveCost: {},
        costSource: 'none',
      });
      expect(unknown?.estimatedCostUsd).toBeUndefined();
      expect(unknown?.effectiveCostUsd).toBeUndefined();

      const rows = await restartedPool.query<{
        logical_call_id: string;
        settlement: string;
        estimated_cost_usd: number | null;
        effective_cost_usd: number | null;
        accounting_schema_version: number;
      }>(`
        SELECT logical_call_id, settlement, estimated_cost_usd, effective_cost_usd,
               accounting_schema_version
        FROM model_usage_events
        ORDER BY logical_call_id
      `);
      expect(rows.rows).toEqual([
        {
          logical_call_id: 'valid-partial-call',
          settlement: 'partial',
          estimated_cost_usd: null,
          effective_cost_usd: null,
          accounting_schema_version: 2,
        },
        {
          logical_call_id: 'valid-unknown-call',
          settlement: 'unknown',
          estimated_cost_usd: null,
          effective_cost_usd: null,
          accounting_schema_version: 2,
        },
      ]);
    } finally {
      await restartedPool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('repairs legacy token totals and quarantines non-USD costs before validating constraints', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const legacyPool = createPostgresPool(databaseUrl, {
      applicationName: 'psfn-model-usage-legacy-setup',
      allowExitOnIdle: true,
      max: 1,
    });
    try {
      await legacyPool.query(`
        CREATE TABLE model_usage_events (
          id TEXT PRIMARY KEY,
          logical_call_id TEXT NOT NULL,
          attempt INTEGER NOT NULL DEFAULT 0,
          recorded_at_ms BIGINT NOT NULL,
          started_at_ms BIGINT NOT NULL,
          completed_at_ms BIGINT,
          duration_ms BIGINT,
          ttft_ms BIGINT,
          day_key TEXT NOT NULL,
          month_key TEXT NOT NULL,
          status TEXT NOT NULL,
          call_kind TEXT NOT NULL,
          call_type TEXT NOT NULL,
          purpose TEXT NOT NULL,
          origin_type TEXT,
          origin_stage TEXT,
          service TEXT,
          process TEXT,
          turn_id TEXT,
          request_id TEXT,
          channel_id TEXT,
          tool_name TEXT,
          tool_call_id TEXT,
          charge_lane TEXT,
          charge_surface TEXT,
          charge_run_id TEXT,
          charge_root_run_id TEXT,
          charge_parent_run_id TEXT,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          slot_key TEXT,
          requested_provider TEXT,
          requested_model TEXT,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens INTEGER NOT NULL DEFAULT 0,
          total_tokens INTEGER NOT NULL DEFAULT 0,
          provider_cost_usd DOUBLE PRECISION,
          estimated_cost_usd DOUBLE PRECISION NOT NULL DEFAULT 0,
          cost_source TEXT NOT NULL DEFAULT 'none',
          currency TEXT,
          stop_reason TEXT,
          error_code TEXT,
          error_message TEXT,
          metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
          event_fingerprint TEXT NOT NULL,
          UNIQUE (logical_call_id, attempt)
        )
      `);
      await legacyPool.query(`
        INSERT INTO model_usage_events (
          id, logical_call_id, attempt, recorded_at_ms, started_at_ms,
          completed_at_ms, day_key, month_key, status, call_kind, call_type,
          purpose, provider, model, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, total_tokens,
          provider_cost_usd, estimated_cost_usd, cost_source, currency,
          metadata_json, event_fingerprint
        ) VALUES (
          'legacy-unknown-event', 'legacy-unknown-call', 0,
          1752300000000, 1752299999900, 1752300000000,
          '2025-07-12', '2025-07', 'failure', 'completion', 'background',
          'background', 'legacy-provider', 'legacy-unknown-model', 3, 0, 0, 0, 3,
          NULL, 0, 'none', 'USD', '{"legacyUnknown":true}'::jsonb,
          'legacy:legacy-unknown-event'
        )
      `);
      await legacyPool.query(`
        INSERT INTO model_usage_events (
          id, logical_call_id, attempt, recorded_at_ms, started_at_ms,
          completed_at_ms, day_key, month_key, status, call_kind, call_type,
          purpose, provider, model, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, total_tokens,
          provider_cost_usd, estimated_cost_usd, cost_source, currency,
          metadata_json, event_fingerprint
        ) VALUES (
          'legacy-accounting-event', 'legacy-accounting-call', 0,
          1752400000000, 1752399999900, 1752400000000,
          '2025-07-13', '2025-07', 'success', 'chat', 'chat',
          'chat', 'legacy-provider', 'legacy-model', 10, 5, 3, 2, 25,
          1.25, 0.5, 'provider', 'EUR', '{"legacyMarker":true}'::jsonb,
          'legacy:legacy-accounting-event'
        )
      `);
      await legacyPool.query(`
        INSERT INTO model_usage_events (
          id, logical_call_id, attempt, recorded_at_ms, started_at_ms,
          completed_at_ms, day_key, month_key, status, call_kind, call_type,
          purpose, provider, model, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, total_tokens,
          provider_cost_usd, estimated_cost_usd, cost_source, currency,
          metadata_json, event_fingerprint
        ) VALUES (
          'current-unknown-event', 'current-unknown-call', 0,
          1752500000000, 1752499999900, 1752500000000,
          '2025-07-14', '2025-07', 'success', 'chat', 'chat',
          'chat', 'current-provider', 'current-unknown-model', 0, 0, 0, 0, 0,
          NULL, 0, 'none', 'USD', '{"currentUnknown":true}'::jsonb,
          repeat('a', 64)
        )
      `);
    } finally {
      await legacyPool.end();
    }

    const migratedPool = createPostgresPool(databaseUrl, {
      applicationName: 'psfn-model-usage-legacy-migration',
      allowExitOnIdle: true,
      max: 1,
    });
    try {
      const migratedStore = new PostgresModelUsageStore(migratedPool, { fleetAggregation: true });
      const usage = await migratedStore.getUsageData({}, ['totals', 'recentEvents']);
      expect(usage.totals).toMatchObject({
        calls: 3,
        totalTokens: 23,
        providerCostUsd: 0,
        estimatedCostUsd: 0,
        totalCostUsd: 0,
      });
      expect(usage.recentEvents).toHaveLength(3);
      const migratedLegacy = usage.recentEvents.find(
        event => event.logicalCallId === 'legacy-accounting-call',
      );
      const migratedUnknown = usage.recentEvents.find(
        event => event.logicalCallId === 'legacy-unknown-call',
      );
      const currentUnknown = usage.recentEvents.find(
        event => event.logicalCallId === 'current-unknown-call',
      );
      expect(migratedLegacy).toMatchObject({
        logicalCallId: 'legacy-accounting-call',
        totalTokens: 20,
        providerCost: {},
        estimatedCost: {},
        effectiveCost: {},
        costSource: 'none',
        metadata: {
          legacyMarker: true,
          _accountingMigration: {
            nonUsdCostQuarantined: true,
            currency: 'EUR',
            providerCost: { total: 1.25 },
            estimatedCost: { total: 0.5 },
            effectiveCost: { total: 1.25 },
            legacyTotalTokens: 25,
            canonicalTotalTokens: 20,
          },
        },
      });
      expect(migratedLegacy?.currency).toBeUndefined();
      expect(migratedLegacy?.providerCostUsd).toBeUndefined();
      expect(migratedLegacy?.estimatedCostUsd).toBeUndefined();
      expect(migratedLegacy?.effectiveCostUsd).toBeUndefined();
      expect(migratedUnknown).toMatchObject({
        settlement: 'unknown',
        providerCost: {},
        estimatedCost: {},
        effectiveCost: {},
        costSource: 'none',
        metadata: { legacyUnknown: true },
      });
      expect(migratedUnknown?.estimatedCostUsd).toBeUndefined();
      expect(migratedUnknown?.effectiveCostUsd).toBeUndefined();
      expect(currentUnknown).toMatchObject({
        settlement: 'unknown',
        providerCost: {},
        estimatedCost: {},
        effectiveCost: {},
        costSource: 'none',
        metadata: { currentUnknown: true },
      });
      expect(currentUnknown?.estimatedCostUsd).toBeUndefined();
      expect(currentUnknown?.effectiveCostUsd).toBeUndefined();

      const version = await migratedPool.query<{
        accounting_schema_version: number;
        attribution_schema_version: number;
        companion_id: string;
        channel_type: string;
        conversation_id: string;
      }>(`
        SELECT accounting_schema_version, attribution_schema_version,
               companion_id, channel_type, conversation_id
        FROM model_usage_events
        WHERE id = 'legacy-accounting-event'
      `);
      expect(version.rows).toEqual([{
        accounting_schema_version: 2,
        attribution_schema_version: 1,
        companion_id: 'unknown',
        channel_type: 'unknown',
        conversation_id: 'unknown',
      }]);

      const constraints = await migratedPool.query<{
        conname: string;
        convalidated: boolean;
      }>(`
        SELECT conname, convalidated
        FROM pg_constraint
        WHERE conrelid = 'model_usage_events'::regclass
          AND conname IN (
            'model_usage_events_accounting_schema_version_check',
            'model_usage_events_attribution_schema_version_check',
            'model_usage_events_token_accounting_check',
            'model_usage_events_usd_currency_check'
          )
        ORDER BY conname
      `);
      expect(constraints.rows).toEqual([
        { conname: 'model_usage_events_accounting_schema_version_check', convalidated: true },
        { conname: 'model_usage_events_attribution_schema_version_check', convalidated: true },
        { conname: 'model_usage_events_token_accounting_check', convalidated: true },
        { conname: 'model_usage_events_usd_currency_check', convalidated: true },
      ]);

      const indexes = await migratedPool.query<{ indexname: string }>(`
        SELECT indexname
        FROM pg_indexes
        WHERE schemaname = current_schema()
          AND tablename = 'model_usage_events'
          AND indexname IN (
            'idx_model_usage_events_budget_spend',
            'idx_model_usage_events_companion_time',
            'idx_model_usage_events_session_time',
            'idx_model_usage_events_channel_time',
            'idx_model_usage_events_charge_attribution_time',
            'idx_model_usage_events_charge_event',
            'idx_model_usage_events_shard_time',
            'idx_model_usage_events_subagent_time',
            'idx_model_usage_events_conversation_time',
            'idx_model_usage_events_root_initiation_time',
            'idx_model_usage_events_workload_time',
            'idx_model_usage_events_status_cost_time'
          )
        ORDER BY indexname
      `);
      expect(indexes.rows.map(row => row.indexname)).toEqual([
        'idx_model_usage_events_budget_spend',
        'idx_model_usage_events_channel_time',
        'idx_model_usage_events_charge_attribution_time',
        'idx_model_usage_events_charge_event',
        'idx_model_usage_events_companion_time',
        'idx_model_usage_events_conversation_time',
        'idx_model_usage_events_root_initiation_time',
        'idx_model_usage_events_session_time',
        'idx_model_usage_events_shard_time',
        'idx_model_usage_events_status_cost_time',
        'idx_model_usage_events_subagent_time',
        'idx_model_usage_events_workload_time',
      ]);

      await expect(migratedPool.query(`
        UPDATE model_usage_events
        SET total_tokens = total_tokens + 1
        WHERE id = 'legacy-accounting-event'
      `)).rejects.toMatchObject({
        constraint: 'model_usage_events_token_accounting_check',
      });
      await expect(migratedPool.query(`
        UPDATE model_usage_events
        SET currency = 'EUR'
        WHERE id = 'legacy-accounting-event'
      `)).rejects.toMatchObject({
        constraint: 'model_usage_events_usd_currency_check',
      });
    } finally {
      await migratedPool.end();
    }

    const restartedPool = createPostgresPool(databaseUrl, {
      applicationName: 'psfn-model-usage-legacy-restart',
      allowExitOnIdle: true,
      max: 1,
    });
    try {
      const restartedStore = new PostgresModelUsageStore(restartedPool, { fleetAggregation: true });
      const usage = await restartedStore.getUsageData({}, ['totals', 'recentEvents']);
      expect(usage.totals.totalTokens).toBe(23);
      expect(usage.totals.totalCostUsd).toBe(0);
      const migratedLegacy = usage.recentEvents.find(
        event => event.logicalCallId === 'legacy-accounting-call',
      );
      expect(migratedLegacy?.metadata).toMatchObject({
        _accountingMigration: {
          nonUsdCostQuarantined: true,
          legacyTotalTokens: 25,
          canonicalTotalTokens: 20,
        },
      });
    } finally {
      await restartedPool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);
});
