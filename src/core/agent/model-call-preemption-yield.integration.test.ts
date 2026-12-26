import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromAny } from '@total-typescript/shoehorn';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { registerLLMMethods } from '../../boundary/gateway/methods/llm.js';
import type { GatewayMethodRuntime } from '../../boundary/gateway/methods/types.js';
import { GatewayLLMRequestCancellation } from '../../boundary/gateway/llm-request-cancellation.js';
import { GatewayMcpInvocationAuthority } from '../../boundary/gateway/mcp/invocation-authority.js';
import { createPostgresPool } from '../../persistence/postgres.js';
import { PostgresModelUsageStore } from '../../persistence/postgres/model-usage-store.js';
import { LLMClient } from '../../primitives/llm/client.js';
import { runDeliberation } from '../../primitives/llm/deliberation.js';
import { ModelCallPreemptedError } from '../../primitives/llm/model-call-gate.js';
import { PiProviderRuntime } from '../../primitives/llm/provider-runtime.js';
import { runWithRequestContext } from '../../primitives/llm/request-context.js';
import { buildLLMWorkSpec } from '../../primitives/llm/work-spec.js';
import type { CorrelationMetadata, LLMContext } from '../../shared/contracts/runtime.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { isBusyTurnError } from '../../system/lifecycle/turn-contention.js';
import { createGatewayRpcBoundary } from '../../boundary/gateway/rpc-boundary.test-support.js';
import {
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import {
  startScriptedOpenAIEndpoint,
  type ScriptedOpenAIEndpoint,
} from '../../test-support/scripted-openai-endpoint.js';
import { createSubstrateStreamFn, resolveModel, type StreamTerminalFailureEvent } from './stream-adapter.js';

/**
 * psfn-framework-erv1q: in the round 5 soak a scheduled reflection's model call
 * was preempted at the gateway's model-call gate by a higher-priority
 * background_continuation call on the same coding-plan route. The agent-side
 * stream adapter treated the preemption as a failure of glm, walked to the
 * fallback model (Kimi, 403) and failed the reflection.
 *
 * Every case runs the real path: the agent stream adapter or deliberation, the
 * real agent GatewayClient over real JSON-RPC serialization, the production
 * gateway llm.chat / llm.complete handlers, the real gateway LLMClient with its
 * model-call gate and pi-ai transport against two scripted OpenAI-compatible
 * endpoints (the primary and its fallback), and the real Postgres usage store.
 */

const TEST_IMAGE = 'postgres:16.8-alpine';
const INTEGRATION_TIMEOUT_MS = 120_000;
const PRIMARY_KEY_ENV = 'PSFN_PREEMPT_YIELD_PRIMARY_KEY';
const FALLBACK_KEY_ENV = 'PSFN_PREEMPT_YIELD_FALLBACK_KEY';
const COMPANION_ID = 'companion-primary';
const OUTPUT_CAP = 4_096;
const RETRY_BASE_DELAY_MS = 10;
const RATES = { inputPer1MUsd: 1.4, outputPer1MUsd: 4.4, cacheReadPer1MUsd: 0.26, cacheWritePer1MUsd: 1.4, currency: 'USD' };

function makeConfig(dataDir: string, primaryUrl: string, fallbackUrl: string, retryMaxAttempts: number): SubstrateConfig {
  const capabilities = { maxOutputTokens: OUTPUT_CAP, contextWindow: 200_000 };
  const tuning = { maxOutputTokens: OUTPUT_CAP, contextWindow: 200_000, thinkingEnabled: false };
  return {
    primaryModel: 'glm-model',
    primaryProvider: 'primary-endpoint',
    extractionModel: 'glm-model',
    extractionProvider: 'primary-endpoint',
    discordToken: '',
    discordBotId: '',
    characterCardPath: '',
    dataDir,
    databasePath: '',
    extractionInterval: 5,
    primaryMaxTokens: OUTPUT_CAP,
    extractionMaxTokens: OUTPUT_CAP,
    maintenanceIntervalMs: 300_000,
    defaultContextWindow: 200_000,
    extractionThresholdPct: 30,
    compactionThresholdPct: 70,
    companionId: COMPANION_ID,
    retryMaxAttempts,
    retryBaseDelayMs: RETRY_BASE_DELAY_MS,
    providerRegistry: {
      schemaVersion: 1,
      providers: [
        {
          id: 'primary-endpoint',
          type: 'generic_openai',
          enabled: true,
          label: 'Primary coding plan',
          apiBaseUrl: primaryUrl,
          apiKeyRef: { kind: 'env', envName: PRIMARY_KEY_ENV },
        },
        {
          id: 'fallback-endpoint',
          type: 'generic_openai',
          enabled: true,
          label: 'Fallback coding plan',
          apiBaseUrl: fallbackUrl,
          apiKeyRef: { kind: 'env', envName: FALLBACK_KEY_ENV },
        },
      ],
    },
    modelRegistry: {
      schemaVersion: 1,
      models: [
        {
          id: 'glm',
          rank: 10,
          apiKind: 'openai-completions',
          identity: { provider: 'primary-endpoint', model: 'glm-model', source: { type: 'configured' } },
          purposes: [
            { purpose: 'chat', primary: true },
            { purpose: 'background', primary: true },
            { purpose: 'reasoning', primary: true },
          ],
          capabilities,
          tuning,
          cost: RATES,
        },
        {
          id: 'kimi',
          rank: 500,
          apiKind: 'openai-completions',
          identity: { provider: 'fallback-endpoint', model: 'kimi-model', source: { type: 'configured' } },
          purposes: [
            { purpose: 'chat', primary: false },
            { purpose: 'background', primary: false },
            { purpose: 'reasoning', primary: false },
          ],
          capabilities,
          tuning,
          cost: RATES,
        },
      ],
    },
  };
}

/** The round 5 victim: a scheduled reflection's grounding turn. */
const REFLECTION_TURN_CORRELATION: Partial<CorrelationMetadata> = {
  companionId: COMPANION_ID,
  channelId: 'internal:reflection:weekly-review',
  channelType: 'terminal',
  callType: 'scheduled',
  originType: 'scheduled',
  originStage: 'agent.turn.prompt',
  requestId: 'reflection-grounding-weekly-review',
  turnId: 'turn-reflection',
};

/** A daily-review deliberation (maintenance_reflection at the gate). */
const DELIBERATION_CORRELATION: Partial<CorrelationMetadata> = {
  companionId: COMPANION_ID,
  channelId: 'internal:reflection:daily-review',
  channelType: 'terminal',
  originStage: 'reflection.deliberation',
  requestId: 'reflection-deliberation-daily-review',
};

/**
 * The preemptor class: a memory decision call (work-spec purpose `decision`,
 * call type `memory`), which the lane resolver places on background_continuation,
 * above maintenance_reflection. In the soak the inferred caller was the other
 * companion's episode-synthesis theme decision; the one-tenant usage store here
 * books both calls under one companion.
 */
const THEME_DECISION_CORRELATION: CorrelationMetadata = {
  companionId: COMPANION_ID,
  channelId: 'api:soak-long',
  channelType: 'api',
  callType: 'memory',
  originType: 'memory',
  originStage: 'memory.episodic_themes',
  purpose: 'memory.episodic_themes',
  requestId: 'episodic-themes',
};

interface LedgerRow {
  status: string;
  model: string;
  origin_stage: string;
  output_tokens: number;
  error_code: string | null;
  charge: string | null;
}

let harness: PostgresTestHarness | null = null;
const cleanups: Array<() => Promise<void> | void> = [];

beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: TEST_IMAGE });
}, INTEGRATION_TIMEOUT_MS);

