// psfn-framework-d5e0p.26: a remote (Jev) decision is ledgered with the
// calling turn's charge lane, session, channel and turn ids, and none of them
// reach the Decisions API. A private memory search is ledgered without them.
//
// Real components end to end: a real decision site (the extraction pre-gate, the
// re-ranking of a search) calls the real decision runtime, whose remote backend
// is the agent's gateway backend on a real GatewayClient. Its `llm.decide`
// request crosses a JSON-RPC round trip into the real gateway method and
// decoder, the real Jev decision service, and a real Postgres model-usage
// store. Only `fetch` is stubbed.

import { fromPartial } from '@total-typescript/shoehorn';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createGatewayRemoteDecisionBackend } from '../../app/agent/decision/gateway-remote-backend.js';
import { extractionPreGateSkips } from '../../faculties/memory/extraction/decision-pregate.js';
import { applyDecisionRelevanceRerank } from '../../faculties/memory/retrieval/decision-routing.js';
import { createPostgresPool } from '../../persistence/postgres.js';
import { PostgresModelUsageStore } from '../../persistence/postgres/model-usage-store.js';
import { createDecisionRuntime } from '../../primitives/llm/decision/decide.js';
import {
  buildJevDecisionsRequestBody,
  type DecisionsFetch,
} from '../../primitives/llm/decision/jev-transport.js';
import { runWithRequestContext } from '../../primitives/llm/request-context.js';
import {
  clearDiagnosticLogRingBufferForTests,
  getRecentDiagnosticLogRecords,
} from '../../shared/logger.js';
import {
  createDefaultDecisionBackendSettings,
  type DecisionBackendSettings,
} from '../../system/config/decision-backend-config.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import {
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { JEV_DECISION_USAGE_ATTRIBUTION } from '../decisions/jev-decision-budget.js';
import { createGatewayJevDecisionService } from './jev-decision-service.js';
import { registerLlmDecideMethod } from './methods/llm-decide.js';
import type { GatewayMethodRuntime } from './methods/types.js';
import { createGatewayRpcBoundary } from './rpc-boundary.test-support.js';

const TEST_IMAGE = 'postgres:16.8-alpine';
const INTEGRATION_TIMEOUT_MS = 120_000;
const COMPANION_ID = 'companion-a';
const SITE_ID = 'memory.extraction_pregate';
// Sentinel ids that must reach the usage row and never the Decisions API.
const SESSION_ID = 'session-sentinel-7f3a';
const TURN_ID = 'turn-sentinel-41bd';
const REQUEST_ID = 'request-sentinel-92ce';
const CHANNEL_ID = 'discord:channel-sentinel-5e08';

let harness: PostgresTestHarness | null = null;

beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: TEST_IMAGE });
}, INTEGRATION_TIMEOUT_MS);

afterAll(async () => {
  if (harness) await harness.stop();
}, INTEGRATION_TIMEOUT_MS);

type SentRequest = { url: string; init: Parameters<DecisionsFetch>[1] };

