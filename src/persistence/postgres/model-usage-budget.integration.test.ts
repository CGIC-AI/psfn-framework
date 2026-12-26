import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LLMContext } from '../../shared/contracts/runtime.js';
import type { ModelUsageBudgetQueryPort, ModelUsageEventInput } from '../../shared/telemetry/model-usage.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import {
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { ModelBudgetController, ModelBudgetExceededError } from '../../primitives/llm/model-budget.js';
import { LLMClient } from '../../primitives/llm/client.js';
import { PiProviderRuntime } from '../../primitives/llm/provider-runtime.js';
import { createPostgresPool } from '../postgres.js';
import { PostgresModelUsageStore } from './model-usage-store.js';
import {
  createGatewayJevDecisionService,
  type GatewayJevDecisionService,
} from '../../boundary/gateway/jev-decision-service.js';
import { jevRequestCostBoundsUsd } from '../../boundary/decisions/jev-decision-pricing.js';
import { buildAgentDecisionRuntime } from '../../app/agent/decision/decision-runtime.js';
import { buildJevDecisionsRequestBody, type DecisionsFetch } from '../../primitives/llm/decision/jev-transport.js';
import {
  TUTORIAL_REQUEST_BODY,
  TUTORIAL_RESPONSE_BODY,
} from '../../primitives/llm/decision/jev-transport.test-fixtures.js';
import type { DecisionQuestionSet } from '../../primitives/llm/decision/types.js';
import { buildLLMWorkSpec } from '../../primitives/llm/work-spec.js';
import type { HealthEvent } from '../../shared/contracts/health-event.js';
import { EventBus } from '../../shared/event-bus.js';
import { createDefaultDecisionBackendSettings } from '../../system/config/decision-backend-config.js';

const TEST_IMAGE = 'postgres:16.8-alpine';
const INTEGRATION_TIMEOUT_MS = 120_000;
const SEQUENCING_TIMEOUT_MS = 10_000;

let harness: PostgresTestHarness | null = null;

const MODEL_ENTRY = {
  id: 'background',
  rank: 10,
  identity: {
    provider: 'test-provider',
    model: 'priced-historical-model',
    source: { type: 'configured' as const },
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

beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: TEST_IMAGE });
}, INTEGRATION_TIMEOUT_MS);

afterAll(async () => {
  if (harness) await harness.stop();
}, INTEGRATION_TIMEOUT_MS);