afterAll(async () => {
  if (harness) await harness.stop();
}, INTEGRATION_TIMEOUT_MS);

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  delete process.env[PRIMARY_KEY_ENV];
  delete process.env[FALLBACK_KEY_ENV];
});

interface Rig {
  config: SubstrateConfig;
  primary: ScriptedOpenAIEndpoint;
  fallback: ScriptedOpenAIEndpoint;
  gatewayLlm: LLMClient;
  agentGateway: ReturnType<typeof createGatewayRpcBoundary>['client'];
  alerts: StreamTerminalFailureEvent[];
  ledger: () => Promise<LedgerRow[]>;
}

async function setupRig(retryMaxAttempts: number): Promise<Rig> {
  if (!harness) throw new Error('Postgres test harness is unavailable');
  process.env[PRIMARY_KEY_ENV] = 'scripted-primary-key';
  process.env[FALLBACK_KEY_ENV] = 'scripted-fallback-key';
  const { databaseUrl } = await harness.createDatabase();
  const pool: Pool = createPostgresPool(databaseUrl, {
    applicationName: 'model-call-preemption-yield',
    allowExitOnIdle: true,
    max: 2,
  });
  const primary = await startScriptedOpenAIEndpoint();
  const fallback = await startScriptedOpenAIEndpoint();
  const dataDir = mkdtempSync(join(tmpdir(), 'model-call-preemption-yield-'));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  cleanups.push(async () => await pool.end());
  cleanups.push(async () => await primary.close());
  cleanups.push(async () => await fallback.close());
  const config = makeConfig(dataDir, primary.baseUrl, fallback.baseUrl, retryMaxAttempts);
  const store = new PostgresModelUsageStore(pool, { companionId: COMPANION_ID });
  // One gateway LLMClient: its gate is shared by every companion on the route.
  const gatewayLlm = new LLMClient(config, {
    runtime: new PiProviderRuntime(undefined, config),
    usageRecorder: store,
    usageBudgetQuery: store,
  });

  const boundary = createGatewayRpcBoundary();
  cleanups.push(() => boundary.destroy());
  const runtime = fromAny<GatewayMethodRuntime, Partial<GatewayMethodRuntime>>({
    target: fromAny(boundary.server),
    llmProvider: gatewayLlm,
    embeddingService: fromAny({}),
    discordAdapter: fromAny({}),
    policyConfig: fromAny({ workspacePath: dataDir }),
    workspacePath: dataDir,
    sessionHmacKeyring: { activeVersion: 'v1', keys: { v1: 'test' } },
    notifyRequester: () => undefined,
    requesterCongested: () => false,
    mayFinish: async () => undefined,
    nextStreamRequestId: () => 'gw-stream',
    authenticatedCompanionId: () => undefined,
    llmRequestCancellation: new GatewayLLMRequestCancellation(),
    mcpInvocationAuthority: new GatewayMcpInvocationAuthority(),
    audited: (_method, handler) => handler,
  });
  registerLLMMethods(runtime);

  const ledger = async (): Promise<LedgerRow[]> => {
    await store.finishOpenBookings();
    return (await pool.query<LedgerRow>(`
      SELECT status, model, origin_stage, output_tokens, error_code,
             metadata_json->>'unreportedAttemptCharge' AS charge
      FROM model_usage_events ORDER BY recorded_at_ms, attempt
    `)).rows;
  };
  return { config, primary, fallback, gatewayLlm, agentGateway: boundary.client, alerts: [], ledger };
}