/** One companion's decision runtime and usage ledger with the real gateway method between them. */
async function withDecisions(
  owner: Pick<DecisionBackendSettings, 'sites' | 'privateMemorySearch'>,
  answers: Record<string, unknown>,
  use: (rig: {
    settings: DecisionBackendSettings;
    decisions: ReturnType<typeof createDecisionRuntime>;
    pool: ReturnType<typeof createPostgresPool>;
    store: PostgresModelUsageStore;
    sent: SentRequest[];
  }) => Promise<void>,
): Promise<void> {
  if (!harness) throw new Error('Postgres test harness is unavailable');
  const { databaseUrl } = await harness.createDatabase();
  const pool = createPostgresPool(databaseUrl, {
    applicationName: 'jev-decision-attribution',
    allowExitOnIdle: true,
    max: 1,
  });
  const settings: DecisionBackendSettings = { ...createDefaultDecisionBackendSettings(), mode: 'jev', ...owner };
  const config = {
    decisionBackend: settings,
    openRouterApiBaseUrl: 'https://openrouter.test/api/v1',
    openRouterApiKeyRef: { source: 'env', envName: 'OPENROUTER_API_KEY' } as SubstrateConfig['openRouterApiKeyRef'],
    credentialVault: { resolveOptional: () => 'sk-or-test-key' } as unknown as SubstrateConfig['credentialVault'],
  };
  const sent: SentRequest[] = [];
  const fetch = vi.fn<DecisionsFetch>(async (url, init) => {
    sent.push({ url, init });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        id: 'gen-dec-attribution',
        model: `${settings.jev.model}-20260917`,
        provider: 'TypeSafe',
        answers,
        usage: { input_tokens: 120, output_tokens: 8, cost: 0.000005 },
      }),
    };
  });

  try {
    const store = new PostgresModelUsageStore(pool, { companionId: COMPANION_ID });
    const boundary = createGatewayRpcBoundary();
    registerLlmDecideMethod({
      target: boundary.server,
      audited: (_name: string, handler: (params: unknown) => Promise<unknown>) => handler,
      authenticatedCompanionId: () => COMPANION_ID,
      jevDecisions: createGatewayJevDecisionService({
        config,
        requireCompanionAttribution: true,
        usageRecorder: store,
        fetch,
      }),
    } as unknown as GatewayMethodRuntime);
    const local = { decide: vi.fn(async () => { throw new Error('the local backend must not answer'); }) };
    const decisions = createDecisionRuntime({
      local,
      jev: createGatewayRemoteDecisionBackend(boundary.client),
      resolveSettings: () => settings,
    });
    clearDiagnosticLogRingBufferForTests();
    await use({ settings, decisions, pool, store, sent });
    boundary.destroy();

    expect(local.decide).not.toHaveBeenCalled();
    const unknownLaneWarnings = getRecentDiagnosticLogRecords()
      .filter(record => record.message.includes('unknown charge-lane'));
    expect(unknownLaneWarnings).toEqual([]);
  } finally {
    await pool.end();
  }
}

