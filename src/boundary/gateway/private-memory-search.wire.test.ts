// A private memory search from its re-ranking to the Decisions API and back:
// the real decision runtime, gateway client, `llm.decide` method, audit trail
// and Jev decision service, each side with settings of its own. Only `fetch`
// is stubbed.

import { fromPartial } from '@total-typescript/shoehorn';
import { describe, expect, it, vi } from 'vitest';
import { createGatewayRemoteDecisionBackend } from '../../app/agent/decision/gateway-remote-backend.js';
import { applyDecisionRelevanceRerank } from '../../faculties/memory/retrieval/decision-routing.js';
import type { ScoredMemory } from '../../faculties/memory/retrieval/types.js';
import { createDecisionRuntime } from '../../primitives/llm/decision/decide.js';
import type { DecisionsFetch } from '../../primitives/llm/decision/jev-transport.js';
import { runWithRequestContext } from '../../primitives/llm/request-context.js';
import { logger } from '../../shared/logger.js';
import type { ModelUsageEventInput } from '../../shared/telemetry/model-usage.js';
import {
  createDefaultDecisionBackendSettings,
  type DecisionBackendSettings,
} from '../../system/config/decision-backend-config.js';
import { createGatewayJevDecisionService } from './jev-decision-service.js';
import { registerLlmDecideMethod } from './methods/llm-decide.js';
import { createGatewayRpcBoundary } from './rpc-boundary.test-support.js';
import { GatewayAuditTrail } from './server/audit-trail.js';

const COMPANION_ID = 'companion-a';
const RELEVANCE = { m0: 0.1, m1: 0.5, m2: 0.95 };
const CANDIDATES = ['a', 'b', 'c'].map((id, index) => fromPartial<ScoredMemory>({
  memory: { id, type: 'semantic', text: `memory-sentinel-${id}` },
  score: 1 - index / 10,
}));

function settings(privateMemorySearch: DecisionBackendSettings['privateMemorySearch']): DecisionBackendSettings {
  return {
    ...createDefaultDecisionBackendSettings(),
    sites: { 'memory.rerank': { mode: 'jev', enabled: true, topN: 3, latencyBudgetMs: 5_000, blendWeight: 0.5 } },
    ...(privateMemorySearch ? { privateMemorySearch } : {}),
  };
}

function connect(agent: DecisionBackendSettings, gateway: DecisionBackendSettings) {
  const usage: ModelUsageEventInput[] = [];
  const audit: unknown[] = [];
  const fetch = vi.fn<DecisionsFetch>(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      model: gateway.jev.model,
      answers: Object.fromEntries(Object.entries(RELEVANCE).map(([name, noul]) => [name, { type: 'noul', noul }])),
      usage: { input_tokens: 120, output_tokens: 8, cost: 0.000005 },
    }),
  }));
  const trail = new GatewayAuditTrail(fromPartial({
    options: {
      auditStore: {
        append: async (entry: unknown) => audit.push(entry),
        complete: async (_id: number, _durationMs: number, error?: string) => { audit.push({ error }); },
      },
    },
    runtimeHealthTracker: { recordMethodSuccess: vi.fn(), recordMethodFailure: vi.fn() },
  }));
  const { server, client } = createGatewayRpcBoundary();
  registerLlmDecideMethod(fromPartial({
    target: server,
    audited: trail.audited.bind(trail),
    authenticatedCompanionId: () => COMPANION_ID,
    jevDecisions: createGatewayJevDecisionService({
      config: {
        decisionBackend: gateway,
        openRouterApiBaseUrl: 'https://openrouter.test/api/v1',
        openRouterApiKeyRef: { kind: 'env', envName: 'OPENROUTER_API_KEY' },
        credentialVault: fromPartial({ resolveOptional: () => 'sk-or-test-key' }),
      },
      requireCompanionAttribution: true,
      usageRecorder: { recordUsageEvent: async event => { usage.push(event); } },
      fetch,
    }),
  }));
  const local = vi.fn(async () => { throw new Error('no language model answers a search'); });
  const decisions = createDecisionRuntime({
    local: { decide: local },
    jev: createGatewayRemoteDecisionBackend(client),
    resolveSettings: () => agent,
  });
  // The ids an ordinary turn of a reflection carries around its search.
  const search = () => runWithRequestContext({
    companionId: COMPANION_ID,
    sessionId: 'session-sentinel',
    turnId: 'turn-sentinel',
    requestId: 'request-sentinel',
    channelId: 'internal:reflection:sentinel',
    callType: 'background',
    purpose: 'memory.active_context.refresh',
  }, () => applyDecisionRelevanceRerank({
    decisions,
    contextText: 'turn-text-sentinel',
    channelId: 'internal:reflection:sentinel',
    companionId: COMPANION_ID,
    accessScope: 'companion_self_reflection',
    candidates: CANDIDATES,
  }));
  return { search, usage, audit, fetch, local };
}