/** The reflection's next turn step through the real agent stream adapter. */
function runReflectionTurnStep(rig: Rig): Promise<{ text: string; model: string }> {
  const streamFn = createSubstrateStreamFn(rig.config, {
    transport: { stream: rig.agentGateway.stream.bind(rig.agentGateway) },
    onTerminalFailure: event => { rig.alerts.push(event); },
  });
  const model = resolveModel(rig.config, new PiProviderRuntime(undefined, rig.config), 'chat');
  return runWithRequestContext(REFLECTION_TURN_CORRELATION, async () => {
    const stream = await streamFn(model, fromAny({
      systemPrompt: 'You are reflecting on your week.',
      messages: [{ role: 'user', content: 'Review the week.', timestamp: 0 }],
    }), {});
    let done: { text: string; model: string } | undefined;
    for await (const event of stream as AsyncIterable<{ type: string; message?: { content: Array<{ type: string; text?: string }>; model: string } }>) {
      if (event.type === 'done' && event.message) {
        done = {
          text: event.message.content.map(block => block.text ?? '').join(''),
          model: event.message.model,
        };
      }
    }
    if (!done) throw new Error('stream ended without a done event');
    return done;
  });
}

/** The higher-priority call on the shared gateway route that preempts the reflection. */
async function themeDecision(rig: Rig): Promise<string> {
  const context: LLMContext = {
    systemPrompt: 'Answer the theme questions.',
    messages: [{ role: 'user', content: 'Does the excerpt involve gardening?' }],
    correlation: THEME_DECISION_CORRELATION,
  };
  const response = await rig.gatewayLlm.complete(context, 'decision', {
    disableRetry: true,
    workSpec: buildLLMWorkSpec({ purpose: 'decision', durable: false, correlation: THEME_DECISION_CORRELATION }),
  });
  return response.content;
}

/** Wait for the victim's request, then let the preemptor take the one-slot route. */
async function preemptInFlight(rig: Rig, victimArrival: Promise<void>, nextVictimArrival?: () => Promise<void>): Promise<void> {
  await victimArrival;
  const preemptorArrival = rig.primary.nextArrival();
  const afterPreemptor = nextVictimArrival?.();
  await expect(themeDecision(rig)).resolves.toBe('done');
  await preemptorArrival;
  if (afterPreemptor) await afterPreemptor;
}