describe('Jev decision usage attribution (d5e0p.26)', () => {
  it('ledgers a remote decision with the turn lane and ids and sends Jev only the state and questions', async () => {
    await withDecisions({
      sites: { [SITE_ID]: { mode: 'jev', enabled: true, threshold: 0.8 } },
    }, { nothing_to_do: { type: 'noul', noul: 0.9 } }, async ({ settings, decisions, pool, store, sent }) => {
      const entries = [
        { role: 'user', content: 'hi there' },
        { role: 'assistant', content: 'hello!' },
      ] as Parameters<typeof extractionPreGateSkips>[0]['entries'];

      const skipped = await runWithRequestContext(
        {
          companionId: COMPANION_ID,
          sessionId: SESSION_ID,
          turnId: TURN_ID,
          requestId: REQUEST_ID,
          channelId: CHANNEL_ID,
          channelType: 'discord',
          callType: 'chat',
          purpose: 'chat',
        },
        async () => await extractionPreGateSkips({ decisions, channelId: CHANNEL_ID, entries }),
      );
      expect(skipped).toBe(true);

      // Jev received exactly the decision content, and no attribution.
      expect(sent).toHaveLength(1);
      const state = { messages: entries.map(entry => ({ role: entry.role, text: entry.content })) };
      const [{ url, init }] = sent as [SentRequest];
      const body = init.body;
      const { questions } = JSON.parse(body) as { questions: Parameters<typeof buildJevDecisionsRequestBody>[2] };
      expect(questions).toEqual({
        nothing_to_do: { type: 'noul', instructions: expect.stringContaining('nothing new worth remembering') },
      });
      expect(body).toBe(JSON.stringify(buildJevDecisionsRequestBody(settings.jev.model, state, questions)));
      const outbound = `${url}\n${JSON.stringify(init.headers)}\n${body}`;
      for (const sentinel of [SESSION_ID, TURN_ID, REQUEST_ID, CHANNEL_ID, 'charge', 'runtimeLaneClass']) {
        expect(outbound).not.toContain(sentinel);
      }

      // The usage row carries the lane and ids.
      await store.finishOpenBookings();
      const { rows } = await pool.query<Record<string, unknown>>(
        `SELECT companion_id, session_id, turn_id, request_id, channel_id, channel_type, call_type,
                charge_lane, runtime_lane_class, purpose, origin_stage, service, process
           FROM model_usage_events`,
      );
      expect(rows).toEqual([{
        companion_id: COMPANION_ID,
        session_id: SESSION_ID,
        turn_id: TURN_ID,
        request_id: REQUEST_ID,
        channel_id: CHANNEL_ID,
        channel_type: 'discord',
        call_type: 'memory',
        charge_lane: 'background',
        runtime_lane_class: 'background_continuation',
        purpose: 'decision',
        origin_stage: `decision:${SITE_ID}`,
        service: 'decision',
        process: 'jev',
      }]);
    });
  }, INTEGRATION_TIMEOUT_MS);

  it('ledgers a private memory search as a cost of its companion, with no id, site or text', async () => {
    await withDecisions({
      privateMemorySearch: 'configured',
      sites: { 'memory.rerank': { enabled: true, topN: 2, latencyBudgetMs: 30_000, blendWeight: 0.5 } },
    }, { m0: { type: 'noul', noul: 0.1 }, m1: { type: 'noul', noul: 0.9 } }, async ({ decisions, pool, store, sent }) => {
      const channelId = 'internal:reflection:private-sentinel';
      const { ranked } = await runWithRequestContext(
        {
          companionId: COMPANION_ID,
          sessionId: SESSION_ID,
          turnId: TURN_ID,
          requestId: REQUEST_ID,
          channelId,
          channelType: 'discord',
          callType: 'background',
          purpose: 'reflection',
        },
        async () => await applyDecisionRelevanceRerank({
          decisions,
          contextText: 'private-sentinel question',
          channelId,
          companionId: COMPANION_ID,
          accessScope: 'companion_self_reflection',
          candidates: ['first', 'second'].map(id => fromPartial({
            memory: { id, type: 'semantic', text: `private-sentinel ${id}` }, score: 1,
          })),
        }),
      );
      expect(ranked?.map(({ memory }) => memory.id)).toEqual(['second', 'first']);
      expect(sent).toHaveLength(1);

      await store.finishOpenBookings();
      const { rows } = await pool.query<Record<string, unknown>>('SELECT * FROM model_usage_events');
      expect(rows).toEqual([expect.objectContaining({
        telemetry_visibility: 'companion_private',
        companion_id: COMPANION_ID,
        session_id: 'unknown',
        turn_id: 'unknown',
        request_id: 'unknown',
        channel_id: 'unknown',
        channel_type: 'unknown',
        call_type: 'background',
        charge_lane: 'background',
        runtime_lane_class: 'background_continuation',
        purpose: 'companion_private.background',
        origin_type: 'background',
        origin_stage: 'companion_private.background',
        service: 'decision',
        process: 'jev',
      })]);
      const recorded = JSON.stringify(rows);
      for (const sentinel of [SESSION_ID, TURN_ID, REQUEST_ID, 'private-sentinel', 'memory.rerank']) {
        expect(recorded).not.toContain(sentinel);
      }

      // Private or not, it counts against the daily Jev budget of its companion.
      const spend = await store.getModelBudgetSpend(Date.now(), {
        companionId: COMPANION_ID, attribution: JEV_DECISION_USAGE_ATTRIBUTION,
      });
      expect(spend).toMatchObject({ dailyEstimatedCostUsd: 0.000005, dailyUnknownCostAttempts: 0 });
    });
  }, INTEGRATION_TIMEOUT_MS);
});