function makeBudgetConfig(dataDir: string): SubstrateConfig {
  return {
    primaryModel: 'priced-historical-model',
    primaryProvider: 'test-provider',
    extractionModel: 'priced-historical-model',
    extractionProvider: 'test-provider',
    discordToken: '',
    discordBotId: '',
    characterCardPath: '',
    dataDir,
    databasePath: '',
    extractionInterval: 5,
    primaryMaxTokens: 1_024,
    extractionMaxTokens: 1_024,
    maintenanceIntervalMs: 300_000,
    defaultContextWindow: 128_000,
    extractionThresholdPct: 30,
    compactionThresholdPct: 70,
    companionId: 'companion-a',
    modelRoster: {
      background: {
        model: 'priced-historical-model',
        provider: 'test-provider',
        maxTokens: 1_024,
        contextWindow: 128_000,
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
      models: [MODEL_ENTRY],
    },
  };
}

const JEV_CEILING_PRICING = { inputPer1MUsd: 0.5, outputPer1MUsd: 2, maxOutputTokens: 400 };
const CEILING_QUESTIONS = TUTORIAL_REQUEST_BODY.questions as unknown as DecisionQuestionSet;
const CEILING_REQUEST = {
  siteId: 'memory.rerank' as const,
  state: TUTORIAL_REQUEST_BODY.state,
  questions: CEILING_QUESTIONS,
  workSpec: buildLLMWorkSpec({ purpose: 'decision', durable: false }),
};

function jevCeilingWorstCaseUsd(): number {
  const { model } = createDefaultDecisionBackendSettings().jev;
  return jevRequestCostBoundsUsd(
    JEV_CEILING_PRICING,
    buildJevDecisionsRequestBody(model, CEILING_REQUEST.state, CEILING_QUESTIONS),
  ).worstCaseUsd;
}

/**
 * What one answered tutorial call books against the ceiling: OpenRouter's
 * billed cost wins over the local estimate (lomm1), so the fixture reply's
 * `usage.cost` is the spend the next admission reads.
 */
const JEV_TUTORIAL_BILLED_USD = (TUTORIAL_RESPONSE_BODY as { usage: { cost: number } }).usage.cost;

/**
 * A daily ceiling that admits exactly one answered call: one worst case fits,
 * one billed answer plus the next worst case does not.
 */
const ONE_ANSWER_CEILING = (): number => jevCeilingWorstCaseUsd() + JEV_TUTORIAL_BILLED_USD / 2;

/** A Jev-enabled config whose daily ceiling is `ceiling` USD, or `ceiling` call worst cases when a multiple. */
function makeJevCeilingConfig(dataDir: string, ceiling: number | (() => number)): SubstrateConfig {
  const config = makeBudgetConfig(dataDir);
  const defaults = createDefaultDecisionBackendSettings();
  config.decisionBackend = {
    ...defaults,
    mode: 'jev',
    jev: {
      ...defaults.jev,
      pricing: JEV_CEILING_PRICING,
      dailyBudgetUsd: typeof ceiling === 'function' ? ceiling() : jevCeilingWorstCaseUsd() * ceiling,
    },
  };
  config.openRouterApiBaseUrl = 'https://openrouter.test/api/v1';
  config.credentialVault = { resolveOptional: () => 'sk-or-test-key' } as unknown as SubstrateConfig['credentialVault'];
  config.openRouterApiKeyRef = { source: 'env', envName: 'OPENROUTER_API_KEY' } as SubstrateConfig['openRouterApiKeyRef'];
  return config;
}

/** The agent's decision runtime, reaching the gateway service as llm.decide does. */
function buildJevCeilingDecisionRuntime(config: SubstrateConfig, jev: GatewayJevDecisionService, dataDir: string) {
  return buildAgentDecisionRuntime({
    config,
    llmProvider: {
      complete: async () => ({
        content: JSON.stringify({
          answers: {
            is_bug: { type: 'noul', noul: 0.5 },
            team: {
              type: 'choice',
              choice: 'frontend',
              probabilities: { payments: 0.2, frontend: 0.7, account: 0.1 },
              confidence: 0.6,
            },
            urgency: { type: 'score', score: 1, probabilities: { 0: 0.2, 1: 0.6, 2: 0.2 }, confidence: 0.5 },
          },
        }),
        toolCalls: [],
        model: 'local-test-model',
        inputTokens: 0,
        outputTokens: 0,
        stopReason: 'stop',
      }),
    } as never,
    gateway: { decide: async (params) => await jev.decide({ ...params, companionId: 'companion-a' }) },
    companionDataDir: dataDir,
  });
}

describe('Postgres model-usage budget projection', () => {
  it('counts provider-priced decision rows as known spend and unpriced rows as unknown (21c4v)', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-provider-priced-budget',
      allowExitOnIdle: true,
      max: 1,
    });
    const dataDir = mkdtempSync(join(tmpdir(), 'model-usage-provider-priced-budget-'));
    const config = makeBudgetConfig(dataDir);
    try {
      const store = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
      const nowMs = Date.now();
      const decisionRow = {
        attempt: 1,
        recordedAtMs: nowMs - 1_000,
        startedAtMs: nowMs - 1_010,
        completedAtMs: nowMs - 1_000,
        callKind: 'completion' as const,
        attribution: { callType: 'background' as const, purpose: 'decision', originStage: 'decision:memory.rerank' },
        provider: 'openrouter',
        model: 'decision-vendor/decision-model',
      };
      await store.recordUsageEvent({
        ...decisionRow,
        logicalCallId: 'decision-provider-priced',
        status: 'success',
        inputTokens: 400,
        outputTokens: 60,
        providerCostUsd: 0.000025,
        costSource: 'provider',
      });
      await store.recordUsageEvent({
        ...decisionRow,
        logicalCallId: 'decision-http-refusal',
        status: 'failure',
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostUsd: 0,
        costSource: 'none',
        errorCode: 'http_502',
      });
      const spend = await store.getModelBudgetSpend(nowMs, undefined, []);
      expect(spend.dailyUnknownCostAttempts).toBe(0);
      expect(spend.dailyEstimatedCostUsd).toBeCloseTo(0.000025, 9);

      const preflight = await new ModelBudgetController(config, store).evaluatePreflight({
        candidate: {
          provider: MODEL_ENTRY.identity.provider,
          model: MODEL_ENTRY.identity.model,
          maxTokens: MODEL_ENTRY.capabilities.maxOutputTokens,
          slotKey: MODEL_ENTRY.id,
        },
        purpose: 'background',
        service: 'background',
        process: 'regression.after-decision',
        estimatedInputTokens: () => 1,
        estimatedOutputTokens: 1,
        nowMs,
      });
      expect(preflight.allowed).toBe(true);

      await store.recordUsageEvent({
        ...decisionRow,
        logicalCallId: 'decision-aborted-unpriced',
        status: 'failure',
        inputTokens: 0,
        outputTokens: 0,
        costSource: 'none',
        errorCode: 'aborted',
      });
      expect((await store.getModelBudgetSpend(nowMs, undefined, [])).dailyUnknownCostAttempts).toBe(1);
    } finally {
      await pool.end();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('answers from one index, also for calls no vacuum has seen yet', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-budget-index',
      allowExitOnIdle: true,
      max: 1,
    });
    try {
      const store = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
      const monthStartMs = Date.UTC(2031, 5, 1);
      await store.recordUsageEvent({
        logicalCallId: 'call-0',
        recordedAtMs: monthStartMs,
        status: 'success',
        callKind: 'chat',
        attribution: { callType: 'chat', purpose: 'chat' },
        provider: 'provider-a',
        model: 'model-a',
        inputTokens: 10,
        outputTokens: 5,
        providerCost: { total: 0.25 },
      });
      // One call every ten minutes, counted from the start of the month.
      const addCalls = async (first: number, last: number): Promise<void> => {
        await pool.query(`
          INSERT INTO model_usage_events
          SELECT copy.*
          FROM model_usage_events AS call,
            generate_series($1::integer, $2::integer) AS n,
            jsonb_populate_record(call, jsonb_build_object(
              'id', 'call-' || n || ':0', 'logical_call_id', 'call-' || n,
              'recorded_at_ms', call.recorded_at_ms + n * 600000::bigint
            )) AS copy
          WHERE call.logical_call_id = 'call-0'
        `, [first, last]);
      };
      const calls = { perDay: 144, now: 19.5 * 144 };
      await addCalls(-3_000, -1);
      await addCalls(1, calls.now - 200);
      // The harness commits asynchronously, and a vacuum passes over rows whose commit is not on disk yet.
      await pool.query('CHECKPOINT');
      await pool.query('VACUUM (ANALYZE) model_usage_events');
      await addCalls(calls.now - 199, calls.now);

      const query = vi.spyOn(pool, 'query');
      const spend = await store.getModelBudgetSpend(monthStartMs + calls.now * 600_000);
      const [sql, values] = query.mock.calls.at(-1) as unknown as [string, unknown[]];
      query.mockRestore();
      const plan = JSON.stringify((await pool.query(`EXPLAIN (FORMAT JSON) ${sql}`, values)).rows);
      const { rows: [table] } = await pool.query<{ reloptions: string[] }>(
        "SELECT reloptions FROM pg_class WHERE oid = 'model_usage_events'::regclass",
      );

      expect(spend).toMatchObject({
        dailyEstimatedCostUsd: (calls.perDay / 2 + 1) * 0.25,
        monthlyEstimatedCostUsd: (calls.now + 1) * 0.25,
        dailyUnknownCostAttempts: 0,
      });
      expect(plan).toContain('"Node Type":"Index Only Scan"');
      expect(plan).toContain('"Index Name":"idx_model_usage_events_budget_spend"');
      // An append-only table is vacuumed by its inserts alone; the defaults wait for a fifth of it.
      expect(table?.reloptions).toEqual([
        'autovacuum_vacuum_insert_scale_factor=0',
        'autovacuum_vacuum_insert_threshold=1000',
      ]);
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('charges an aborted Jev decision the request it sent and keeps later chat admitted', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-jev-worst-case-budget',
      allowExitOnIdle: true,
      max: 1,
    });
    const dataDir = mkdtempSync(join(tmpdir(), 'model-usage-jev-worst-case-budget-'));
    const config = makeBudgetConfig(dataDir);
    config.decisionBackend = {
      ...createDefaultDecisionBackendSettings(),
      mode: 'jev',
      jev: {
        ...createDefaultDecisionBackendSettings().jev,
        timeoutMs: 50,
        pricing: { inputPer1MUsd: 0.5, outputPer1MUsd: 2, maxOutputTokens: 400 },
      },
    };
    config.openRouterApiBaseUrl = 'https://openrouter.test/api/v1';
    config.credentialVault = { resolveOptional: () => 'sk-or-test-key' } as unknown as SubstrateConfig['credentialVault'];
    config.openRouterApiKeyRef = { source: 'env', envName: 'OPENROUTER_API_KEY' } as SubstrateConfig['openRouterApiKeyRef'];
    try {
      const store = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
      const jev = createGatewayJevDecisionService({
        config,
        requireCompanionAttribution: false,
        usageRecorder: store,
        fetch: (_url, init) => new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
      });
      await expect(jev.decide({
        siteId: 'memory.rerank',
        state: { query: 'what did we plan for the weekend?', candidates: ['a hike', 'a movie'] },
        questions: { relevant: { type: 'noul', instructions: 'Is a candidate relevant to the query?' } },
        companionId: 'companion-a',
      })).resolves.toMatchObject({ ok: false, reason: 'aborted' });

      const nowMs = Date.now();
      const spend = await store.getModelBudgetSpend(nowMs, undefined, []);
      expect(spend.dailyUnknownCostAttempts).toBe(0);
      // Known cost: the request bytes at $0.5/M, never the 400-token output
      // bound ($0.0008 at $2/M) for a reply that was never received (lomm1).
      expect(spend.dailyEstimatedCostUsd).toBeGreaterThan(0);
      expect(spend.dailyEstimatedCostUsd).toBeLessThan((400 / 1_000_000) * 2);

      const preflight = await new ModelBudgetController(config, store).evaluatePreflight({
        candidate: {
          provider: MODEL_ENTRY.identity.provider,
          model: MODEL_ENTRY.identity.model,
          maxTokens: MODEL_ENTRY.capabilities.maxOutputTokens,
          slotKey: MODEL_ENTRY.id,
        },
        purpose: 'background',
        service: 'chat',
        process: 'regression.after-aborted-decision',
        estimatedInputTokens: () => 1,
        estimatedOutputTokens: 1,
        nowMs,
      });
      expect(preflight.allowed).toBe(true);
    } finally {
      await pool.end();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('refuses Jev at its daily ceiling, answers locally, and reports it once (na1r9)', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-jev-daily-ceiling',
      allowExitOnIdle: true,
      max: 2,
    });
    const dataDir = mkdtempSync(join(tmpdir(), 'model-usage-jev-daily-ceiling-'));
    const config = makeJevCeilingConfig(dataDir, ONE_ANSWER_CEILING);
    try {
      const store = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
      // Chat spend far above the Jev ceiling: the ceiling counts only Jev rows.
      await store.recordUsageEvent({
        logicalCallId: 'chat-before-ceiling',
        attempt: 1,
        startedAtMs: Date.now() - 2_000,
        completedAtMs: Date.now() - 1_000,
        status: 'success',
        callKind: 'chat',
        attribution: { callType: 'chat', purpose: 'chat', service: 'chat', process: 'agent' },
        provider: MODEL_ENTRY.identity.provider,
        model: MODEL_ENTRY.identity.model,
        inputTokens: 1_000,
        outputTokens: 100,
        estimatedCostUsd: 5,
        costSource: 'estimate',
      });
      const healthEvents: HealthEvent[] = [];
      const eventBus = new EventBus();
      eventBus.on('runtime.health.event', ({ event }) => { healthEvents.push(event); });
      const fetch = vi.fn<DecisionsFetch>(async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(TUTORIAL_RESPONSE_BODY),
      }));
      const jev = createGatewayJevDecisionService({
        config,
        requireCompanionAttribution: false,
        usageRecorder: store,
        budgetQuery: store,
        healthEvents: eventBus,
        fetch,
      });
      const decisions = buildJevCeilingDecisionRuntime(config, jev, dataDir);

      await expect(decisions.decide(CEILING_REQUEST)).resolves.toMatchObject({ ok: true, backend: 'jev' });
      const jevScope = { companionId: 'companion-a', attribution: { service: 'decision', process: 'jev' } };
      const jevSpentUsd = (await store.getModelBudgetSpend(Date.now(), jevScope)).dailyEstimatedCostUsd;
      // Fixture arithmetic: one ledgered answer plus the next worst case crosses the ceiling.
      const ceilingUsd = config.decisionBackend!.jev.dailyBudgetUsd!;
      expect(jevSpentUsd).toBeGreaterThan(0);
      expect(jevSpentUsd + jevCeilingWorstCaseUsd()).toBeGreaterThan(ceilingUsd);

      await expect(decisions.decide(CEILING_REQUEST))
        .resolves.toMatchObject({ ok: true, backend: 'local-fallback' });
      await expect(jev.decide({ ...CEILING_REQUEST, companionId: 'companion-a' }))
        .rejects.toMatchObject({ reasonCode: 'jev_daily_budget_exceeded' });
      expect(fetch).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(healthEvents).toHaveLength(1));
      expect(healthEvents[0]).toMatchObject({
        code: 'decision_budget_exceeded',
        severity: 'degraded',
        provenance: { process: 'gateway', component: 'decision' },
        evidence: { spentUsd: jevSpentUsd, limitUsd: ceilingUsd },
      });
      // Refusals are not ledgered, and the companion's chat budget is untouched.
      expect((await store.getModelBudgetSpend(Date.now(), jevScope)).dailyEstimatedCostUsd).toBe(jevSpentUsd);
      expect((await store.getModelBudgetSpend(Date.now())).dailyEstimatedCostUsd).toBeCloseTo(5 + jevSpentUsd, 9);
    } finally {
      await pool.end();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('reserves an in-flight Jev call so concurrent calls cannot share one spend read (na1r9)', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-jev-ceiling-concurrency',
      allowExitOnIdle: true,
      max: 2,
    });
    const dataDir = mkdtempSync(join(tmpdir(), 'model-usage-jev-ceiling-concurrency-'));
    const config = makeJevCeilingConfig(dataDir, 1.5);
    try {
      const store = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
      const fetch = vi.fn<DecisionsFetch>(async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(TUTORIAL_RESPONSE_BODY),
      }));
      const healthEvents: HealthEvent[] = [];
      const eventBus = new EventBus();
      eventBus.on('runtime.health.event', ({ event }) => { healthEvents.push(event); });
      const jev = createGatewayJevDecisionService({
        config,
        requireCompanionAttribution: false,
        usageRecorder: store,
        budgetQuery: store,
        healthEvents: eventBus,
        fetch,
      });
      const input = { ...CEILING_REQUEST, companionId: 'companion-a' };
      const settled = await Promise.allSettled([jev.decide(input), jev.decide(input)]);
      expect(settled.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(fetch).toHaveBeenCalledTimes(1);
      // Refused only by the concurrent reservation, not by ledgered spend:
      // transient, so the day's one report is not spent on it.
      expect(healthEvents).toEqual([]);
    } finally {
      await pool.end();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('keeps each companion on its own Jev ceiling in a fleet ledger (na1r9)', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-jev-ceiling-fleet',
      allowExitOnIdle: true,
      max: 2,
    });
    const dataDir = mkdtempSync(join(tmpdir(), 'model-usage-jev-ceiling-fleet-'));
    const config = makeJevCeilingConfig(dataDir, ONE_ANSWER_CEILING);
    const companionA = '11111111-1111-4111-8111-111111111111';
    const companionB = '22222222-2222-4222-8222-222222222222';
    try {
      // The fleet gateway's store: no tenant, every row carries its companion.
      const store = new PostgresModelUsageStore(pool, { fleetAggregation: true });
      const fetch = vi.fn<DecisionsFetch>(async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(TUTORIAL_RESPONSE_BODY),
      }));
      const jev = createGatewayJevDecisionService({
        config,
        requireCompanionAttribution: true,
        usageRecorder: store,
        budgetQuery: store,
        fetch,
      });
      await expect(jev.decide({ ...CEILING_REQUEST, companionId: companionA })).resolves.toMatchObject({ ok: true });
      await expect(jev.decide({ ...CEILING_REQUEST, companionId: companionA }))
        .rejects.toMatchObject({ reasonCode: 'jev_daily_budget_exceeded' });
      await expect(jev.decide({ ...CEILING_REQUEST, companionId: companionB })).resolves.toMatchObject({ ok: true });
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      await pool.end();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('counts a row alike while it is being written, once the ledger has it, and after it was given up', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const nowMs = Date.UTC(2026, 6, 20, 12);
    const row = {
      attempt: 1,
      recordedAtMs: nowMs - 1_000,
      status: 'success' as const,
      callKind: 'chat' as const,
      attribution: { companionId: 'companion-a', callType: 'chat' as const, purpose: 'chat', service: 'chat', process: 'reply' },
      provider: MODEL_ENTRY.identity.provider,
      model: MODEL_ENTRY.identity.model,
      slotKey: MODEL_ENTRY.id,
      inputTokens: 100_000,
      outputTokens: 10_000,
    };
    const decision = { ...row.attribution, service: 'decision', process: 'jev' };
    const rows: ModelUsageEventInput[] = [
      { ...row, logicalCallId: 'estimated', estimatedCostUsd: 0.25 },
      { ...row, logicalCallId: 'estimated-again', estimatedCostUsd: 0.5, recordedAtMs: nowMs - 2_000 },
      { ...row, logicalCallId: 'billed-otherwise-than-estimated', attribution: decision, callKind: 'completion', estimatedCostUsd: 9, providerCostUsd: 1 },
      { ...row, logicalCallId: 'priced-by-the-registry' },
      { ...row, logicalCallId: 'priced-by-the-registry-again', inputTokens: 200_000 },
      { ...row, logicalCallId: 'price-unknown', status: 'failure' },
      { ...row, logicalCallId: 'earlier-this-month', recordedAtMs: Date.UTC(2026, 6, 2), estimatedCostUsd: 4 },
      { ...row, logicalCallId: 'last-month', recordedAtMs: Date.UTC(2026, 5, 30), estimatedCostUsd: 100 },
      { ...row, logicalCallId: 'later-than-asked', recordedAtMs: nowMs + 1, estimatedCostUsd: 100 },
      { ...row, logicalCallId: 'not-a-call-kind-that-counts', callKind: 'embedding', estimatedCostUsd: 100 },
      { ...row, logicalCallId: 'another-companion', attribution: { ...row.attribution, companionId: 'companion-b' }, estimatedCostUsd: 100 },
    ];
    const { currency: _currency, ...rates } = MODEL_ENTRY.cost;
    const pricing = [{ slotKey: row.slotKey, provider: row.provider, model: row.model, ...rates }];
    const spent = async (store: PostgresModelUsageStore) => {
      const all = await store.getModelBudgetSpend(nowMs, { companionId: 'companion-a' }, pricing);
      const decisions = await store.getModelBudgetSpend(nowMs, {
        companionId: 'companion-a',
        accountingStartMs: Date.UTC(2026, 6, 20),
        attribution: { service: 'decision', process: 'jev' },
      }, pricing);
      return {
        day: all.dailyEstimatedCostUsd,
        month: all.monthlyEstimatedCostUsd,
        unknownToday: all.dailyUnknownCostAttempts,
        unknownThisMonth: all.monthlyUnknownCostAttempts,
        decisions: decisions.monthlyEstimatedCostUsd,
      };
    };
    const expected = { day: 2.95, month: 6.95, unknownToday: 1, unknownThisMonth: 1, decisions: 1 };

    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, { applicationName: 'model-usage-unwritten', allowExitOnIdle: true, max: 16 });
    try {
      const stores = [1, 2, 3].map(() => new PostgresModelUsageStore(pool, { fleetAggregation: true }));
      const [store, unacknowledged, refused] = stores as [PostgresModelUsageStore, PostgresModelUsageStore, PostgresModelUsageStore];
      await Promise.all(stores.map(async each => await each.waitUntilReady()));
      /** Books the rows and asks what was spent while none of them can be written. */
      const spentWhileOpen = async (booking: PostgresModelUsageStore) => {
        const writeLock = await pool.connect();
        try {
          await writeLock.query('BEGIN');
          await writeLock.query('LOCK TABLE model_usage_events IN SHARE MODE');
          const booked = Promise.all(rows.map(async each => await booking.recordUsageEvent(each)));
          const answer = await Promise.race([
            spent(booking),
            new Promise(resolve => setTimeout(resolve, SEQUENCING_TIMEOUT_MS, 'no answer')),
          ]);
          await writeLock.query('COMMIT');
          await booked;
          return answer;
        } finally {
          writeLock.release(true);
        }
      };

      expect(await spentWhileOpen(store)).toEqual(expected);
      expect(await spent(store)).toEqual(expected);
      // The same rows again: the ledger has them, this store has not heard so yet.
      expect(await spentWhileOpen(unacknowledged)).toEqual(expected);

      await pool.query('TRUNCATE model_usage_events');
      await pool.query('ALTER TABLE model_usage_events ADD CONSTRAINT takes_no_row CHECK (false) NOT VALID');
      const outcomes = await Promise.allSettled(rows
        .filter(each => each.logicalCallId !== 'later-than-asked')
        .map(async each => await refused.recordUsageEvent(each)));
      expect(new Set(outcomes.map(outcome => outcome.status))).toEqual(new Set(['rejected']));
      expect(await spent(refused)).toEqual(expected);
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('prices only a registry-matched historical success before budget preflight', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'model-usage-historical-budget-regression',
      allowExitOnIdle: true,
      max: 1,
    });
    const dataDir = mkdtempSync(join(tmpdir(), 'model-usage-historical-budget-'));
    const config = makeBudgetConfig(dataDir);
    const modelEntry = MODEL_ENTRY;

    try {
      const store = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
      const nowMs = Date.now();
      await store.recordUsageEvent({
        logicalCallId: 'historical-unpriced-success',
        attempt: 1,
        recordedAtMs: nowMs - 1_000,
        startedAtMs: nowMs - 1_010,
        completedAtMs: nowMs - 1_000,
        status: 'success',
        settlement: 'unknown',
        callKind: 'completion',
        attribution: { callType: 'background', purpose: 'background' },
        provider: modelEntry.identity.provider,
        model: modelEntry.identity.model,
        slotKey: modelEntry.id,
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        costSource: 'none',
      });
      await store.recordUsageEvent({
        logicalCallId: 'local-embedding-free',
        attempt: 1,
        recordedAtMs: nowMs - 500,
        startedAtMs: nowMs - 510,
        completedAtMs: nowMs - 500,
        status: 'success',
        settlement: 'unknown',
        callKind: 'embedding',
        attribution: { callType: 'background', purpose: 'memory.embedding' },
        provider: 'transformers',
        model: 'Xenova/all-MiniLM-L6-v2',
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costSource: 'none',
      });

      await expect(store.getModelBudgetSpend(nowMs, undefined, [{
        slotKey: modelEntry.id,
        provider: modelEntry.identity.provider,
        model: modelEntry.identity.model,
        inputPer1MUsd: -3,
        outputPer1MUsd: modelEntry.cost.outputPer1MUsd,
        cacheReadPer1MUsd: modelEntry.cost.cacheReadPer1MUsd,
        cacheWritePer1MUsd: modelEntry.cost.cacheWritePer1MUsd,
      }])).rejects.toThrow('pricing[0].inputPer1MUsd must be a finite number >= 0');
      await expect(store.getModelBudgetSpend(nowMs, undefined, [{
        slotKey: modelEntry.id,
        provider: modelEntry.identity.provider,
        model: modelEntry.identity.model,
        inputPer1MUsd: modelEntry.cost.inputPer1MUsd,
        outputPer1MUsd: Number.POSITIVE_INFINITY,
        cacheReadPer1MUsd: modelEntry.cost.cacheReadPer1MUsd,
        cacheWritePer1MUsd: modelEntry.cost.cacheWritePer1MUsd,
      }])).rejects.toThrow('pricing[0].outputPer1MUsd must be a finite number >= 0');
      await expect(store.getModelBudgetSpend(nowMs, undefined, [{
        slotKey: ' ',
        provider: modelEntry.identity.provider,
        model: modelEntry.identity.model,
        inputPer1MUsd: modelEntry.cost.inputPer1MUsd,
        outputPer1MUsd: modelEntry.cost.outputPer1MUsd,
        cacheReadPer1MUsd: modelEntry.cost.cacheReadPer1MUsd,
        cacheWritePer1MUsd: modelEntry.cost.cacheWritePer1MUsd,
      }])).rejects.toThrow('pricing[0].slotKey must be non-empty');
      const matchingPricing = {
        slotKey: modelEntry.id,
        provider: modelEntry.identity.provider,
        model: modelEntry.identity.model,
        inputPer1MUsd: modelEntry.cost.inputPer1MUsd,
        outputPer1MUsd: modelEntry.cost.outputPer1MUsd,
        cacheReadPer1MUsd: modelEntry.cost.cacheReadPer1MUsd,
        cacheWritePer1MUsd: modelEntry.cost.cacheWritePer1MUsd,
      };
      await expect(store.getModelBudgetSpend(
        nowMs,
        undefined,
        [matchingPricing, matchingPricing],
      )).rejects.toThrow(
        'pricing[1] duplicates the exact slot/provider/model identity from pricing[0]',
      );

      const preflight = await new ModelBudgetController(config, store).evaluatePreflight({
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
      });
      expect(preflight).toMatchObject({
        allowed: true,
        snapshot: {
          dailySpentUsd: 0.0006,
          monthlySpentUsd: 0.0006,
          dailyUnknownCostAttempts: 0,
          monthlyUnknownCostAttempts: 0,
        },
      });
      expect(await store.getModelBudgetSpend(nowMs)).toMatchObject({
        dailyUnknownCostAttempts: 1,
        monthlyUnknownCostAttempts: 1,
      });
      expect(await store.getModelBudgetSpend(
        nowMs,
        { accountingStartMs: nowMs - 750 },
        [],
      )).toMatchObject({
        dailyEstimatedCostUsd: 0,
        monthlyEstimatedCostUsd: 0,
        dailyUnknownCostAttempts: 0,
        monthlyUnknownCostAttempts: 0,
      });
      await expect(store.getModelBudgetSpend(
        nowMs,
        { accountingStartMs: nowMs + 1 },
        [],
      )).rejects.toThrow('accountingStartMs cannot be later than nowMs');
      expect(await store.getModelBudgetSpend(nowMs, undefined, [{
        slotKey: modelEntry.id,
        provider: modelEntry.identity.provider,
        model: 'different-model',
        inputPer1MUsd: modelEntry.cost.inputPer1MUsd,
        outputPer1MUsd: modelEntry.cost.outputPer1MUsd,
        cacheReadPer1MUsd: modelEntry.cost.cacheReadPer1MUsd,
        cacheWritePer1MUsd: modelEntry.cost.cacheWritePer1MUsd,
      }])).toMatchObject({
        dailyUnknownCostAttempts: 1,
        monthlyUnknownCostAttempts: 1,
      });
      const accountingStartMs = nowMs - 750;
      await store.recordUsageEvent({
        logicalCallId: 'cutover-inclusive-priced-success',
        attempt: 1,
        recordedAtMs: accountingStartMs,
        startedAtMs: accountingStartMs - 10,
        completedAtMs: accountingStartMs,
        status: 'success',
        settlement: 'unknown',
        callKind: 'completion',
        attribution: { callType: 'background', purpose: 'background' },
        provider: modelEntry.identity.provider,
        model: modelEntry.identity.model,
        slotKey: modelEntry.id,
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        costSource: 'none',
      });
      await store.recordUsageEvent({
        logicalCallId: 'post-cutover-unknown-success',
        attempt: 1,
        recordedAtMs: nowMs - 250,
        startedAtMs: nowMs - 260,
        completedAtMs: nowMs - 250,
        status: 'success',
        settlement: 'unknown',
        callKind: 'chat',
        attribution: { callType: 'chat', purpose: 'chat' },
        provider: 'retired-provider',
        model: 'unpriced-model',
        slotKey: 'retired-slot',
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        costSource: 'none',
      });
      expect(await store.getModelBudgetSpend(
        nowMs,
        { accountingStartMs },
        [matchingPricing],
      )).toMatchObject({
        dailyEstimatedCostUsd: 0.0006,
        monthlyEstimatedCostUsd: 0.0006,
        dailyUnknownCostAttempts: 1,
        monthlyUnknownCostAttempts: 1,
      });
      const historicalEvent = (await store.getUsageData({ limit: 4 }, ['recentEvents'])).recentEvents
        .find(event => event.logicalCallId === 'historical-unpriced-success');
      expect(historicalEvent).toMatchObject({
        status: 'success',
        settlement: 'unknown',
        costSource: 'none',
      });
    } finally {
      await pool.end();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, INTEGRATION_TIMEOUT_MS);
});