describe('a private memory search over the gateway', () => {
  it('is ranked by Jev and leaves the operator its cost, no id and no text', async () => {
    const { search, usage, audit, fetch, local } = connect(settings('configured'), settings('configured'));
    const written = vi.spyOn(logger, 'write');
    const { ranked, trace } = await search();
    const records = JSON.stringify(written.mock.calls);
    written.mockRestore();

    expect(ranked?.map(({ memory }) => memory.id)).toEqual(['c', 'b', 'a']);
    expect(trace).toMatchObject({ outcome: 'applied', backend: 'jev' });
    expect(local).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    const { state } = JSON.parse(fetch.mock.calls[0]![1].body) as { state: Record<string, unknown> };
    expect(state).toMatchObject({ turn: 'turn-text-sentinel', memories: { m0: { text: 'memory-sentinel-a' } } });
    expect(fetch.mock.calls[0]![1].body).not.toMatch(/companion-a|session-sentinel|turn-sentinel|request-sentinel|internal:/u);

    const origin = {
      callType: 'background',
      purpose: 'companion_private.background',
      originType: 'background',
      originStage: 'companion_private.background',
    };
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ telemetryVisibility: 'companion_private', providerCostUsd: 0.000005 });
    expect(usage[0]!.attribution).toEqual({
      ...origin,
      companionId: COMPANION_ID,
      service: 'decision',
      process: 'jev',
      runtimeLaneClass: 'background_continuation',
    });
    expect(audit).toEqual([
      { method: 'llm.decide', decision: 'ALLOW', params: { ...origin, telemetryVisibility: 'companion_private' } },
      { error: undefined },
    ]);
    expect(`${JSON.stringify([usage, audit])}${records}`).not.toMatch(/sentinel|memory\.rerank/u);
  });

  it.each([undefined, 'local'] as const)('is refused by a gateway whose own setting is %s, whatever the agent says', async (own) => {
    const { search, usage, audit, fetch, local } = connect(settings('configured'), settings(own));
    const written = vi.spyOn(logger, 'write');
    await expect(search()).resolves.toMatchObject({ ranked: null, trace: { outcome: 'error', backend: 'jev' } });
    const records = JSON.stringify(written.mock.calls);
    written.mockRestore();

    expect(fetch).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
    expect(usage).toEqual([]);
    expect(audit).toContainEqual({ error: 'Remote decision refused: companion_private_call' });
    expect(`${JSON.stringify(audit)}${records}`).not.toMatch(/sentinel|memory\.rerank/u);
  });

  it('does not leave an agent whose own setting keeps it, whatever the gateway allows', async () => {
    const { search, audit, fetch, local } = connect(settings(undefined), settings('configured'));
    await expect(search()).resolves.toEqual({ ranked: null, trace: { outcome: 'skipped' } });
    expect(audit).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
  });
});