describe('a model-call gate preemption yields on the same model (erv1q)', () => {
  it('re-sends a preempted reflection turn step on the same model instead of falling back', async () => {
    const rig = await setupRig(3);
    rig.primary.enqueue('role_chunk_then_hang');
    rig.primary.enqueue('complete');
    rig.primary.enqueue('complete');
    rig.fallback.enqueue('http_403');
    const victimArrival = rig.primary.nextArrival();

    const step = runReflectionTurnStep(rig);
    await preemptInFlight(rig, victimArrival);

    await expect(step).resolves.toEqual({ text: 'done', model: expect.stringContaining('glm-model') });
    expect(rig.fallback.requests).toBe(0);
    expect(rig.primary.requests).toBe(3);
    expect(rig.alerts).toEqual([]);

    // What was actually sent is booked: the preempted attempt at its input
    // bound on glm, then the preemptor and the re-sent attempt.
    const rows = await rig.ledger();
    expect(rows.map(row => [row.status, row.model, row.origin_stage])).toEqual([
      ['failure', 'glm-model', 'agent.turn.prompt'],
      ['success', 'glm-model', 'memory.episodic_themes'],
      ['success', 'glm-model', 'agent.turn.prompt'],
    ]);
    expect(rows[0]).toMatchObject({ charge: 'input_bound', output_tokens: 0 });
  }, INTEGRATION_TIMEOUT_MS);

  it('surfaces the preemption itself past the retry bound, never the fallback model', async () => {
    const rig = await setupRig(1);
    rig.primary.enqueue('role_chunk_then_hang');
    rig.primary.enqueue('complete');
    rig.primary.enqueue('role_chunk_then_hang');
    rig.primary.enqueue('complete');
    rig.fallback.enqueue('http_403');
    const victimArrival = rig.primary.nextArrival();

    const step = runReflectionTurnStep(rig);
    const settled = step.then(() => undefined, (error: unknown) => error);
    let retryArrival: Promise<void> | undefined;
    await preemptInFlight(rig, victimArrival, () => (retryArrival = rig.primary.nextArrival()));
    await preemptInFlight(rig, retryArrival!);

    const error = await settled;
    expect(error).toBeInstanceOf(ModelCallPreemptedError);
    // The scheduled reflection recognises it and defers instead of failing.
    expect(isBusyTurnError(error)).toBe(true);
    expect(rig.fallback.requests).toBe(0);
    expect(rig.alerts).toEqual([]);
    const failures = (await rig.ledger()).filter(row => row.status === 'failure');
    expect(failures).toEqual([
      expect.objectContaining({ model: 'glm-model', origin_stage: 'agent.turn.prompt', charge: 'input_bound' }),
      expect.objectContaining({ model: 'glm-model', origin_stage: 'agent.turn.prompt', charge: 'input_bound' }),
    ]);
  }, INTEGRATION_TIMEOUT_MS);

  it('keeps a deliberation\'s completed voices when a later voice is preempted', async () => {
    const rig = await setupRig(2);
    rig.primary.enqueue('complete');
    rig.primary.enqueue('role_chunk_then_hang');
    rig.primary.enqueue('complete');
    rig.primary.enqueue('complete');
    rig.primary.enqueue('complete');
    // The first voice is answered, the second voice's request hangs.
    const firstVoiceArrival = rig.primary.nextArrival();
    const secondVoiceArrival = rig.primary.nextArrival();

    const deliberation = runDeliberation(rig.agentGateway, 'Review the day.', {
      episode: { kind: 'maintenance_reflection', mode: 'background_bounded' },
      voices: ['reasoning', 'background'],
      caps: { maxRounds: 1 },
      correlation: DELIBERATION_CORRELATION,
      preemptionRetry: { maxRetries: 2, baseDelayMs: RETRY_BASE_DELAY_MS },
    });
    await firstVoiceArrival;
    await preemptInFlight(rig, secondVoiceArrival);

    const result = await deliberation;
    expect(result.rounds).toHaveLength(1);
    expect(result.rounds[0]!.voices.map(voice => voice.content)).toEqual(['done', 'done']);
    expect(result.rounds[0]!.synthesis).toBe('done');
    // Voice 1 was sent once; voice 2 twice (preempted, then re-sent); the
    // preemptor; the aggregator. Nothing reached the fallback.
    expect(rig.primary.requests).toBe(5);
    expect(rig.fallback.requests).toBe(0);
    const rows = await rig.ledger();
    expect(rows.filter(row => row.status === 'failure')).toEqual([
      expect.objectContaining({ model: 'glm-model', origin_stage: 'reflection.deliberation.voice.background', charge: 'input_bound' }),
    ]);
    expect(rows.filter(row => row.status === 'success')).toHaveLength(4);
  }, INTEGRATION_TIMEOUT_MS);
});