// ── psfn-framework-z18rx: admitted, unbooked calls hold their worst case ──

const RESERVATION_API_KEY_ENV = 'PSFN_BUDGET_RESERVATION_TEST_KEY';
const RESERVATION_BASE_URL = 'https://provider.reservation.test/v1';
const RESERVATION_OUTPUT_CAP = 1_000;
// $1,000 per million tokens: one call's worst case is a little over $1.
const RESERVATION_RATE_PER_1M_USD = 1_000;

type HeldAnswer = 'complete' | 'http_500';

interface HeldRequest {
  answer(kind: HeldAnswer): void;
}

/**
 * Stands in for the provider at the fetch boundary: every chat-completions
 * request is held open until the test answers it, so admitted calls stay in
 * flight and unbooked for as long as the test needs.
 */
function holdProviderRequests() {
  const held: HeldRequest[] = [];
  const arrivals: Array<() => void> = [];
  const fetchStub = vi.fn(async (_input: unknown, init?: RequestInit) => await new Promise<Response>(
    (resolve, reject) => {
      const signal = init?.signal ?? undefined;
      const onAbort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      held.push({
        answer(kind) {
          signal?.removeEventListener('abort', onAbort);
          if (kind === 'http_500') {
            resolve(new Response(JSON.stringify({ error: { message: 'scripted upstream failure' } }), {
              status: 500,
              headers: { 'content-type': 'application/json' },
            }));
            return;
          }
          const id = `held-${String(held.length)}`;
          const chunks = [
            { id, choices: [{ index: 0, delta: { role: 'assistant', content: 'done' } }] },
            { id, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
            {
              id,
              choices: [],
              usage: { prompt_tokens: 20, completion_tokens: RESERVATION_OUTPUT_CAP, total_tokens: 20 + RESERVATION_OUTPUT_CAP },
            },
          ];
          const body = `${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`;
          resolve(new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
        },
      });
      arrivals.shift()?.();
    },
  ));
  vi.stubGlobal('fetch', fetchStub);
  return {
    held,
    dispatched: () => fetchStub.mock.calls.length,
    /** Resolves once `count` requests have reached the provider. */
    async untilDispatched(count: number): Promise<void> {
      while (held.length < count) {
        await new Promise<void>(resolve => arrivals.push(resolve));
      }
    },
  };
}

function makeReservationConfig(dataDir: string, input: {
  dailyUsdLimit: number;
  capacity: number;
}): SubstrateConfig {
  const base = makeBudgetConfig(dataDir);
  return {
    ...base,
    primaryModel: 'reservation-model',
    primaryProvider: 'reservation-endpoint',
    extractionModel: 'reservation-model',
    extractionProvider: 'reservation-endpoint',
    primaryMaxTokens: RESERVATION_OUTPUT_CAP,
    extractionMaxTokens: RESERVATION_OUTPUT_CAP,
    retryMaxAttempts: 0,
    retryBaseDelayMs: 0,
    modelRoster: undefined,
    providerRegistry: {
      schemaVersion: 1,
      providers: [{
        id: 'reservation-endpoint',
        type: 'generic_openai',
        enabled: true,
        label: 'Reservation test endpoint',
        apiBaseUrl: RESERVATION_BASE_URL,
        apiKeyRef: { kind: 'env', envName: RESERVATION_API_KEY_ENV },
        capacity: input.capacity,
      }],
    },
    modelRegistry: {
      schemaVersion: 1,
      budgetPolicy: {
        enabled: true,
        dailyUsdLimit: input.dailyUsdLimit,
        monthlyUsdLimit: 100,
        currency: 'USD',
      },
      models: [{
        id: 'reservation',
        rank: 10,
        apiKind: 'openai-completions',
        identity: {
          provider: 'reservation-endpoint',
          model: 'reservation-model',
          source: { type: 'configured' },
        },
        purposes: [{ purpose: 'chat', primary: true }, { purpose: 'background', primary: true }],
        capabilities: { maxOutputTokens: RESERVATION_OUTPUT_CAP, contextWindow: 128_000 },
        tuning: { maxOutputTokens: RESERVATION_OUTPUT_CAP, contextWindow: 128_000, thinkingEnabled: false },
        cost: {
          inputPer1MUsd: RESERVATION_RATE_PER_1M_USD,
          outputPer1MUsd: RESERVATION_RATE_PER_1M_USD,
          cacheReadPer1MUsd: RESERVATION_RATE_PER_1M_USD,
          cacheWritePer1MUsd: RESERVATION_RATE_PER_1M_USD,
          currency: 'USD',
        },
      }],
    },
  } as SubstrateConfig;
}

function reservationContext(requestId: string): LLMContext {
  return {
    systemPrompt: 'Summarize the session.',
    messages: [{ role: 'user', content: 'We planted tomatoes.' }],
    correlation: {
      companionId: 'companion-a',
      channelId: 'api:reservation',
      channelType: 'api',
      callType: 'background',
      requestId,
      turnId: `turn-${requestId}`,
    },
  };
}

/** Observe a call's outcome without awaiting it. */
function track(call: Promise<unknown>) {
  let outcome: unknown;
  let settled = false;
  const done = call.then(
    () => { outcome = 'completed'; },
    (error: unknown) => { outcome = error; },
  ).finally(() => { settled = true; });
  return {
    get settled() { return settled; },
    get outcome() { return outcome; },
    async result(): Promise<unknown> {
      await done;
      return outcome;
    },
  };
}

describe('model budget in-flight reservations through the real LLMClient (z18rx)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
    vi.unstubAllGlobals();
    delete process.env[RESERVATION_API_KEY_ENV];
  });

  async function setup(input: { dailyUsdLimit: number; capacity: number }) {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    process.env[RESERVATION_API_KEY_ENV] = 'reservation-test-key';
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'model-budget-reservation',
      allowExitOnIdle: true,
      max: 4,
    });
    const dataDir = mkdtempSync(join(tmpdir(), 'model-budget-reservation-'));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    cleanups.push(async () => await pool.end());
    const config = makeReservationConfig(dataDir, input);
    const store = new PostgresModelUsageStore(pool, { companionId: 'companion-a' });
    // The real store, counting finished admission reads so the test can
    // sequence on them rather than on sleeps.
    let spendReads = 0;
    const usageBudgetQuery: ModelUsageBudgetQueryPort = {
      getModelBudgetSpend: async (...args) => {
        const spend = await store.getModelBudgetSpend(...args);
        spendReads += 1;
        return spend;
      },
    };
    const provider = holdProviderRequests();
    const client = new LLMClient(config, {
      runtime: new PiProviderRuntime(undefined, config),
      usageRecorder: store,
      usageBudgetQuery,
    });
    const complete = (requestId: string, signal?: AbortSignal) => track(client.complete(
      reservationContext(requestId),
      'background',
      { disableRetry: true, ...(signal ? { signal } : {}) },
    ));
    const stream = (requestId: string) => track(client.stream(reservationContext(requestId)));
    /** Resolves once `count` admissions have read spend and decided (their decision is synchronous after the read). */
    const admissionsDecided = async (count: number) => {
      await vi.waitFor(() => expect(spendReads).toBeGreaterThanOrEqual(count), {
        timeout: SEQUENCING_TIMEOUT_MS,
        interval: 5,
      });
      await new Promise(resolve => setImmediate(resolve));
    };
    const bookedUsd = async () => (await store.getModelBudgetSpend(
      Date.now(),
      { companionId: 'companion-a' },
      [],
    )).dailyEstimatedCostUsd;
    return { provider, complete, stream, admissionsDecided, bookedUsd, pool };
  }

  it('answers while the usage row still waits for the database, and judges the next call by that row', async () => {
    const { provider, complete, bookedUsd, pool } = await setup({ dailyUsdLimit: 1.5, capacity: 8 });
    await bookedUsd();
    const writeLock = await pool.connect();
    try {
      // Nobody can write a usage row now; reading what was spent still works.
      await writeLock.query('BEGIN');
      await writeLock.query('LOCK TABLE model_usage_events IN SHARE MODE');

      const answered = complete('answered-before-booked');
      await provider.untilDispatched(1);
      provider.held[0]?.answer('complete');
      await vi.waitFor(() => expect(answered.settled).toBe(true), { timeout: SEQUENCING_TIMEOUT_MS });
      expect(answered.outcome).toBe('completed');

      // One worst case of ~$1.02 fits under $1.50, a second one does not. The
      // first call holds nothing any more, only its row can speak for it.
      const next = complete('judged-by-the-open-row');
      await vi.waitFor(() => expect(next.settled).toBe(true), { timeout: SEQUENCING_TIMEOUT_MS });
      expect(next.outcome).toBeInstanceOf(ModelBudgetExceededError);
      expect(provider.dispatched()).toBe(1);
      const otherReader = new PostgresModelUsageStore(pool, { companionId: 'companion-a' }, { access: 'read_only' });
      const seenByOthers = await otherReader.getModelBudgetSpend(Date.now(), { companionId: 'companion-a' });
      expect(seenByOthers.dailyEstimatedCostUsd).toBe(0);
      const whileOpen = await bookedUsd();
      expect(whileOpen).toBeGreaterThan(1);

      await writeLock.query('COMMIT');
      await vi.waitFor(async () => {
        expect((await pool.query('SELECT id FROM model_usage_events')).rows).toHaveLength(1);
      }, { timeout: SEQUENCING_TIMEOUT_MS });
      expect(await bookedUsd()).toBe(whileOpen);
    } finally {
      writeLock.release(true);
    }
  }, INTEGRATION_TIMEOUT_MS);

  it('keeps an enforced limit while the ledger takes no row', async () => {
    const { provider, complete, bookedUsd, pool } = await setup({ dailyUsdLimit: 2.5, capacity: 8 });
    await bookedUsd();
    await pool.query('ALTER TABLE model_usage_events ADD CONSTRAINT takes_no_row CHECK (false) NOT VALID');

    for (const round of [0, 1]) {
      const call = complete(`round-${String(round)}`);
      await provider.untilDispatched(round + 1);
      provider.held[round]?.answer('complete');
      expect(await call.result()).toBe('completed');
    }

    // Two calls of ~$1.02 are spent, and no row says so.
    const next = complete('round-2');
    await vi.waitFor(() => expect(next.settled).toBe(true), { timeout: SEQUENCING_TIMEOUT_MS });
    expect(next.outcome).toBeInstanceOf(ModelBudgetExceededError);
    expect(provider.dispatched()).toBe(2);
    expect((await pool.query('SELECT id FROM model_usage_events')).rows).toEqual([]);
  }, INTEGRATION_TIMEOUT_MS);

  it('admits only the calls whose worst cases fit while earlier admissions are unbooked', async () => {
    const limitUsd = 3.5;
    const { provider, complete, stream, admissionsDecided, bookedUsd } = await setup({
      dailyUsdLimit: limitUsd,
      capacity: 8,
    });

    // Foreground streams and background completions compete for the same headroom.
    const calls = [
      stream('concurrent-stream-a'),
      stream('concurrent-stream-b'),
      complete('concurrent-c'),
      complete('concurrent-d'),
      complete('concurrent-e'),
    ];
    await admissionsDecided(calls.length);
    await provider.untilDispatched(3);

    // Three worst cases of ~$1.02 fit under $3.50; the other two are refused
    // before dispatch instead of being admitted on the same empty snapshot.
    expect(provider.dispatched()).toBe(3);
    expect(calls.filter(call => call.settled)).toHaveLength(2);
    for (const request of provider.held) request.answer('complete');
    const outcomes = await Promise.all(calls.map(async call => await call.result()));
    expect(outcomes.filter(outcome => outcome === 'completed')).toHaveLength(3);
    const refusals = outcomes.filter(outcome => outcome instanceof ModelBudgetExceededError);
    expect(refusals).toHaveLength(2);
    for (const refusal of refusals) {
      expect((refusal as ModelBudgetExceededError).event.reason).toBe('daily_budget_exceeded');
    }
    const booked = await bookedUsd();
    expect(booked).toBeGreaterThan(3);
    expect(booked).toBeLessThanOrEqual(limitUsd);

    // Booked calls released their holds: the next call is judged on the ledger alone.
    expect(await complete('after-booking').result()).toBeInstanceOf(ModelBudgetExceededError);
    expect(provider.dispatched()).toBe(3);
  }, INTEGRATION_TIMEOUT_MS);

  it('releases the hold of a call aborted at the gate and of a call that failed at the provider', async () => {
    const { provider, complete, admissionsDecided, bookedUsd } = await setup({ dailyUsdLimit: 2.5, capacity: 1 });

    const holder = complete('gate-holder');
    await provider.untilDispatched(1);
    const waiterAbort = new AbortController();
    const waiter = complete('gate-waiter', waiterAbort.signal);
    await admissionsDecided(2);
    expect(waiter.settled).toBe(false);

    // Two holds (one in flight, one waiting at the one-slot gate) leave no room
    // for a third: it is refused once its admission has decided.
    const refused = complete('refused-while-two-hold');
    await admissionsDecided(3);
    await vi.waitFor(() => expect(refused.settled).toBe(true), { timeout: SEQUENCING_TIMEOUT_MS });
    expect(refused.outcome).toBeInstanceOf(ModelBudgetExceededError);

    waiterAbort.abort(new Error('caller cancelled'));
    expect(await waiter.result()).toBeInstanceOf(Error);
    expect(provider.dispatched()).toBe(1);
    // The aborted waiter never dispatched or booked; with its hold gone the
    // replacement is admitted while the holder is still in flight.
    const replacement = complete('admitted-after-abort');
    await admissionsDecided(4);
    expect(replacement.settled).toBe(false);

    // The in-flight call fails upstream and books $0; its hold is gone too.
    provider.held[0]?.answer('http_500');
    expect(await holder.result()).toBeInstanceOf(Error);
    await provider.untilDispatched(2);
    provider.held[1]?.answer('complete');
    expect(await replacement.result()).toBe('completed');
    const booked = await bookedUsd();
    expect(booked).toBeGreaterThan(1);
    expect(booked).toBeLessThan(1.1);

    // One booked call ($1.02) plus a new worst case fits under $2.50 only if no hold leaked.
    const last = complete('admitted-after-failure');
    await provider.untilDispatched(3);
    provider.held[2]?.answer('complete');
    expect(await last.result()).toBe('completed');
  }, INTEGRATION_TIMEOUT_MS);
});
