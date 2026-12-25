// psfn-framework-d5e0p.26: a remote (Jev) decision is ledgered with the
// calling turn's charge lane, session, channel and turn ids, and none of them
// reach the Decisions API.
//
// Real components end to end: a real decision site (the extraction pre-gate)
// calls the real decision runtime, whose remote backend is the agent's gateway
// backend on a real GatewayClient. Its `llm.decide` request crosses a JSON-RPC
// round trip into the real gateway method and decoder, the real Jev decision
// service, and a real Postgres model-usage store. Only `fetch` is stubbed.

import { EventEmitter } from 'node:events';
import { JSONRPCServer } from 'json-rpc-2.0';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createGatewayRemoteDecisionBackend } from '../../app/agent/decision/gateway-remote-backend.js';
import { extractionPreGateSkips } from '../../faculties/memory/extraction/decision-pregate.js';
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
import { GatewayClient } from './client.js';
import { createGatewayJevDecisionService } from './jev-decision-service.js';
import { registerLlmDecideMethod } from './methods/llm-decide.js';
import type { GatewayMethodRuntime } from './methods/types.js';
import type { GatewayRpcSerializedTransportStats, NdjsonConnection } from './transport.js';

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

const EMPTY_STATS: GatewayRpcSerializedTransportStats = {
  frameCount: 0,
  serializedBytes: 0,
  rpcCallCount: 0,
  byMethod: {},
};

/** A GatewayClient whose every frame round-trips through JSON into a real JSONRPCServer. */
function connectClient(server: JSONRPCServer): GatewayClient {
  const emitter = new EventEmitter();
  const conn = {
    send(data: unknown): boolean {
      const request = JSON.parse(JSON.stringify(data)) as { method?: unknown };
      if (typeof request.method === 'string') {
        void server.receive(request as Parameters<typeof server.receive>[0]).then((response) => {
          if (response) emitter.emit('message', JSON.parse(JSON.stringify(response)));
        });
      }
      return true;
    },
    sendHeartbeat: () => true,
    onHeartbeat(): void {},
    onMessage(handler: (message: unknown) => void): void {
      emitter.on('message', handler);
    },
    on(): void {},
    destroy(): void {
      emitter.removeAllListeners();
    },
    get destroyed(): boolean {
      return false;
    },
    get serializedTransportStats(): GatewayRpcSerializedTransportStats {
      return EMPTY_STATS;
    },
  };
  return new GatewayClient(conn as unknown as NdjsonConnection, 1024);
}

function decisionSettings(): DecisionBackendSettings {
  const defaults = createDefaultDecisionBackendSettings();
  return {
    ...defaults,
    mode: 'jev',
    sites: { [SITE_ID]: { mode: 'jev', enabled: true, threshold: 0.8 } },
  };
}

describe('Jev decision usage attribution (d5e0p.26)', () => {
  it('ledgers a remote decision with the turn lane and ids and sends Jev only the state and questions', async () => {
    if (!harness) throw new Error('Postgres test harness is unavailable');
    const { databaseUrl } = await harness.createDatabase();
    const pool = createPostgresPool(databaseUrl, {
      applicationName: 'jev-decision-attribution',
      allowExitOnIdle: true,
      max: 1,
    });
    const settings = decisionSettings();
    const config = {
      decisionBackend: settings,
      openRouterApiBaseUrl: 'https://openrouter.test/api/v1',
      openRouterApiKeyRef: { source: 'env', envName: 'OPENROUTER_API_KEY' } as SubstrateConfig['openRouterApiKeyRef'],
      credentialVault: { resolveOptional: () => 'sk-or-test-key' } as unknown as SubstrateConfig['credentialVault'],
    };
    const sent: Array<{ url: string; init: Parameters<DecisionsFetch>[1] }> = [];
    const fetch = vi.fn<DecisionsFetch>(async (url, init) => {
      sent.push({ url, init });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          id: 'gen-dec-attribution',
          model: `${settings.jev.model}-20260917`,
          provider: 'TypeSafe',
          answers: { nothing_to_do: { type: 'noul', noul: 0.9 } },
          usage: { input_tokens: 120, output_tokens: 8, cost: 0.000005 },
        }),
      };
    });

    try {
      const store = new PostgresModelUsageStore(pool, { companionId: COMPANION_ID });
      const server = new JSONRPCServer();
      registerLlmDecideMethod({
        target: server,
        audited: (_name: string, handler: (params: unknown) => Promise<unknown>) => handler,
        authenticatedCompanionId: () => COMPANION_ID,
        jevDecisions: createGatewayJevDecisionService({
          config,
          requireCompanionAttribution: true,
          usageRecorder: store,
          fetch,
        }),
      } as unknown as GatewayMethodRuntime);
      const client = connectClient(server);
      const local = { decide: vi.fn(async () => { throw new Error('the local backend must not answer'); }) };
      const decisions = createDecisionRuntime({
        local,
        jev: createGatewayRemoteDecisionBackend(client),
        resolveSettings: () => settings,
      });
      const entries = [
        { role: 'user', content: 'hi there' },
        { role: 'assistant', content: 'hello!' },
      ] as Parameters<typeof extractionPreGateSkips>[0]['entries'];

      clearDiagnosticLogRingBufferForTests();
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
      client.destroy();

      expect(skipped).toBe(true);
      expect(local.decide).not.toHaveBeenCalled();

      // Jev received exactly the decision content, and no attribution.
      expect(sent).toHaveLength(1);
      const state = { messages: entries.map(entry => ({ role: entry.role, text: entry.content })) };
      const [{ url, init }] = sent;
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
      const unknownLaneWarnings = getRecentDiagnosticLogRecords()
        .filter(record => record.message.includes('unknown charge-lane'));
      expect(unknownLaneWarnings).toEqual([]);
    } finally {
      await pool.end();
    }
  }, INTEGRATION_TIMEOUT_MS);
});
