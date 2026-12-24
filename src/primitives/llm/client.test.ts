import { isRetryableError } from './retry.js';
import { createHash } from 'node:crypto';
import { fromAny } from '@total-typescript/shoehorn';
import { Type } from '@sinclair/typebox';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSONRPCClient, JSONRPCServer, JSONRPCServerAndClient } from 'json-rpc-2.0';
import type { Context } from '@earendil-works/pi-ai';
import type { AgentTool, AssistantMessage } from '../../boundary/pi-agent/index.js';
import type { CanonicalModelRegistry, CompletionPurpose, ModelRegistryEntry, ModelSlot } from '../../shared/contracts/runtime.js';
import {
  deriveChildIcpConversationCostCorrelation,
  type IcpConversationCorrelation,
} from '../../shared/contracts/icp-autonomy.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import {
  createEnvCredentialVault,
  envCredential,
} from '../../boundary/custody/credential-vault.js';
import { FallbackRunner } from './fallback.js';
import { ModelCallPreemptedError } from './model-call-gate.js';
import { createEligibilityGate, EligibilityDeniedError } from '../../system/capabilities/eligibility.js';
import { CapabilityRuntime } from '../../system/capabilities/runtime.js';
import { GatewayCapabilityTierResolver } from '../../boundary/gateway/capability-tier-resolver.js';
import type { ResolvedCompanionsFleetConfig } from '../../system/config/companions-config.js';

const mocks = vi.hoisted(() => ({
  getModel: vi.fn(),
  getModels: vi.fn(),
  getProviders: vi.fn(),
  completeSimple: vi.fn(),
  streamSimple: vi.fn(),
  getEnvApiKey: vi.fn(),
}));

vi.mock('@earendil-works/pi-ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@earendil-works/pi-ai')>()),
  getModel: mocks.getModel,
  getModels: mocks.getModels,
  getProviders: mocks.getProviders,
  completeSimple: mocks.completeSimple,
  streamSimple: mocks.streamSimple,
  getEnvApiKey: mocks.getEnvApiKey,
  createProvider: vi.fn(() => ({
    id: 'litellm',
    name: 'LiteLLM',
    getModels: mocks.getModels,
    streamSimple: mocks.streamSimple,
    completeSimple: mocks.completeSimple,
  })),
  envApiKeyAuth: vi.fn(() => ({ apiKey: { name: 'Test API key', resolve: vi.fn() } })),
}));

function createMockModels(): {
  getProviders: () => [];
  getModels: typeof mocks.getModels;
  getModel: typeof mocks.getModel;
  streamSimple: typeof mocks.streamSimple;
  completeSimple: typeof mocks.completeSimple;
  setProvider: () => void;
} {
  return {
    getProviders: () => [],
    getModels: mocks.getModels,
    getModel: mocks.getModel,
    streamSimple: mocks.streamSimple,
    completeSimple: mocks.completeSimple,
    setProvider: () => {},
  };
}

vi.mock('@earendil-works/pi-ai/providers/all', () => ({
  builtinModels: () => createMockModels(),
}));

vi.mock('@earendil-works/pi-ai/api/openai-completions.lazy', () => ({
  openAICompletionsApi: () => ({
    streamSimple: mocks.streamSimple,
    completeSimple: mocks.completeSimple,
  }),
}));

import {
  inferCallType,
  LegacyModelHintError,
  LLMClient,
  SensitiveImportRoutePolicyError,
} from './client.js';
import {
  createProviderResponseTerminatorFilter,
  stripProviderResponseTerminatorArtifact,
} from './client-response-helpers.js';
import { buildLLMWorkSpec, completeWithWorkSpec } from './work-spec.js';
import {
  CircuitOpenError,
  SlidingWindowCircuitBreaker,
} from '../../shared/resilience/circuit-breaker.js';
import { COMPANION_PRIVATE_BACKGROUND_TELEMETRY } from '../../shared/telemetry/model-usage.js';
import { createSubstrateStreamFn, resolveModel } from '../../core/agent/stream-adapter.js';
import { executeToolCallsWithScheduler } from '../../core/agent/tool-call-scheduler.js';
import type { WirableTool } from '../../core/agent/tool-wiring-validator.js';
import { GatewayClient } from '../../boundary/gateway/client.js';
import { registerLLMMethods } from '../../boundary/gateway/methods/llm.js';
import type { ModelUsageEventInput } from '../../shared/telemetry/model-usage.js';
import type { IcpConversationCostAccountingPort } from '../../shared/telemetry/model-usage.js';
import type { GatewayRpcConnection } from '../../boundary/gateway/transport.js';
import type { GatewayMethodRuntime } from '../../boundary/gateway/methods/types.js';
import { GatewayLLMRequestCancellation } from '../../boundary/gateway/llm-request-cancellation.js';
import {
  consumeActiveGatewayCapturedProviderCostEvidence,
  withGatewayLLMCostCapture,
} from '../../boundary/gateway/llm-cost-capture.js';
import type { ChargePolicyConfig } from '../../shared/contracts/charge-policy.js';
import { makeTestFatiguePolicyConfig } from '../../test-support/charge-policy.js';
import {
  resetRunChargeRollingWindowForTests,
  runWithChargeContext,
  runWithChargedSurface,
} from '../../shared/telemetry/run-charge.js';

function makeModelChargePolicy(): ChargePolicyConfig {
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
    icpCostBreaker: { enabled: false },
    fatigue: makeTestFatiguePolicyConfig(),
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return {
    promise,
    resolve,
    reject,
  };
}

function makeConfig(overrides: Partial<SubstrateConfig> = {}): SubstrateConfig {
  const dataDir = mkdtempSync(join(tmpdir(), 'psfn-llm-client-test-'));
  tempDirs.push(dataDir);
  const config: SubstrateConfig = {
    primaryModel: 'z-ai/glm-5',
    primaryProvider: 'openrouter',
    openRouterApiBaseUrl: 'http://litellm.test/v1',
    extractionModel: 'deepseek/deepseek-v3.2',
    extractionProvider: 'openrouter',
    primaryMaxTokens: 4096,
    extractionMaxTokens: 2048,
    discordToken: '',
    discordBotId: '',
    characterCardPath: '',
    dataDir,
    databasePath: join(dataDir, 'test.db'),
    extractionInterval: 5,
    maintenanceIntervalMs: 300_000,
    defaultContextWindow: 128_000,
    extractionThresholdPct: 30,
    compactionThresholdPct: 70,
    modelRoster: {
      chat: {
        model: 'z-ai/glm-5',
        provider: 'openrouter',
        maxTokens: 4096,
        contextWindow: 128_000,
      },
      background: {
        model: 'deepseek/deepseek-v3.2',
        provider: 'openrouter',
        maxTokens: 2048,
      },
    },
    ...overrides,
  };

  if (!config.modelRegistry) {
    config.modelRegistry = buildRegistryFromConfig(config);
  }

  return config;
}

const tempDirs: string[] = [];

// Mirrors client-prompt-cache's provider-facing affinity token: the mandatory
// companion scope, the canonical subject contact, the scope label and the
// inner (channel / request) id are length-prefixed, domain-separated and
// hashed before they reach provider adapters. Cross-companion / cross-contact
// tokens can never collide.
function providerCacheSessionId(
  companionId: string,
  inner: string,
  opts: { scope?: 'channel' | 'request'; contactId?: string } = {},
): string {
  const scope = opts.scope ?? 'channel';
  const contactId = opts.contactId ?? '';
  const material = [
    'psfnpc.v2',
    `companion:${companionId.length}:${companionId}`,
    `contact:${contactId.length}:${contactId}`,
    `scope:${scope}`,
    `inner:${inner.length}:${inner}`,
  ].join('\u0000');
  return `psfnpc-${createHash('sha256').update(material).digest('hex').slice(0, 24)}`;
}

afterEach(() => {
  resetRunChargeRollingWindowForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('LLMClient ICP conversation cost admission', () => {
  const correlation: IcpConversationCorrelation = {
    conversationId: '33333333-3333-4333-8333-333333333333',
    rootInitiationId: '44444444-4444-4444-8444-444444444444',
    initiatedByCompanionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    localCompanionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    peerCompanionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    peerContactId: 'contact-b',
    channelId: 'companion-dm:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    turnId: 'turn-1',
    messageId: 'message-1',
    requestId: 'request-1',
    chargeLane: 'companion_social',
    surface: 'companion_dm',
    costPurpose: 'conversation_turn',
    costOriginStage: 'reply',
    fatigueDecision: 'allow',
  };
  const policy = {
    enabled: true as const,
    warningThresholdUsd: 1,
    hardLimitUsd: 2,
    finalCloseoutReserveUsd: 1,
    pendingReservationStaleAfterMs: 60_000,
    includedCostPurposes: {
      conversation_turn: true,
      tool: true,
      summary: true,
      extraction: true,
      sidecar: true,
    },
  };

  function makeIcpConfig(): SubstrateConfig {
    const config = makeConfig({
      retryMaxAttempts: 0,
      retryBaseDelayMs: 0,
      openRouterApiBaseUrl: 'http://litellm.test/v1',
      chargePolicy: {
        ...makeModelChargePolicy(),
        icpCostBreaker: policy,
      },
    });
    for (const entry of config.modelRegistry?.models ?? []) {
      entry.cost = {
        inputPer1MUsd: 1,
        outputPer1MUsd: 2,
        currency: 'USD',
      };
    }
    return config;
  }

  function projection(projectedTotalCostUsd: number) {
    return {
      conversationId: correlation.conversationId,
      rootInitiationId: correlation.rootInitiationId,
      actualCostUsd: 0,
      pendingProjectedCostUsd: projectedTotalCostUsd,
      projectedTotalCostUsd,
      warningThresholdUsd: policy.warningThresholdUsd,
      hardLimitUsd: policy.hardLimitUsd,
      remainingToHardLimitUsd: Math.max(0, policy.hardLimitUsd - projectedTotalCostUsd),
      actualAttemptCount: 0,
      unknownCostAttemptCount: 0,
      pendingReservationCount: 1,
      staleReservationCount: 0,
      settledReservationCount: 0,
      attributedCompanionCount: 1,
      enforcementState: projectedTotalCostUsd > policy.warningThresholdUsd
        ? 'warning' as const
        : 'normal' as const,
    };
  }

  beforeEach(() => {
    mocks.getModel.mockReset();
    mocks.getModels.mockReset();
    mocks.getProviders.mockReset();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.getEnvApiKey.mockReset();
    mocks.getModel.mockImplementation((provider: string, modelId: string) => ({
      id: `${provider}:${modelId}`,
      provider,
      name: modelId,
      api: 'openai-completions',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    }));
    mocks.getProviders.mockReturnValue(['openrouter']);
    mocks.getModels.mockReturnValue([]);
    mocks.getEnvApiKey.mockReturnValue(undefined);
  });

  it('reserves each physical attempt before provider I/O and settles with canonical ICP metadata', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const onDecision = vi.fn();
    const reserveIcpConversationCost = vi.fn<
      IcpConversationCostAccountingPort['reserveIcpConversationCost']
    >(async input => {
      expect(mocks.streamSimple).not.toHaveBeenCalled();
      return {
        allowed: true,
        replayed: false,
        reason: 'below_warning',
        projectedRequestCostUsd: input.projectedCostUsd,
        projection: projection(input.projectedCostUsd),
      };
    });
    const accounting: IcpConversationCostAccountingPort = {
      reserveIcpConversationCost,
      getIcpConversationCostProjection: vi.fn(async () => projection(0)),
    };
    const client = new LLMClient(makeIcpConfig(), {
      usageRecorder,
      icpConversationCostAccounting: accounting,
      onIcpConversationCostDecision: onDecision,
    });
    mocks.streamSimple.mockImplementation(async function* () {
      yield {
        type: 'done',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12 },
          content: [{ type: 'text', text: 'ok' }],
        },
        reason: 'stop',
      };
    });

    await expect(client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Continue' }],
      accounting: {
        logicalCallId: 'logical-icp-1',
        attempt: 7,
        retryOwner: 'caller',
      },
      correlation: {
        callType: 'chat',
        purpose: 'chat',
        icpCorrelation: correlation,
      },
    })).resolves.toMatchObject({ content: 'ok' });

    expect(reserveIcpConversationCost).toHaveBeenCalledWith(expect.objectContaining({
      logicalCallId: 'logical-icp-1',
      attempt: 7,
      correlation,
      policy,
      projectedCostUsd: expect.any(Number),
    }));
    expect(onDecision).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'reserved',
      logicalCallId: 'logical-icp-1',
      attempt: 7,
    }));
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      logicalCallId: 'logical-icp-1',
      attempt: 7,
      attribution: expect.objectContaining({
        companionId: correlation.localCompanionId,
        conversationId: correlation.conversationId,
        rootInitiationId: correlation.rootInitiationId,
      }),
      metadata: expect.objectContaining({
        icpCost: {
          purpose: correlation.costPurpose,
          originStage: correlation.costOriginStage,
          fatigueDecision: correlation.fatigueDecision,
        },
      }),
    }));
  });

  it('does not let pi-ai\'s calculated zero cost override canonical model pricing (lomm1)', async () => {
    const config = makeIcpConfig();
    const primary = config.modelRegistry?.models.find(
      entry => entry.identity.model === 'z-ai/glm-5',
    );
    if (!primary) throw new Error('Expected the primary test model');
    primary.identity.source.baseUrl = 'http://loopback.test/v1';
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const accounting: IcpConversationCostAccountingPort = {
      reserveIcpConversationCost: vi.fn(async input => ({
        allowed: true,
        replayed: false,
        reason: 'below_warning',
        projectedRequestCostUsd: input.projectedCostUsd,
        projection: projection(input.projectedCostUsd),
      })),
      getIcpConversationCostProjection: vi.fn(async () => projection(0)),
    };
    const client = new LLMClient(config, {
      usageRecorder,
      icpConversationCostAccounting: accounting,
    });
    mocks.streamSimple.mockImplementation(async function* () {
      yield {
        type: 'done',
        message: {
          model: 'z-ai/glm-5',
          usage: {
            input: 10,
            output: 2,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 12,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          content: [{ type: 'text', text: 'ok' }],
        },
        reason: 'stop',
      };
    });

    await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Continue' }],
      correlation: { callType: 'chat', icpCorrelation: correlation },
    });

    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      providerCost: {},
      estimatedCost: expect.objectContaining({ total: 0.000014 }),
      effectiveCost: expect.objectContaining({ total: 0.000014 }),
      costSource: 'estimate',
    }));
  });

  it('suppresses provider I/O when the canonical hard breaker denies the attempt', async () => {
    const reserveIcpConversationCost = vi.fn<
      IcpConversationCostAccountingPort['reserveIcpConversationCost']
    >(async input => ({
      allowed: false,
      replayed: false,
      reason: 'hard_limit_exceeded',
      projectedRequestCostUsd: input.projectedCostUsd,
      projection: {
        ...projection(2),
        enforcementState: 'hard_stop',
      },
    }));
    const client = new LLMClient(makeIcpConfig(), {
      icpConversationCostAccounting: {
        reserveIcpConversationCost,
        getIcpConversationCostProjection: vi.fn(async () => projection(2)),
      },
    });

    await expect(client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Continue' }],
      correlation: {
        callType: 'chat',
        purpose: 'chat',
        icpCorrelation: correlation,
      },
    })).rejects.toMatchObject({
      code: 'icp_conversation_cost_blocked',
      event: { reason: 'hard_limit_exceeded' },
    });
    expect(mocks.streamSimple).not.toHaveBeenCalled();
  });

  it.each<{
    costPurpose: IcpConversationCorrelation['costPurpose'];
    costOriginStage: IcpConversationCorrelation['costOriginStage'];
    completionPurpose: CompletionPurpose;
  }>([
    { costPurpose: 'summary', costOriginStage: 'post_turn', completionPurpose: 'summary' },
    { costPurpose: 'extraction', costOriginStage: 'post_turn', completionPurpose: 'extraction' },
    { costPurpose: 'sidecar', costOriginStage: 'post_turn', completionPurpose: 'background' },
    { costPurpose: 'tool', costOriginStage: 'reply', completionPurpose: 'reasoning' },
  ])('reserves and hard-suppresses $costPurpose descendants in the parent conversation', async ({
    costPurpose,
    costOriginStage,
    completionPurpose,
  }) => {
    const child = deriveChildIcpConversationCostCorrelation(correlation, {
      requestId: `${correlation.requestId}:${costPurpose}`,
      costPurpose,
      costOriginStage,
    });
    const reserveIcpConversationCost = vi.fn<
      IcpConversationCostAccountingPort['reserveIcpConversationCost']
    >(async input => ({
      allowed: false,
      replayed: false,
      reason: 'hard_limit_exceeded',
      projectedRequestCostUsd: input.projectedCostUsd,
      projection: {
        ...projection(2),
        enforcementState: 'hard_stop',
      },
    }));
    const client = new LLMClient(makeIcpConfig(), {
      icpConversationCostAccounting: {
        reserveIcpConversationCost,
        getIcpConversationCostProjection: vi.fn(async () => projection(2)),
      },
    });

    await expect(client.complete({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Run descendant work' }],
      correlation: {
        requestId: child.requestId,
        turnId: child.turnId,
        channelId: child.channelId,
        callType: costPurpose === 'tool' ? 'tool' : 'background',
        originType: costPurpose === 'tool' ? 'tool' : 'background',
        originStage: `test.${costPurpose}`,
        icpCorrelation: child,
      },
    }, completionPurpose, { disableRetry: true })).rejects.toMatchObject({
      code: 'icp_conversation_cost_blocked',
      event: { reason: 'hard_limit_exceeded' },
    });

    expect(reserveIcpConversationCost).toHaveBeenCalledWith(expect.objectContaining({
      correlation: expect.objectContaining({
        conversationId: correlation.conversationId,
        rootInitiationId: correlation.rootInitiationId,
        localCompanionId: correlation.localCompanionId,
        peerCompanionId: correlation.peerCompanionId,
        peerContactId: correlation.peerContactId,
        requestId: child.requestId,
        costPurpose,
        costOriginStage,
      }),
    }));
    expect(mocks.completeSimple).not.toHaveBeenCalled();
  });

  it('includes cache-write exposure in near-hard admission before completion provider I/O', async () => {
    const config = makeIcpConfig();
    if (!config.modelRegistry) throw new Error('test model registry missing');
    config.modelRegistry.promptCaching = {
      enabled: true,
      retention: 'short',
      scope: 'channel',
    };
    for (const entry of config.modelRegistry.models) {
      entry.cost = {
        inputPer1MUsd: 0,
        outputPer1MUsd: 0,
        cacheReadPer1MUsd: 0,
        cacheWritePer1MUsd: 1_000,
        currency: 'USD',
      };
    }
    const child = deriveChildIcpConversationCostCorrelation(correlation, {
      requestId: `${correlation.requestId}:cache-write-summary`,
      costPurpose: 'summary',
      costOriginStage: 'post_turn',
    });
    const reserveIcpConversationCost = vi.fn<
      IcpConversationCostAccountingPort['reserveIcpConversationCost']
    >(async input => ({
      allowed: false,
      replayed: false,
      reason: 'hard_limit_exceeded',
      projectedRequestCostUsd: input.projectedCostUsd,
      projection: {
        ...projection(2),
        enforcementState: 'hard_stop',
      },
    }));
    const client = new LLMClient(config, {
      icpConversationCostAccounting: {
        reserveIcpConversationCost,
        getIcpConversationCostProjection: vi.fn(async () => projection(2)),
      },
    });

    await expect(client.complete({
      systemPrompt: 'Cacheable system prompt',
      messages: [{ role: 'user', content: 'Summarize this near-hard conversation' }],
      correlation: {
        requestId: child.requestId,
        turnId: child.turnId,
        channelId: child.channelId,
        callType: 'summary',
        originType: 'summary',
        originStage: 'test.cache-write-summary',
        icpCorrelation: child,
      },
    }, 'summary', { disableRetry: true })).rejects.toMatchObject({
      code: 'icp_conversation_cost_blocked',
      event: { reason: 'hard_limit_exceeded' },
    });

    expect(reserveIcpConversationCost).toHaveBeenCalledWith(expect.objectContaining({
      projectedCostUsd: expect.any(Number),
      correlation: child,
    }));
    expect(reserveIcpConversationCost.mock.calls[0]?.[0].projectedCostUsd).toBeGreaterThan(0);
    expect(mocks.completeSimple).not.toHaveBeenCalled();
  });
});

function buildRegistryFromConfig(config: SubstrateConfig): CanonicalModelRegistry {
  const chat = config.modelRoster.chat ?? {
    model: config.primaryModel,
    provider: config.primaryProvider,
    maxTokens: config.primaryMaxTokens,
    contextWindow: config.defaultContextWindow,
  };
  const background = config.modelRoster.background ?? {
    model: config.extractionModel,
    provider: config.extractionProvider,
    maxTokens: config.extractionMaxTokens,
    contextWindow: config.defaultContextWindow,
  };
  const reasoning = config.modelRoster.reasoning ?? chat;
  const longContext = config.modelRoster.longContext ?? config.modelRoster.context ?? chat;
  const extraction: ModelSlot = {
    model: config.extractionModel,
    provider: config.extractionProvider,
    maxTokens: config.extractionMaxTokens,
    contextWindow: config.defaultContextWindow,
  };

  const createEntry = (
    id: string,
    rank: number,
    slot: ModelSlot,
    purposes: ModelRegistryEntry['purposes'],
  ): ModelRegistryEntry => ({
    id,
    rank,
    identity: {
      provider: slot.provider,
      model: slot.model,
      source: { type: slot.provider },
    },
    purposes,
    capabilities: {
      maxOutputTokens: slot.maxTokens,
      ...(slot.contextWindow !== undefined ? { contextWindow: slot.contextWindow } : {}),
    },
    tuning: {
      maxOutputTokens: slot.maxTokens,
      ...(slot.contextWindow !== undefined ? { contextWindow: slot.contextWindow } : {}),
    },
  });

  return {
    schemaVersion: 1,
    models: [
      createEntry('chat', 10, chat, [
        { purpose: 'chat', primary: true },
        { purpose: 'summary', primary: true },
        { purpose: 'moa', primary: true },
      ]),
      createEntry('background', 20, background, [
        { purpose: 'background', primary: true },
      ]),
      createEntry('extraction', 30, extraction, [
        { purpose: 'memory', primary: true },
        { purpose: 'extraction', primary: true },
        { purpose: 'import_processing', primary: true },
      ]),
      createEntry('reasoning', 40, reasoning, [
        { purpose: 'reasoning', primary: true },
      ]),
      createEntry('long-context', 50, longContext, [
        { purpose: 'longContext', primary: true },
      ]),
      createEntry('vision', 60, chat, [
        { purpose: 'vision', primary: true },
      ]),
    ],
  };
}

describe('LLMClient import-processing routing policy', () => {
  beforeEach(() => {
    mocks.getModel.mockReset();
    mocks.getModels.mockReset();
    mocks.getProviders.mockReset();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.getEnvApiKey.mockReset();

    mocks.getModel.mockImplementation((provider: string, modelId: string) => ({
      id: `${provider}:${modelId}`,
      provider,
      name: modelId,
      api: 'openai-completions',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    }));
    mocks.getProviders.mockReturnValue(['openrouter']);
    mocks.getModels.mockImplementation(() => [
      {
        id: 'z-ai/glm-5',
        provider: 'openrouter',
        name: 'z-ai/glm-5',
        api: 'openai-completions',
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 16384,
      },
      {
        id: 'deepseek/deepseek-v3.2',
        provider: 'openrouter',
        name: 'deepseek/deepseek-v3.2',
        api: 'openai-completions',
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 8192,
      },
    ]);
    mocks.getEnvApiKey.mockReturnValue(undefined);
  });

  it('throws an auditable strict-policy error when import route is not OpenRouter ZDR', async () => {
    const config = makeConfig({
      importProcessingRouteMode: 'background',
      importProcessingStrictPolicy: true,
    });
    const client = new LLMClient(config);

    await expect(client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Process import batch' }],
      },
      'import_processing',
      { disableRetry: true },
    )).rejects.toBeInstanceOf(SensitiveImportRoutePolicyError);

    expect(mocks.completeSimple).not.toHaveBeenCalled();
  });

  it('passes OpenRouter ZDR and provider order options for import-processing requests', async () => {
    const config = makeConfig({
      importProcessingRouteMode: 'openrouter_zdr',
      openRouterProviderOrder: ['parasail', 'openai'],
    });
    const client = new LLMClient(config);

    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      model: 'openrouter:background/model',
      usage: { input: 11, output: 7 },
      stopReason: 'stop',
    });

    const response = await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Process import batch' }],
      },
      'import_processing',
      { disableRetry: true },
    );

    expect(response.content).toBe('ok');
    expect(mocks.completeSimple).toHaveBeenCalledTimes(1);

    const requestOptions = mocks.completeSimple.mock.calls[0][2] as Record<string, unknown>;
    expect(requestOptions.maxTokens).toBe(2048);
    expect(requestOptions.zdr).toBe(true);
    expect(requestOptions.provider).toEqual({ order: ['parasail', 'openai'] });
  });

  it('keeps local import-processing endpoint routes distinct from LiteLLM proxy routing', async () => {
    const previousApiKey = process.env.IMPORT_PROCESSING_LOCAL_API_KEY;
    process.env.IMPORT_PROCESSING_LOCAL_API_KEY = 'local-endpoint-key';

    try {
      const config = makeConfig({
        importProcessingRouteMode: 'local_endpoint',
        importProcessingLocalEndpointUrl: 'http://localhost:11434/v1',
        importProcessingLocalModel: 'qwen2.5-coder:14b',
      });
      const client = new LLMClient(config, {
      });

      mocks.completeSimple.mockResolvedValue({
        content: [{ type: 'text', text: 'ok' }],
        model: 'qwen2.5-coder:14b',
        usage: { input: 11, output: 7 },
        stopReason: 'stop',
      });

      const response = await client.complete(
        {
          systemPrompt: 'System',
          messages: [{ role: 'user', content: 'Process import batch locally' }],
        },
        'import_processing',
        { disableRetry: true },
      );

      expect(response.content).toBe('ok');
      expect(mocks.completeSimple).toHaveBeenCalledTimes(1);

      const model = mocks.completeSimple.mock.calls[0][0] as {
        baseUrl: string;
        provider: string;
        name: string;
      };
      const requestOptions = mocks.completeSimple.mock.calls[0][2] as { apiKey: string };

      expect(model.baseUrl).toBe('http://localhost:11434/v1');
      expect(model.provider).toBe('local_endpoint');
      expect(model.name).toBe('qwen2.5-coder:14b (via local endpoint)');
      expect(requestOptions.apiKey).toBe('local-endpoint-key');
    } finally {
      if (previousApiKey === undefined) {
        delete process.env.IMPORT_PROCESSING_LOCAL_API_KEY;
      } else {
        process.env.IMPORT_PROCESSING_LOCAL_API_KEY = previousApiKey;
      }
    }
  });
});

describe('LLMClient provider observability', () => {
  const makeKimiConfig = () => {
    const config = makeConfig({
      primaryModel: 'moonshotai/kimi-k3',
      primaryProvider: 'openrouter',
      openRouterApiBaseUrl: 'http://litellm.test/v1',
      modelRoster: {
        chat: {
          model: 'moonshotai/kimi-k3',
          provider: 'openrouter',
          maxTokens: 8192,
          contextWindow: 262_144,
        },
        background: {
          model: 'deepseek/deepseek-v3.2',
          provider: 'openrouter',
          maxTokens: 2048,
        },
      },
    });
    config.modelRegistry = buildRegistryFromConfig(config);
    return config;
  };

  beforeEach(() => {
    mocks.getModel.mockReset();
    mocks.getModels.mockReset();
    mocks.getProviders.mockReset();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.getEnvApiKey.mockReset();

    mocks.getModel.mockImplementation((provider: string, modelId: string) => ({
      id: modelId,
      provider,
      name: modelId,
      api: 'openai-completions',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
      reasoning: true,
    }));
    mocks.getProviders.mockReturnValue(['openrouter']);
    mocks.getModels.mockImplementation((provider: string) => [
      {
        id: 'z-ai/glm-5',
        provider,
        name: 'z-ai/glm-5',
        api: 'openai-completions',
        baseUrl: 'https://openrouter.ai/api/v1',
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 8192,
        reasoning: true,
      },
    ]);
    mocks.getEnvApiKey.mockReturnValue(undefined);
  });

  it('removes the recorded kimi-k3 end-message token from API-streamed and Discord-shared final text', async () => {
    const client = new LLMClient(makeKimiConfig(), {
    });
    const recordedDeltas = [
      'A grounded reply.',
      '<|end_',
      'message|>',
    ];
    const recordedContent = recordedDeltas.join('');
    mocks.streamSimple.mockImplementation(async function* recordedKimiStream() {
      for (const delta of recordedDeltas) {
        yield { type: 'text_delta', delta };
      }
      yield {
        type: 'done',
        reason: 'stop',
        message: {
          model: 'openrouter/moonshotai/kimi-k3',
          usage: { input: 8, output: 4 },
          content: [{ type: 'text', text: recordedContent }],
        },
      };
    });

    const streamedVisibleText: string[] = [];
    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Reply normally' }],
    }, {
      onText: delta => streamedVisibleText.push(delta),
    });

    // API streaming consumes onText; Discord and non-streaming API replies use
    // the final response content. Both public views must share the same clean
    // provider-boundary result even when the terminator spans wire deltas.
    expect(streamedVisibleText.join('')).toBe('A grounded reply.');
    expect(response.content).toBe('A grounded reply.');

    mocks.completeSimple.mockResolvedValue({
      model: 'openrouter/moonshotai/kimi-k3',
      usage: { input: 8, output: 4 },
      content: [{ type: 'text', text: recordedContent }],
      stopReason: 'stop',
    });
    const nonStreamingResponse = await client.complete({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Reply normally' }],
      modelHint: {
        model: 'moonshotai/kimi-k3',
        provider: 'openrouter',
        pin: true,
      },
    }, 'reasoning', { disableRetry: true });

    expect(nonStreamingResponse.content).toBe('A grounded reply.');
  });

  it.each([
    {
      caseName: 'a complete exact terminal marker',
      deltas: ['A grounded reply.', '<|end_', 'message|>'],
      expected: 'A grounded reply.',
    },
    {
      caseName: 'a partial terminal-marker prefix',
      deltas: ['A grounded reply.', '<|end_'],
      expected: 'A grounded reply.<|end_',
    },
  ])('reconciles $caseName when a kimi-k3 stream ends without a done frame', async ({ deltas, expected }) => {
    const client = new LLMClient(makeKimiConfig(), {
    });
    mocks.streamSimple.mockImplementation(async function* kimiStreamWithoutDone() {
      for (const delta of deltas) {
        yield { type: 'text_delta', delta };
      }
    });

    const streamedVisibleText: string[] = [];
    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Reply normally' }],
    }, {
      onText: delta => streamedVisibleText.push(delta),
    });

    expect(streamedVisibleText.join('')).toBe(expected);
    expect(response.content).toBe(expected);
    expect(response.stopReason).toBe('unknown');
  });

  it('does not deliver a withheld kimi-k3 tail when the stream fails (p3of8)', async () => {
    const client = new LLMClient(makeKimiConfig(), {});
    mocks.streamSimple.mockImplementation(async function* kimiStreamThatFails() {
      yield { type: 'text_delta', delta: '<|end_' };
      yield { type: 'error', reason: 'error', error: { errorMessage: 'terminated' } };
    });
    const streamedVisibleText: string[] = [];
    const failure = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Reply normally' }],
    }, {
      onText: delta => streamedVisibleText.push(delta),
    }).then(() => null, (error: unknown) => error as Error);

    expect(failure?.message).toContain('terminated');
    // Nothing was shown, so the failure must stay retryable for fallback.
    expect(streamedVisibleText).toEqual([]);
    expect(isRetryableError(failure!, ['terminated'])).toBe(true);
  });

  it('preserves end-message-looking text outside the proven kimi-k3 terminal position', () => {
    const filter = createProviderResponseTerminatorFilter({ model: 'moonshotai/kimi-k3' });

    expect(filter.push('The literal <|end_message|>')).toBe('The literal ');
    expect(filter.push(' belongs in this explanation.')).toBe('<|end_message|> belongs in this explanation.');
    expect(filter.finish()).toBe('');
    expect(stripProviderResponseTerminatorArtifact(
      'A non-Kimi reply.<|end_message|>',
      { model: 'z-ai/glm-5.2' },
    )).toBe('A non-Kimi reply.<|end_message|>');
  });

  it('attaches provider observability and reasoning to streaming responses', async () => {
    const client = new LLMClient(makeConfig({ openRouterApiBaseUrl: undefined }));
    const onFirstOutput = vi.fn();
    mocks.streamSimple.mockImplementation(async function* () {
      yield { type: 'thinking_delta', delta: 'trace' };
      yield { type: 'text_delta', delta: 'hello' };
      yield {
        type: 'done',
        reason: 'stop',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 11, output: 7 },
          content: [{ type: 'text', text: 'hello' }],
        },
      };
    });

    const response = await client.stream({
      systemPrompt: 'System prompt',
      messages: [{ role: 'user', content: 'Hi' }],
    }, { onFirstOutput });

    expect(response.reasoning).toBe('trace');
    expect(response.providerObservability).toMatchObject({
      routeKind: 'registered_model',
      requestedProvider: 'openrouter',
      backendApi: 'openai-completions',
      systemRole: {
        transport: 'openai_system',
      },
      providerWireMessages: [
        { role: 'system', source: 'system_prompt', content: 'System prompt' },
        { role: 'user', source: 'message', content: 'Hi' },
      ],
    });
    expect(onFirstOutput).toHaveBeenCalledTimes(1);
    expect(onFirstOutput).toHaveBeenCalledWith({
      kind: 'thinking',
      monotonicAtMs: expect.any(Number),
      timestampMs: expect.any(Number),
    });
  });

  it('records toolcall_start before delayed arguments and ignores later output events', async () => {
    const client = new LLMClient(makeConfig());
    const onFirstOutput = vi.fn();
    let nowMs = 1_000;
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const partial = {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'call-1',
          name: 'memory_lookup',
          arguments: {},
        },
      ],
    };
    mocks.streamSimple.mockImplementation(async function* () {
      nowMs = 2_000;
      yield { type: 'toolcall_start', contentIndex: 0, partial };
      nowMs = 9_000;
      yield { type: 'toolcall_start', contentIndex: 0, partial };
      yield {
        type: 'toolcall_delta',
        contentIndex: 0,
        delta: '{"query":"hello"}',
        partial,
      };
      yield {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: {
          type: 'toolCall',
          id: 'call-1',
          name: 'memory_lookup',
          arguments: { query: 'hello' },
        },
        partial,
      };
      yield { type: 'text_delta', contentIndex: 1, delta: 'after tool', partial };
      yield { type: 'thinking_delta', contentIndex: 2, delta: 'after text', partial };
      yield {
        type: 'done',
        reason: 'toolUse',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 11, output: 7 },
          content: [
            {
              type: 'toolCall',
              id: 'call-1',
              name: 'memory_lookup',
              arguments: { query: 'hello' },
            },
            { type: 'text', text: 'after tool' },
            { type: 'thinking', thinking: 'after text' },
          ],
        },
      };
    });

    try {
      await client.stream({
        systemPrompt: 'System prompt',
        messages: [{ role: 'user', content: 'Look it up' }],
      }, { onFirstOutput });

      expect(onFirstOutput).toHaveBeenCalledTimes(1);
      expect(onFirstOutput).toHaveBeenCalledWith({
        kind: 'tool',
        monotonicAtMs: expect.any(Number),
        timestampMs: 2_000,
      });
    } finally {
      dateNow.mockRestore();
    }
  });

  it('records toolcall_start when a tool finishes with empty arguments', async () => {
    const client = new LLMClient(makeConfig());
    const onFirstOutput = vi.fn();
    const partial = {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'call-empty',
          name: 'memory_list',
          arguments: {},
        },
      ],
    };
    mocks.streamSimple.mockImplementation(async function* () {
      yield { type: 'toolcall_start', contentIndex: 0, partial };
      yield {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: {
          type: 'toolCall',
          id: 'call-empty',
          name: 'memory_list',
          arguments: {},
        },
        partial,
      };
      yield {
        type: 'done',
        reason: 'toolUse',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 11, output: 1 },
          content: [
            {
              type: 'toolCall',
              id: 'call-empty',
              name: 'memory_list',
              arguments: {},
            },
          ],
        },
      };
    });

    await client.stream({
      systemPrompt: 'System prompt',
      messages: [{ role: 'user', content: 'List memories' }],
    }, { onFirstOutput });

    expect(onFirstOutput).toHaveBeenCalledTimes(1);
    expect(onFirstOutput).toHaveBeenCalledWith({
      kind: 'tool',
      monotonicAtMs: expect.any(Number),
      timestampMs: expect.any(Number),
    });
  });

  it('waits for a later tool identity when toolcall_start contains a placeholder', async () => {
    const client = new LLMClient(makeConfig());
    const onFirstOutput = vi.fn();
    let nowMs = 1_000;
    const dateNow = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const toolBlock = {
      type: 'toolCall',
      id: '',
      name: '',
      arguments: {},
    };
    const partial = { role: 'assistant', content: [toolBlock] };
    mocks.streamSimple.mockImplementation(async function* () {
      nowMs = 2_000;
      yield { type: 'toolcall_start', contentIndex: 0, partial };

      nowMs = 6_000;
      toolBlock.id = 'call-late';
      toolBlock.name = 'memory_lookup';
      yield { type: 'toolcall_delta', contentIndex: 0, delta: '', partial };

      nowMs = 9_000;
      yield {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: toolBlock,
        partial,
      };
      yield {
        type: 'done',
        reason: 'toolUse',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 11, output: 1 },
          content: [toolBlock],
        },
      };
    });

    try {
      await client.stream({
        systemPrompt: 'System prompt',
        messages: [{ role: 'user', content: 'Look it up' }],
      }, { onFirstOutput });

      expect(onFirstOutput).toHaveBeenCalledTimes(1);
      expect(onFirstOutput).toHaveBeenCalledWith({
        kind: 'tool',
        monotonicAtMs: expect.any(Number),
        timestampMs: 6_000,
      });
    } finally {
      dateNow.mockRestore();
    }
  });

  it('ignores a toolcall placeholder that never exposes a valid identity', async () => {
    const client = new LLMClient(makeConfig());
    const onFirstOutput = vi.fn();
    const partial = {
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: '',
          name: '',
          arguments: {},
        },
      ],
    };
    mocks.streamSimple.mockImplementation(async function* () {
      yield { type: 'toolcall_start', contentIndex: 0, partial };
      yield { type: 'toolcall_delta', contentIndex: 0, delta: '', partial };
      yield {
        type: 'done',
        reason: 'stop',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 11, output: 1 },
          content: [{ type: 'text', text: 'terminal content' }],
        },
      };
    });

    const response = await client.stream({
      systemPrompt: 'System prompt',
      messages: [{ role: 'user', content: 'Hi' }],
    }, { onFirstOutput });

    expect(response.content).toBe('terminal content');
    expect(onFirstOutput).not.toHaveBeenCalled();
  });

  it('does not fabricate first output from a terminal-only completion event', async () => {
    const client = new LLMClient(makeConfig());
    const onFirstOutput = vi.fn();
    mocks.streamSimple.mockImplementation(async function* () {
      yield {
        type: 'done',
        reason: 'stop',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 11, output: 7 },
          content: [{ type: 'text', text: 'terminal content' }],
        },
      };
    });

    const response = await client.stream({
      systemPrompt: 'System prompt',
      messages: [{ role: 'user', content: 'Hi' }],
    }, { onFirstOutput });

    expect(response.content).toBe('terminal content');
    expect(onFirstOutput).not.toHaveBeenCalled();
  });

  it('attaches provider observability and reasoning to completion responses', async () => {
    const client = new LLMClient(makeConfig({ openRouterApiBaseUrl: undefined }));
    mocks.completeSimple.mockResolvedValue({
      model: 'z-ai/glm-5',
      usage: { input: 13, output: 5 },
      stopReason: 'stop',
      content: [
        { type: 'thinking', thinking: 'chain' },
        { type: 'text', text: 'done' },
      ],
    });

    const response = await client.complete({
      systemPrompt: 'System prompt',
      messages: [{ role: 'user', content: 'Hi' }],
    }, 'summary', { disableRetry: true });

    expect(response.reasoning).toBe('chain');
    expect(response.providerObservability).toMatchObject({
      routeKind: 'registered_model',
      requestedProvider: 'openrouter',
      backendApi: 'openai-completions',
      systemRole: {
        transport: 'openai_system',
      },
      providerWireMessages: [
        { role: 'system', source: 'system_prompt', content: 'System prompt' },
        { role: 'user', source: 'message', content: 'Hi' },
      ],
    });
  });

  it('moves system context into provider system prompt observability instead of chat history', async () => {
    const client = new LLMClient(makeConfig({ openRouterApiBaseUrl: undefined }));
    mocks.completeSimple.mockResolvedValue({
      model: 'z-ai/glm-5',
      usage: { input: 9, output: 4 },
      stopReason: 'stop',
      content: [{ type: 'text', text: 'done' }],
    });

    const response = await client.complete({
      systemPrompt: 'System prompt',
      messages: [
        { role: 'user', content: 'Hi' },
        { role: 'system', content: '[SYSTEM: Quiet Planner] Queue a private follow-up reminder.' },
        { role: 'assistant', content: 'I can keep that in mind.' },
      ],
    }, 'summary', { disableRetry: true });

    expect(response.providerObservability).toMatchObject({
      providerWireMessages: [
        {
          role: 'system',
          source: 'system_prompt',
          content: [
            'System prompt',
            '<session_context>',
            '[SYSTEM: Quiet Planner] Queue a private follow-up reminder.',
            '</session_context>',
          ].join('\n\n'),
        },
        { role: 'user', source: 'message', content: 'Hi' },
        { role: 'assistant', source: 'message', content: expect.stringContaining('I can keep that in mind.') },
      ],
    });
    expect(response.providerObservability?.providerWireMessages.some(message => message.role === 'assistant'
      && message.content.includes('Queue a private follow-up reminder.'))).toBe(false);
  });

  it('preserves structured assistant and tool-result history when streaming through the transport path', async () => {
    const client = new LLMClient(makeConfig());
    mocks.streamSimple.mockImplementation(async function* () {
      yield {
        type: 'done',
        reason: 'stop',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 17, output: 9 },
          content: [{ type: 'text', text: 'continued' }],
        },
      };
    });

    await client.stream({
      systemPrompt: 'System prompt',
      messages: [
        fromAny({
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'trace' },
            { type: 'text', text: 'hello' },
          ],
          api: 'openai-completions',
          provider: 'openrouter',
          model: 'openrouter/moonshotai/kimi-k2.5',
          usage: {
            input: 11,
            output: 7,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 18,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop',
          timestamp: 1000,
        }),
        fromAny({
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'lookup',
          content: [{ type: 'text', text: 'done' }],
          isError: false,
          timestamp: 1001,
        }),
        fromAny({ role: 'user', content: 'continue' }),
      ],
    });

    const piContext = mocks.streamSimple.mock.calls[0]?.[1] as { messages: any[] };
    expect(piContext.messages[0]).toMatchObject({
      role: 'assistant',
      content: [
        {
          type: 'thinking',
          thinking: 'trace',
        },
        {
          type: 'text',
          text: 'hello',
        },
      ],
    });
    expect(piContext.messages[1]).toMatchObject({
      role: 'toolResult',
      toolCallId: 'call-1',
      toolName: 'lookup',
      isError: false,
      content: [
        {
          type: 'text',
          text: 'done',
        },
      ],
    });
    expect(piContext.messages[2]).toMatchObject({
      role: 'user',
      content: 'continue',
    });
  });

  it('prefers final done-message tool call arguments over streamed toolcall_end payloads', async () => {
    const client = new LLMClient(makeConfig());
    const onFirstOutput = vi.fn();
    mocks.streamSimple.mockImplementation(async function* () {
      yield {
        type: 'toolcall_end',
        toolCall: {
          id: 'call-1',
          name: 'memory_write',
          arguments: {
            text: ': 561-09-3458\n+name: Marilyn Mack\nitemsOneDigit:  {',
          },
        },
      };
      yield {
        type: 'done',
        reason: 'toolUse',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 17, output: 9 },
          content: [
            {
              type: 'toolCall',
              id: 'call-1',
              name: 'memory_write',
              arguments: {
                text: 'matrix-secret-2026-04-10T05-02-16-083Z',
                type: 'semantic',
                sensitivity: 'personal',
              },
            },
          ],
        },
      };
    });

    const response = await client.stream({
      systemPrompt: 'System prompt',
      messages: [{ role: 'user', content: 'Store the secret' }],
    }, { onFirstOutput });

    expect(response.toolCalls).toEqual([
      {
        id: 'call-1',
        name: 'memory_write',
        input: {
          text: 'matrix-secret-2026-04-10T05-02-16-083Z',
          type: 'semantic',
          sensitivity: 'personal',
        },
      },
    ]);
    expect(onFirstOutput).toHaveBeenCalledWith({
      kind: 'tool',
      monotonicAtMs: expect.any(Number),
      timestampMs: expect.any(Number),
    });
  });

  it('drops duplicate streamed tool calls when the final done message contains only one tool call', async () => {
    const client = new LLMClient(makeConfig());
    mocks.streamSimple.mockImplementation(async function* () {
      yield {
        type: 'toolcall_end',
        toolCall: {
          id: 'call-2',
          name: 'values_update',
          arguments: {
            version: 9,
            value: 'matrix-value-updated-1',
            context: 'live shakedown revision',
          },
        },
      };
      yield {
        type: 'toolcall_end',
        toolCall: {
          id: 'call-3',
          name: 'values_update',
          arguments: {
            version: 9,
            value: 'matrix-value-updated-1',
            context: 'live shakedown revision',
          },
        },
      };
      yield {
        type: 'done',
        reason: 'toolUse',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 20, output: 11 },
          content: [
            {
              type: 'toolCall',
              id: 'call-2',
              name: 'values_update',
              arguments: {
                version: 9,
                value: 'matrix-value-updated-1',
                context: 'live shakedown revision',
              },
            },
          ],
        },
      };
    });

    const response = await client.stream({
      systemPrompt: 'System prompt',
      messages: [{ role: 'user', content: 'Update the values journal' }],
    });

    expect(response.toolCalls).toEqual([
      {
        id: 'call-2',
        name: 'values_update',
        input: {
          version: 9,
          value: 'matrix-value-updated-1',
          context: 'live shakedown revision',
        },
      },
    ]);
  });
});

// mihm: a GLM upstream intermittently emits a tool call whose streamed arguments are a
// literal empty object; dispatching it fails validation for required-property tools (or,
// worse, silently defaults an optional action). The client re-runs the whole completion
// (bounded) when the result carries a corrupt-empty tool call against a required schema,
// and fails closed by returning the last response as-is once retries are exhausted.
describe('LLMClient empty-tool-args completion retry (mihm)', () => {
  const requiredActionTool = {
    name: 'journal',
    description: 'journal tool',
    inputSchema: {
      type: 'object',
      properties: { action: { type: 'string' } },
      required: ['action'],
    },
  };
  const optionalActionTool = {
    name: 'session',
    description: 'session tool',
    inputSchema: {
      type: 'object',
      properties: { action: { type: 'string' } },
    },
  };

  function doneWithToolCall(name: string, args: Record<string, unknown>) {
    return {
      type: 'done',
      reason: 'toolUse',
      message: {
        model: 'z-ai/glm-5',
        usage: { input: 17, output: 9 },
        content: [{ type: 'toolCall', id: `call-${name}`, name, arguments: args }],
      },
    };
  }

  function streamYielding(...events: Array<Record<string, unknown>>) {
    return async function* () {
      for (const event of events) {
        yield event;
      }
    };
  }

  function literalEmptyArgumentDelta() {
    return {
      type: 'toolcall_delta',
      contentIndex: 0,
      delta: '{}',
      partial: { content: [] },
    };
  }

  function completeWithToolCall(name: string, args: Record<string, unknown>) {
    return {
      role: 'assistant',
      content: [{ type: 'toolCall', id: `call-${name}`, name, arguments: args }],
      api: 'openai-completions',
      provider: 'openrouter',
      model: 'z-ai/glm-5',
      usage: { input: 17, output: 9 },
      stopReason: 'toolUse',
      timestamp: 0,
    };
  }

  function makeRequiredJournalTool(execute: AgentTool['execute']): AgentTool {
    const tool: AgentTool = {
      name: 'journal',
      label: 'journal',
      description: 'journal tool',
      parameters: Type.Object({ action: Type.String() }),
      execute,
    };
    (tool as WirableTool).wiringMeta = {
      concurrency: {
        class: 'exclusive',
        exclusivityKeyPolicy: 'static_key',
        exclusivityKey: 'core:journal',
        interruptibility: 'cooperative',
        eligibility: { foreground: true, background: true },
      },
    };
    return tool;
  }

  function asDispatcherMessage(response: Awaited<ReturnType<LLMClient['complete']>>): AssistantMessage {
    return fromAny({
      role: 'assistant',
      content: response.toolCalls.map(call => ({
        type: 'toolCall',
        id: call.id,
        name: call.name,
        arguments: call.input,
      })),
      api: 'openai-completions',
      provider: 'openrouter',
      model: response.model,
      usage: { input: 17, output: 9, cacheRead: 0, cacheWrite: 0, totalTokens: 26 },
      stopReason: 'toolUse',
      timestamp: 0,
    });
  }

  async function dispatchResponse(
    response: Awaited<ReturnType<LLMClient['complete']>>,
    tool: AgentTool,
  ) {
    return await executeToolCallsWithScheduler(
      [tool],
      asDispatcherMessage(response),
      undefined,
      { stream: { push: () => undefined } },
      { maxParallelToolCalls: 1 },
    );
  }

  beforeEach(() => {
    mocks.getModel.mockReset();
    mocks.getModels.mockReset();
    mocks.getProviders.mockReset();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.getEnvApiKey.mockReset();

    mocks.getModel.mockImplementation((provider: string, modelId: string) => ({
      id: modelId,
      provider,
      name: modelId,
      api: 'openai-completions',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
      reasoning: true,
    }));
    mocks.getProviders.mockReturnValue(['openrouter']);
    mocks.getModels.mockImplementation((provider: string) => [
      {
        id: 'z-ai/glm-5',
        provider,
        name: 'z-ai/glm-5',
        api: 'openai-completions',
        baseUrl: 'https://openrouter.ai/api/v1',
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 8192,
        reasoning: true,
      },
    ]);
    mocks.getEnvApiKey.mockReturnValue(undefined);
  });

  it('retries and returns the recovered result when a later attempt yields valid args', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig(), { usageRecorder });
    const execute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'listed' }],
      details: {},
    }));
    const journal = makeRequiredJournalTool(execute);

    mocks.streamSimple
      .mockImplementationOnce(streamYielding(
        literalEmptyArgumentDelta(),
        doneWithToolCall('journal', {}),
      ))
      .mockImplementation(streamYielding(doneWithToolCall('journal', { action: 'list' })));

    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'journal please' }],
      tools: [requiredActionTool],
    });
    const dispatch = await dispatchResponse(response, journal);

    expect(mocks.streamSimple).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      'call-journal',
      { action: 'list' },
      undefined,
      expect.any(Function),
    );
    expect(dispatch.toolResults[0]).toMatchObject({ isError: false });
    expect(response.toolCalls).toEqual([
      { id: 'call-journal', name: 'journal', input: { action: 'list' } },
    ]);
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ emptyArgsRetries: 1 }),
    }));
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({
        emptyToolArgumentProvenance: 'provider_emitted_empty',
        toolArgumentFragmentBytes: 2,
      }),
    }));
  });

  it('fails closed after exhausting retries: returns the corrupt-empty response as-is', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig(), { usageRecorder });
    const execute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'must not run' }],
      details: {},
    }));
    const journal = makeRequiredJournalTool(execute);

    mocks.streamSimple.mockImplementation(streamYielding(
      literalEmptyArgumentDelta(),
      doneWithToolCall('journal', {}),
    ));

    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'journal please' }],
      tools: [requiredActionTool],
    });
    const dispatch = await dispatchResponse(response, journal);

    // 1 initial attempt + 2 bounded retries, then the corrupt tool call is returned intact
    // so downstream AJV validation surfaces the error (never fabricated/dropped/defaulted).
    expect(mocks.streamSimple).toHaveBeenCalledTimes(3);
    expect(response.toolCalls).toEqual([
      { id: 'call-journal', name: 'journal', input: {} },
    ]);
    expect(execute).not.toHaveBeenCalled();
    expect(dispatch.toolResults[0]).toMatchObject({ isError: true });
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({
        emptyArgsRetries: 2,
        emptyToolArgumentProvenance: 'provider_emitted_empty',
        toolArgumentFragmentBytes: 2,
      }),
    }));
  });

  it('recovers a complete() literal-empty required call before the dispatcher executes it', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig({ retryMaxAttempts: 0 }), { usageRecorder });
    const execute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'listed' }],
      details: {},
    }));
    const journal = makeRequiredJournalTool(execute);
    mocks.completeSimple
      .mockResolvedValueOnce(completeWithToolCall('journal', {}))
      .mockResolvedValueOnce(completeWithToolCall('journal', { action: 'list' }));

    const response = await client.complete({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'journal please' }],
      tools: [requiredActionTool],
    }, 'background');
    const dispatch = await dispatchResponse(response, journal);

    expect(mocks.completeSimple).toHaveBeenCalledTimes(2);
    expect(dispatch.toolResults[0]).toMatchObject({ isError: false });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      'call-journal',
      { action: 'list' },
      undefined,
      expect.any(Function),
    );
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({
        emptyArgsRetries: 0,
        emptyToolArgumentProvenance: 'provider_emitted_empty',
        toolArgumentFragmentBytes: 0,
      }),
    }));
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ emptyArgsRetries: 1 }),
    }));
  });

  it('keeps an exhausted complete() literal-empty required call out of tool execution', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig({ retryMaxAttempts: 0 }), { usageRecorder });
    const execute = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'must not run' }],
      details: {},
    }));
    const journal = makeRequiredJournalTool(execute);
    mocks.completeSimple.mockResolvedValue(completeWithToolCall('journal', {}));

    const response = await client.complete({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'journal please' }],
      tools: [requiredActionTool],
    }, 'background');
    const dispatch = await dispatchResponse(response, journal);

    expect(mocks.completeSimple).toHaveBeenCalledTimes(3);
    expect(execute).not.toHaveBeenCalled();
    expect(dispatch.toolResults[0]).toMatchObject({ isError: true });
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({
        emptyArgsRetries: 2,
        emptyToolArgumentProvenance: 'provider_emitted_empty',
      }),
    }));
  });

  it('does not hide additional physical attempts when the caller owns retry sequencing', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig(), { usageRecorder });

    mocks.streamSimple.mockImplementation(streamYielding(doneWithToolCall('journal', {})));

    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'journal please' }],
      tools: [requiredActionTool],
      accounting: {
        logicalCallId: 'llm:caller-owned-empty-tool-args',
        attempt: 4,
        retryOwner: 'caller',
      },
    });

    expect(mocks.streamSimple).toHaveBeenCalledTimes(1);
    expect(response.toolCalls).toEqual([
      { id: 'call-journal', name: 'journal', input: {} },
    ]);
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledTimes(1);
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      logicalCallId: 'llm:caller-owned-empty-tool-args',
      attempt: 4,
      metadata: expect.objectContaining({ emptyArgsRetries: 0 }),
    }));
  });

  it('does not retry when the tool schema accepts empty arguments', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig(), { usageRecorder });

    mocks.streamSimple.mockImplementation(streamYielding(doneWithToolCall('session', {})));

    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'session status' }],
      tools: [optionalActionTool],
    });

    expect(mocks.streamSimple).toHaveBeenCalledTimes(1);
    expect(response.toolCalls).toEqual([
      { id: 'call-session', name: 'session', input: {} },
    ]);
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ emptyArgsRetries: 0 }),
    }));
  });

  it('does not retry a tool call that already carries valid non-empty args', async () => {
    const client = new LLMClient(makeConfig());

    mocks.streamSimple.mockImplementation(streamYielding(doneWithToolCall('journal', { action: 'list' })));

    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'journal please' }],
      tools: [requiredActionTool],
    });

    expect(mocks.streamSimple).toHaveBeenCalledTimes(1);
    expect(response.toolCalls).toEqual([
      { id: 'call-journal', name: 'journal', input: { action: 'list' } },
    ]);
  });

  it('does not retry args that pi-ai 0.73 repaired into a valid non-empty object', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig(), { usageRecorder });

    mocks.streamSimple.mockImplementation(streamYielding(doneWithToolCall('journal', {
      action: 'write',
      note: 'line one\nline two with invalid \\q escape',
    })));

    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'journal please' }],
      tools: [requiredActionTool],
    });

    expect(mocks.streamSimple).toHaveBeenCalledTimes(1);
    expect(response.toolCalls).toEqual([
      {
        id: 'call-journal',
        name: 'journal',
        input: { action: 'write', note: 'line one\nline two with invalid \\q escape' },
      },
    ]);
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ emptyArgsRetries: 0 }),
    }));
  });
});

describe('LLMClient prompt caching', () => {
  beforeEach(() => {
    mocks.getModel.mockReset();
    mocks.getModels.mockReset();
    mocks.getProviders.mockReset();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.getEnvApiKey.mockReset();

    mocks.getModel.mockImplementation((provider: string, modelId: string) => ({
      id: modelId,
      provider,
      name: modelId,
      api: 'openai-completions',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
      reasoning: true,
    }));
    mocks.getProviders.mockReturnValue(['openrouter']);
    mocks.getModels.mockReturnValue([]);
    mocks.getEnvApiKey.mockReturnValue(undefined);
  });

  it('engages the strategy of a card on OpenRouter, which is called through chat completions', async () => {
    const client = new LLMClient(makeConfig({
      openRouterApiBaseUrl: 'http://litellm.test/v1',
      modelRegistry: {
        schemaVersion: 1,
        models: [
          {
            id: 'summary-cache',
            rank: 10,
            identity: {
              provider: 'openrouter',
              model: 'summary/cached',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'summary', primary: true }],
            capabilities: {
              maxOutputTokens: 4096,
              contextWindow: 128_000,
              supportsPromptCaching: true,
              promptCacheStrategy: 'openai_responses',
            },
            tuning: {
              maxOutputTokens: 4096,
              promptCacheRetention: 'long',
              promptCacheScope: 'channel',
            },
          },
        ],
      },
    }));
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'cached ok' }],
      model: 'summary/cached',
      usage: { input: 9, output: 4 },
      stopReason: 'stop',
    });

    const response = await client.complete(
      {
        systemPrompt: 'System prompt',
        messages: [{ role: 'user', content: 'Hi' }],
        correlation: {
          companionId: 'companion-cache-1',
          requestId: 'req-cache-1',
          channelId: 'discord:cache-channel',
          callType: 'summary',
          originType: 'summary',
          originStage: 'agent.summary',
          purpose: 'summary',
        },
      },
      'summary',
      { disableRetry: true },
    );

    expect(mocks.completeSimple).toHaveBeenCalledTimes(1);
    const model = mocks.completeSimple.mock.calls[0][0] as { id: string; api: string };
    const requestOptions = mocks.completeSimple.mock.calls[0][2] as { cacheRetention?: string; sessionId?: string };
    expect(model.id).toBe('summary/cached');
    expect(model.api).toBe('openai-completions');
    expect(requestOptions).toMatchObject({
      cacheRetention: 'long',
      sessionId: providerCacheSessionId('companion-cache-1', 'discord:cache-channel'),
    });
    expect(response.providerObservability).toMatchObject({
      backendApi: 'openai-completions',
      promptCaching: {
        configured: true,
        engaged: true,
        strategy: 'openai_responses',
        retention: 'long',
        scope: 'channel',
        sessionId: providerCacheSessionId('companion-cache-1', 'discord:cache-channel'),
      },
    });
  });

  it('fails closed on cache engagement when a channel-scoped cache key cannot be derived', async () => {
    const client = new LLMClient(makeConfig({
      openRouterApiBaseUrl: 'http://litellm.test/v1',
      modelRegistry: {
        schemaVersion: 1,
        models: [
          {
            id: 'summary-cache',
            rank: 10,
            identity: {
              provider: 'openrouter',
              model: 'summary/cached',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'summary', primary: true }],
            capabilities: {
              maxOutputTokens: 4096,
              contextWindow: 128_000,
              supportsPromptCaching: true,
              promptCacheStrategy: 'openai_responses',
            },
            tuning: {
              maxOutputTokens: 4096,
              promptCacheRetention: 'long',
              promptCacheScope: 'channel',
            },
          },
        ],
      },
    }));
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'cached ok' }],
      model: 'summary/cached',
      usage: { input: 9, output: 4 },
      stopReason: 'stop',
    });

    const response = await client.complete(
      {
        systemPrompt: 'System prompt',
        messages: [{ role: 'user', content: 'Hi' }],
        correlation: {
          companionId: 'companion-cache-2',
          requestId: 'req-cache-2',
          callType: 'summary',
          originType: 'summary',
          originStage: 'agent.summary',
          purpose: 'summary',
        },
      },
      'summary',
      { disableRetry: true },
    );

    const model = mocks.completeSimple.mock.calls[0][0] as { api: string };
    const requestOptions = mocks.completeSimple.mock.calls[0][2] as { cacheRetention?: string; sessionId?: string };
    expect(model.api).toBe('openai-completions');
    expect(requestOptions.cacheRetention).toBeUndefined();
    expect(requestOptions.sessionId).toBeUndefined();
    expect(response.providerObservability).toMatchObject({
      promptCaching: {
        configured: true,
        engaged: false,
        strategy: 'openai_responses',
        retention: 'long',
        scope: 'channel',
        reason: 'missing_channel_id',
      },
    });
  });
});

describe('LLMClient model-agnostic prompt caching (E2.4)', () => {
  const STATIC_TEXT = 'STATIC IDENTITY.';
  const SESSION_TEXT = 'SESSION NOTES.';
  const VOLATILE_TEXT = 'TURN CONTEXT.';
  const SYSTEM_PROMPT = [STATIC_TEXT, SESSION_TEXT, VOLATILE_TEXT].join('\n\n');
  const STATIC_PREFIX = STATIC_TEXT;
  const SESSION_STABLE_PREFIX = `${STATIC_TEXT}\n\n${SESSION_TEXT}`;

  beforeEach(() => {
    mocks.getModel.mockReset();
    mocks.getModels.mockReset();
    mocks.getProviders.mockReset();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.getEnvApiKey.mockReset();
    mocks.getProviders.mockReturnValue(['openrouter']);
    mocks.getModels.mockReturnValue([]);
    mocks.getEnvApiKey.mockReturnValue(undefined);
  });

  function makeRegistry(model: string): CanonicalModelRegistry {
    return {
      schemaVersion: 1,
      promptCaching: { enabled: true, retention: 'short', scope: 'channel' },
      models: [
        {
          id: 'summary-primary',
          rank: 10,
          identity: {
            provider: 'openrouter',
            model,
            source: { type: 'openrouter' },
          },
          purposes: [{ purpose: 'summary', primary: true }],
          capabilities: { maxOutputTokens: 4096, contextWindow: 128_000 },
          tuning: { maxOutputTokens: 4096 },
        },
      ],
    };
  }

  function makeBoundaries() {
    const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
    return {
      staticPrefixChars: STATIC_PREFIX.length,
      staticPrefixHash: hash(STATIC_PREFIX),
      sessionStablePrefixChars: SESSION_STABLE_PREFIX.length,
      sessionStablePrefixHash: hash(SESSION_STABLE_PREFIX),
    };
  }

  async function runComplete(model: string, options: { boundaries?: boolean; enabled?: boolean } = {}) {
    const registry = makeRegistry(model);
    if (options.enabled === false) {
      delete (registry as { promptCaching?: unknown }).promptCaching;
    }
    const client = new LLMClient(makeConfig({ modelRegistry: registry, openRouterApiBaseUrl: 'http://litellm.test/v1' }));
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      model,
      usage: { input: 9, output: 4 },
      stopReason: 'stop',
    });
    const response = await client.complete(
      {
        systemPrompt: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: 'Hi' }],
        ...(options.boundaries === false ? {} : { promptCacheBoundaries: makeBoundaries() }),
        correlation: {
          companionId: 'companion-e24-1',
          requestId: 'req-e24-1',
          channelId: 'discord:e24-channel',
          callType: 'summary',
          originType: 'summary',
          originStage: 'agent.summary',
          purpose: 'summary',
        },
      },
      'summary',
      { disableRetry: true },
    );
    const requestOptions = mocks.completeSimple.mock.calls[0][2] as {
      cacheRetention?: string;
      sessionId?: string;
      onPayload?: (payload: unknown, model: unknown) => unknown;
    };
    return { response, requestOptions };
  }

  it('applies cache_control passthrough for OpenRouter anthropic targets at the plan boundaries (AC2)', async () => {
    const { response, requestOptions } = await runComplete('anthropic/claude-sonnet-4.5');

    expect(requestOptions.cacheRetention).toBe('short');
    expect(requestOptions.sessionId).toBe(providerCacheSessionId('companion-e24-1', 'discord:e24-channel'));
    expect(typeof requestOptions.onPayload).toBe('function');

    // Exercise the transformer against the completions payload shape pi-ai builds.
    const payload = {
      model: 'openrouter/anthropic/claude-sonnet-4.5',
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: 'Hi' },
      ],
    };
    const transformed = await requestOptions.onPayload!(payload, { provider: 'openrouter' }) as typeof payload;
    expect(transformed.messages[0]).toEqual({
      role: 'system',
      content: [
        { type: 'text', text: STATIC_PREFIX, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: `\n\n${SESSION_TEXT}`, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: `\n\n${VOLATILE_TEXT}` },
      ],
    });
    expect(transformed.messages[1]).toEqual({ role: 'user', content: 'Hi' });

    expect(response.providerObservability).toMatchObject({
      promptCaching: {
        configured: true,
        engaged: true,
        mechanism: 'openrouter_cache_control_passthrough',
        retention: 'short',
        scope: 'channel',
        sessionId: providerCacheSessionId('companion-e24-1', 'discord:e24-channel'),
        boundaries: {
          staticPrefixChars: STATIC_PREFIX.length,
          sessionStablePrefixChars: SESSION_STABLE_PREFIX.length,
        },
        appliedBreakpoints: 2,
      },
    });
  });

  it('sends only supported passthrough params for open models — no payload transformer (AC2)', async () => {
    const { response, requestOptions } = await runComplete('z-ai/glm-5');

    expect(requestOptions.cacheRetention).toBe('short');
    expect(requestOptions.sessionId).toBe(providerCacheSessionId('companion-e24-1', 'discord:e24-channel'));
    // Wire capture (bead hgw3-80f6) always attaches a pass-through onPayload, but
    // with no cache transformer chained it leaves the payload byte-identical.
    expect(typeof requestOptions.onPayload).toBe('function');
    const openPayload = { model: 'z-ai/glm-5', messages: [{ role: 'user', content: 'Hi' }] };
    expect(await requestOptions.onPayload!(openPayload, { provider: 'openrouter' })).toBeUndefined();
    expect(response.providerObservability).toMatchObject({
      promptCaching: {
        configured: true,
        engaged: true,
        mechanism: 'implicit_prefix',
        retention: 'short',
        scope: 'channel',
      },
    });
  });

  it('keeps the wire byte-identical when the flag is off (default)', async () => {
    const { response, requestOptions } = await runComplete('anthropic/claude-sonnet-4.5', { enabled: false });

    expect(requestOptions.cacheRetention).toBeUndefined();
    expect(requestOptions.sessionId).toBeUndefined();
    // Wire capture (bead hgw3-80f6) attaches a pass-through onPayload even with
    // the cache flag off; it captures without altering the byte-identical wire.
    expect(typeof requestOptions.onPayload).toBe('function');
    const flagOffPayload = { model: 'x', messages: [{ role: 'user', content: 'Hi' }] };
    expect(await requestOptions.onPayload!(flagOffPayload, { provider: 'openrouter' })).toBeUndefined();
    expect(response.providerObservability).toMatchObject({
      promptCaching: {
        configured: false,
        engaged: false,
      },
    });
  });

  it('captures the true wire body (tools counted once) onto providerObservability (bead hgw3-80f6)', async () => {
    const model = 'anthropic/claude-sonnet-4.5';
    const client = new LLMClient(makeConfig({ modelRegistry: makeRegistry(model), openRouterApiBaseUrl: 'http://litellm.test/v1' }));
    const wireBody = {
      model,
      max_tokens: 1024,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: 'Hi' }],
      tools: [
        { name: 'search', input_schema: { type: 'object' } },
        { name: 'recall', input_schema: { type: 'object' } },
      ],
    };
    mocks.completeSimple.mockImplementation(async (_model: unknown, _ctx: unknown, opts: {
      onPayload?: (payload: unknown, model: unknown) => unknown | Promise<unknown>;
    }) => {
      // pi-ai invokes onPayload with the outbound body just before sending.
      await opts.onPayload?.(wireBody, { id: model, api: 'anthropic-messages' });
      return { content: [{ type: 'text', text: 'ok' }], model, usage: { input: 9, output: 4 }, stopReason: 'stop' };
    });
    const response = await client.complete(
      { systemPrompt: SYSTEM_PROMPT, messages: [{ role: 'user', content: 'Hi' }] },
      'summary',
      { disableRetry: true },
    );
    const captured = response.providerObservability?.capturedWirePayload;
    expect(captured).toBeDefined();
    expect(captured?.toolCount).toBe(2);
    expect(captured?.byteLength).toBe(Buffer.byteLength(JSON.stringify(wireBody), 'utf8'));
    expect(JSON.stringify(captured?.body)).toBe(JSON.stringify(wireBody));
  });

  it('skips breakpoints (but keeps retention) when no boundaries accompany the request', async () => {
    const { response, requestOptions } = await runComplete('anthropic/claude-sonnet-4.5', { boundaries: false });

    expect(requestOptions.cacheRetention).toBe('short');
    // No boundaries → no cache transformer chained; wire capture (bead hgw3-80f6)
    // still attaches a pass-through onPayload that leaves the payload unchanged.
    expect(typeof requestOptions.onPayload).toBe('function');
    const noBoundaryPayload = { model: 'x', messages: [{ role: 'user', content: 'Hi' }] };
    expect(await requestOptions.onPayload!(noBoundaryPayload, { provider: 'openrouter' })).toBeUndefined();
    expect(response.providerObservability).toMatchObject({
      promptCaching: {
        configured: true,
        engaged: true,
        mechanism: 'openrouter_cache_control_passthrough',
      },
    });
    const promptCaching = (response.providerObservability as { promptCaching: Record<string, unknown> }).promptCaching;
    expect(promptCaching.boundaries).toBeUndefined();
    expect(promptCaching.appliedBreakpoints).toBeUndefined();
  });
});
describe('LLMClient completion model hints', () => {
  beforeEach(() => {
    mocks.getModel.mockReset();
    mocks.getModels.mockReset();
    mocks.getProviders.mockReset();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.getEnvApiKey.mockReset();

    mocks.getModel.mockImplementation((provider: string, modelId: string) => ({
      id: `${provider}:${modelId}`,
      provider,
      name: modelId,
      api: 'openai-completions',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    }));
    mocks.getProviders.mockReturnValue(['openrouter']);
    mocks.getModels.mockReturnValue([]);
    mocks.getEnvApiKey.mockReturnValue(undefined);
  });

  it('retries once when a provider returns zero calls for an explicitly required tool', async () => {
    const client = new LLMClient(makeConfig({ openRouterApiBaseUrl: 'http://litellm.test/v1' }));
    const onText = vi.fn();
    mocks.streamSimple
      .mockImplementationOnce(async function* ignoresRequiredTool() {
        yield { type: 'text_delta', delta: 'I did it.' };
        yield {
          type: 'done',
          message: {
            model: 'z-ai/glm-5',
            usage: { input: 8, output: 4 },
            content: [{ type: 'text', text: 'I did it.' }],
          },
          reason: 'stop',
        };
      })
      .mockImplementationOnce(async function* emitsRequiredTool() {
        yield {
          type: 'done',
          message: {
            model: 'z-ai/glm-5',
            usage: { input: 9, output: 5 },
            content: [{
              type: 'toolCall',
              id: 'notify-1',
              name: 'notify',
              arguments: { action: 'consider' },
            }],
          },
          reason: 'toolUse',
        };
      });

    await expect(client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Call notify exactly once.' }],
      tools: [{ name: 'notify', description: 'Notify', inputSchema: { type: 'object' } }],
      correlation: {
        turnId: 'turn-required-tool-contract',
        requestId: 'request-required-tool-contract',
        channelId: 'api:testing-harness',
        callType: 'chat',
        originType: 'chat',
        originStage: 'agent.turn.prompt',
      },
    }, { onText })).resolves.toMatchObject({
      toolCalls: [{ id: 'notify-1', name: 'notify', input: { action: 'consider' } }],
    });

    expect(mocks.streamSimple).toHaveBeenCalledTimes(2);
    expect(onText).not.toHaveBeenCalled();
    expect(mocks.streamSimple.mock.calls[0]?.[1].tools?.map(tool => tool.name)).toEqual([
      'notify',
    ]);
    expect(mocks.streamSimple.mock.calls[0]?.[2]).toMatchObject({
      explicitToolContract: {
        choice: { type: 'function', function: { name: 'notify' } },
        requiredToolName: 'notify',
      },
      requiredToolName: 'notify',
    });
  });

  it('hard-fails after one retry when the provider still returns zero required calls', async () => {
    const client = new LLMClient(makeConfig({ openRouterApiBaseUrl: 'http://litellm.test/v1' }));
    mocks.streamSimple.mockImplementation(async function* ignoresRequiredTool() {
      yield {
        type: 'done',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 8, output: 4 },
          content: [],
        },
        reason: 'stop',
      };
    });

    await expect(client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Call notify exactly once.' }],
      tools: [{ name: 'notify', description: 'Notify', inputSchema: { type: 'object' } }],
      correlation: {
        turnId: 'turn-required-tool-contract-exhausted',
        requestId: 'request-required-tool-contract-exhausted',
        channelId: 'api:testing-harness',
        callType: 'chat',
        originType: 'chat',
        originStage: 'agent.turn.prompt',
      },
    })).rejects.toThrow('expected exactly one "notify" call, received []');

    expect(mocks.streamSimple).toHaveBeenCalledTimes(2);
  });

  it('defers a missing required call to the split-runtime retry owner', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(
      makeConfig({ openRouterApiBaseUrl: 'http://litellm.test/v1' }),
      { usageRecorder },
    );
    mocks.streamSimple.mockImplementation(async function* ignoresRequiredTool() {
      yield {
        type: 'done',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 8, output: 4 },
          content: [{ type: 'text', text: 'I did it.' }],
        },
        reason: 'stop',
      };
    });

    await expect(client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Call notify exactly once.' }],
      tools: [{ name: 'notify', description: 'Notify', inputSchema: { type: 'object' } }],
      correlation: {
        turnId: 'turn-required-tool-contract-caller',
        requestId: 'request-required-tool-contract-caller',
        channelId: 'api:testing-harness',
        callType: 'chat',
        originType: 'chat',
        originStage: 'agent.turn.prompt',
      },
      accounting: {
        logicalCallId: 'llm:required-tool-contract-caller',
        attempt: 1,
        retryOwner: 'caller',
      },
    })).resolves.toMatchObject({ toolCalls: [] });

    expect(mocks.streamSimple).toHaveBeenCalledTimes(1);
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledOnce();
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      logicalCallId: 'llm:required-tool-contract-caller',
      attempt: 1,
      status: 'failure',
      settlement: 'complete',
      errorCode: 'ExplicitToolContractError',
      metadata: expect.objectContaining({
        toolContractViolation: 'missing_required_call',
        toolCallCount: 0,
      }),
    }));
  });

  it('executes only the first call when a provider fans out the required tool', async () => {
    const client = new LLMClient(makeConfig({ openRouterApiBaseUrl: 'http://litellm.test/v1' }));
    mocks.streamSimple.mockImplementation(async function* fansOutRequiredTool() {
      yield {
        type: 'done',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 10, output: 8 },
          content: [
            { type: 'toolCall', id: 'notify-1', name: 'notify', arguments: { text: 'first' } },
            { type: 'toolCall', id: 'notify-2', name: 'notify', arguments: { text: 'second' } },
          ],
        },
        reason: 'toolUse',
      };
    });

    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Call notify exactly once.' }],
      tools: [{ name: 'notify', description: 'Notify', inputSchema: { type: 'object' } }],
      correlation: {
        turnId: 'turn-required-tool-fanout',
        requestId: 'request-required-tool-fanout',
        channelId: 'api:testing-harness',
        callType: 'chat',
        originType: 'chat',
        originStage: 'agent.turn.prompt',
      },
    });

    expect(response.toolCalls).toEqual([
      { id: 'notify-1', name: 'notify', input: { text: 'first' } },
    ]);
    expect(mocks.streamSimple).toHaveBeenCalledTimes(1);
  });

  it('prioritizes explicit model hints for completion routing', async () => {
    const client = new LLMClient(makeConfig({ openRouterApiBaseUrl: 'http://litellm.test/v1' }));
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'hinted response' }],
      model: 'anthropic/claude-3.7-sonnet',
      usage: { input: 18, output: 9 },
      stopReason: 'stop',
    });

    await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Reply' }],
      },
      'reasoning',
      {
        disableRetry: true,
        modelHint: { model: 'anthropic/claude-3.7-sonnet' },
      },
    );

    expect(mocks.completeSimple).toHaveBeenCalledTimes(1);
    const model = mocks.completeSimple.mock.calls[0][0] as { id: string };
    expect(model.id).toBe('anthropic/claude-3.7-sonnet');
  });

  it('honors max-token model hints even without explicit model overrides', async () => {
    const client = new LLMClient(makeConfig({ openRouterApiBaseUrl: 'http://litellm.test/v1' }));
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'token cap response' }],
      model: 'z-ai/glm-5',
      usage: { input: 10, output: 7 },
      stopReason: 'stop',
    });

    await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Reply' }],
      },
      'reasoning',
      {
        disableRetry: true,
        modelHint: { maxTokens: 77 },
      },
    );

    expect(mocks.completeSimple).toHaveBeenCalledTimes(1);
    const requestOptions = mocks.completeSimple.mock.calls[0][2] as { maxTokens: number };
    expect(requestOptions.maxTokens).toBe(77);
  });

  it('caps hinted-model output at the registry entry maxOutputTokens', async () => {
    const config = makeConfig({ openRouterApiBaseUrl: 'http://litellm.test/v1' });
    config.modelRegistry!.models.push({
      id: 'claude-opus-3',
      rank: 200,
      identity: {
        provider: 'openrouter',
        model: 'anthropic/claude-3-opus-20240229',
        source: { type: 'openrouter' },
      },
      purposes: [{ purpose: 'moa', primary: false }],
      capabilities: { maxOutputTokens: 4096, contextWindow: 200_000 },
    });
    const client = new LLMClient(config);
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'capped response' }],
      model: 'anthropic/claude-3-opus-20240229',
      usage: { input: 12, output: 4 },
      stopReason: 'stop',
    });

    await client.complete(
      {
        systemPrompt: '',
        messages: [{ role: 'user', content: 'Reply' }],
      },
      'reasoning',
      {
        disableRetry: true,
        modelHint: {
          provider: 'openrouter',
          model: 'anthropic/claude-3-opus-20240229',
          pin: true,
        },
      },
    );

    expect(mocks.completeSimple).toHaveBeenCalledTimes(1);
    const requestOptions = mocks.completeSimple.mock.calls[0][2] as { maxTokens: number };
    expect(requestOptions.maxTokens).toBe(4096);
  });

  it('fails closed when modelHint.model references a legacy slot key', async () => {
    const client = new LLMClient(makeConfig({ openRouterApiBaseUrl: 'http://litellm.test/v1' }));
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'should not run' }],
      model: 'z-ai/glm-5',
      usage: { input: 5, output: 2 },
      stopReason: 'stop',
    });

    await expect(client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Reply' }],
      },
      'reasoning',
      {
        disableRetry: true,
        modelHint: { model: 'chat' },
      },
    )).rejects.toBeInstanceOf(LegacyModelHintError);

    expect(mocks.completeSimple).not.toHaveBeenCalled();
  });

  it('uses provider-configured endpoint routing when runtime options do not override it', async () => {
    process.env.CUSTOM_LITELLM_KEY = 'provider-key';
    const client = new LLMClient(makeConfig({
      openRouterApiBaseUrl: 'http://provider-config.test/v1',
      openRouterApiKeyRef: envCredential('CUSTOM_LITELLM_KEY'),
    }));
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'provider-config response' }],
      model: 'z-ai/glm-5',
      usage: { input: 12, output: 6 },
      stopReason: 'stop',
    });

    await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Reply' }],
      },
      'chat',
      { disableRetry: true },
    );

    expect(mocks.completeSimple).toHaveBeenCalledTimes(1);
    const model = mocks.completeSimple.mock.calls[0][0] as { baseUrl: string };
    const requestOptions = mocks.completeSimple.mock.calls[0][2] as { apiKey: string };
    expect(model.baseUrl).toBe('http://provider-config.test/v1');
    expect(requestOptions.apiKey).toBe('provider-key');
    delete process.env.CUSTOM_LITELLM_KEY;
  });

  it('uses the credential vault for provider-configured endpoint routing', async () => {
    const client = new LLMClient(makeConfig({
      openRouterApiBaseUrl: 'http://provider-config.test/v1',
      openRouterApiKeyRef: envCredential('CUSTOM_LITELLM_KEY'),
      credentialVault: createEnvCredentialVault({
        CUSTOM_LITELLM_KEY: 'vault-provider-key',
      }),
    }));
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'provider-config response' }],
      model: 'z-ai/glm-5',
      usage: { input: 12, output: 6 },
      stopReason: 'stop',
    });

    await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Reply' }],
      },
      'chat',
      { disableRetry: true },
    );

    const requestOptions = mocks.completeSimple.mock.calls[0][2] as { apiKey: string };
    expect(requestOptions.apiKey).toBe('vault-provider-key');
  });

  it('preserves OpenRouter model ids for direct OpenRouter endpoint routing', async () => {
    const client = new LLMClient(makeConfig({
      openRouterApiBaseUrl: 'https://openrouter.ai/api/v1',
      credentialVault: createEnvCredentialVault({
        OPENROUTER_API_KEY: 'vault-openrouter-key',
      }),
      modelRegistry: {
        schemaVersion: 1,
        models: [
          {
            id: 'chat-direct-openrouter',
            rank: 10,
            identity: {
              provider: 'litellm',
              model: 'moonshotai/kimi-k2.6',
              source: {
                type: 'openrouter',
                baseUrl: 'https://openrouter.ai/api/v1',
              },
            },
            purposes: [{ purpose: 'summary', primary: true }],
            capabilities: {
              maxOutputTokens: 8192,
              contextWindow: 262_144,
            },
            tuning: {
              maxOutputTokens: 8192,
              contextWindow: 262_144,
            },
          },
        ],
      },
    }));
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'direct openrouter response' }],
      model: 'moonshotai/kimi-k2.6',
      usage: { input: 12, output: 6 },
      stopReason: 'stop',
    });

    await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Reply' }],
      },
      'summary',
      { disableRetry: true },
    );

    expect(mocks.completeSimple).toHaveBeenCalledTimes(1);
    const model = mocks.completeSimple.mock.calls[0][0] as { id: string; baseUrl: string; provider: string };
    const requestOptions = mocks.completeSimple.mock.calls[0][2] as { apiKey: string };
    expect(model.id).toBe('moonshotai/kimi-k2.6');
    expect(model.provider).toBe('openrouter');
    expect(model.baseUrl).toBe('https://openrouter.ai/api/v1');
    expect(requestOptions.apiKey).toBe('vault-openrouter-key');
  });

  it('pins explicit model hints to a single candidate when requested', () => {
    const baseConfig = makeConfig();
    const baseRegistry = baseConfig.modelRegistry!;
    const config = makeConfig({
      openRouterApiBaseUrl: 'http://litellm.test/v1',
      modelRegistry: {
        ...baseRegistry,
        models: [
          ...baseRegistry.models,
          {
            id: 'chat-fallback',
            rank: 500,
            identity: {
              provider: 'openrouter',
              model: 'moonshotai/kimi-k2.5',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'chat', primary: false }],
            capabilities: {
              maxOutputTokens: 8192,
              contextWindow: 128_000,
            },
            tuning: {
              maxOutputTokens: 8192,
              contextWindow: 128_000,
            },
          },
        ],
      },
    });
    const client = new LLMClient(config);

    const candidates = (fromAny(client)).resolveCandidates('chat', {
      model: 'moonshotai/kimi-k2.5',
      provider: 'openrouter',
      pin: true,
    });

    expect(candidates).toEqual([
      expect.objectContaining({
        provider: 'openrouter',
        model: 'moonshotai/kimi-k2.5',
      }),
    ]);
  });
});

describe('LLMClient model knob plumbing', () => {
  beforeEach(() => {
    mocks.getModel.mockReset();
    mocks.getModels.mockReset();
    mocks.getProviders.mockReset();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.getEnvApiKey.mockReset();

    mocks.getModel.mockImplementation((provider: string, modelId: string) => ({
      id: `${provider}:${modelId}`,
      provider,
      name: modelId,
      api: 'openai-completions',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    }));
    mocks.getProviders.mockReturnValue(['openrouter']);
    mocks.getModels.mockReturnValue([]);
    mocks.getEnvApiKey.mockReturnValue(undefined);
  });

  it('applies configured registry tuning knobs to stream request options (smoke)', async () => {
    const config = makeConfig({ openRouterApiBaseUrl: 'http://litellm.test/v1' });
    const registry = config.modelRegistry!;
    config.modelRegistry = {
      ...registry,
      models: registry.models.map((entry) => (
        entry.id === 'chat'
          ? {
            ...entry,
            tuning: {
              ...(entry.tuning ?? {}),
              maxOutputTokens: 1337,
              contextWindow: 222_000,
              thinkingEnabled: true,
              thinkingEffort: 'high',
              temperature: 0.42,
              topP: 0.88,
              topK: 24,
              frequencyPenalty: -0.15,
              repetitionPenalty: 1.07,
            },
          }
          : entry
      )),
    };
    const client = new LLMClient(config);

    mocks.streamSimple.mockImplementation(() => (async function* streamOk() {
      yield {
        type: 'done',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 9, output: 5 },
          content: [{ type: 'text', text: 'ok' }],
        },
        reason: 'stop',
      };
    })());

    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Hello' }],
    });

    expect(response.content).toBe('ok');
    const requestOptions = mocks.streamSimple.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(requestOptions).toMatchObject({
      maxTokens: 1337,
      contextWindow: 222_000,
      reasoning: 'high',
      temperature: 0.42,
      topP: 0.88,
      topK: 24,
      frequencyPenalty: -0.15,
      repetitionPenalty: 1.07,
    });
  });

  it('filters unsupported sampling knobs for non-passthrough providers deterministically', async () => {
    const config = makeConfig();
    const registry = config.modelRegistry!;
    config.modelRegistry = {
      ...registry,
      models: registry.models.map((entry) => (
        entry.id === 'chat'
          ? {
            ...entry,
            identity: {
              ...entry.identity,
              provider: 'anthropic',
              model: 'claude-sonnet-4-5',
              source: { type: 'anthropic' },
            },
            tuning: {
              ...(entry.tuning ?? {}),
              maxOutputTokens: 1024,
              thinkingEnabled: true,
              thinkingEffort: 'medium',
              temperature: 0.31,
              topP: 0.9,
              topK: 40,
              frequencyPenalty: 0.2,
              repetitionPenalty: 1.1,
            },
          }
          : entry
      )),
    };
    mocks.getProviders.mockReturnValue(['openrouter', 'anthropic']);
    mocks.getModels.mockImplementation((provider: string) => (
      provider === 'anthropic'
        ? [{
          id: 'claude-sonnet-4-5',
          provider: 'anthropic',
          name: 'claude-sonnet-4-5',
          api: 'anthropic-messages',
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 8192,
        }]
        : []
    ));

    const client = new LLMClient(config);

    mocks.streamSimple.mockImplementation(() => (async function* streamOk() {
      yield {
        type: 'done',
        message: {
          model: 'claude-sonnet-4-5',
          usage: { input: 7, output: 4 },
          content: [{ type: 'text', text: 'ok' }],
        },
        reason: 'stop',
      };
    })());

    await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Hello' }],
    });

    const requestOptions = mocks.streamSimple.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(requestOptions.maxTokens).toBe(1024);
    expect(requestOptions.temperature).toBe(0.31);
    expect(requestOptions.reasoning).toBe('medium');
    expect(requestOptions).not.toHaveProperty('topP');
    expect(requestOptions).not.toHaveProperty('topK');
    expect(requestOptions).not.toHaveProperty('frequencyPenalty');
    expect(requestOptions).not.toHaveProperty('repetitionPenalty');
  });

  it('maps model-hint thinking disable to no reasoning option even when effort is set', async () => {
    const client = new LLMClient(makeConfig({ openRouterApiBaseUrl: 'http://litellm.test/v1' }));
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'done' }],
      model: 'z-ai/glm-5',
      usage: { input: 5, output: 3 },
      stopReason: 'stop',
    });

    await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Reply' }],
      },
      'reasoning',
      {
        disableRetry: true,
        modelHint: {
          thinkingEnabled: false,
          thinkingEffort: 'high',
          maxTokens: 99,
        },
      },
    );

    const requestOptions = mocks.completeSimple.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(requestOptions.maxTokens).toBe(99);
    expect(requestOptions).not.toHaveProperty('reasoning');
  });
});

describe('LLMClient context routing', () => {
  beforeEach(() => {
    mocks.getModel.mockReset();
    mocks.getModels.mockReset();
    mocks.getProviders.mockReset();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.getEnvApiKey.mockReset();

    mocks.getModel.mockImplementation((provider: string, modelId: string) => ({
      id: `${provider}:${modelId}`,
      provider,
      name: modelId,
      api: 'openai-completions',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    }));
    mocks.getProviders.mockReturnValue(['openrouter']);
    mocks.getModels.mockReturnValue([]);
    mocks.getEnvApiKey.mockReturnValue(undefined);
  });

  it('routes legacy context completions to longContext primary before fallbacks', async () => {
    const client = new LLMClient(makeConfig({
      openRouterApiBaseUrl: 'http://litellm.test/v1',
      modelRoster: {
        chat: {
          model: 'chat-model',
          provider: 'openrouter',
          maxTokens: 4096,
          contextWindow: 128_000,
        },
        background: {
          model: 'background-model',
          provider: 'openrouter',
          maxTokens: 2048,
          contextWindow: 64_000,
        },
        longContext: {
          model: 'long-context-model',
          provider: 'openrouter',
          maxTokens: 8192,
          contextWindow: 256_000,
        },
      },
    }));

    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'context response' }],
      model: 'long-context-model',
      usage: { input: 14, output: 7 },
      stopReason: 'stop',
    });

    const response = await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Use long context' }],
      },
      'context',
      { disableRetry: true },
    );

    expect(response.content).toBe('context response');
    const model = mocks.completeSimple.mock.calls[0]?.[0] as { id: string };
    expect(model.id).toBe('long-context-model');
  });
});

describe('LLMClient eligibility gate', () => {
  beforeEach(() => {
    mocks.getModel.mockReset();
    mocks.getModels.mockReset();
    mocks.getProviders.mockReset();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.getEnvApiKey.mockReset();

    mocks.getModel.mockImplementation((provider: string, modelId: string) => ({
      id: `${provider}:${modelId}`,
      provider,
      name: modelId,
      api: 'openai-completions',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    }));
    mocks.getProviders.mockReturnValue(['openrouter']);
    mocks.getModels.mockReturnValue([]);
    mocks.getEnvApiKey.mockReturnValue(undefined);
  });

  it('denies background completions when required capability token is missing', async () => {
    const gate = createEligibilityGate(() => ({
      getTier: () => 'custom',
      getGrantedTokens: () => new Set(),
      has: () => false,
    }));
    const client = new LLMClient(makeConfig(), {
      eligibilityGate: gate,
    });

    await expect(client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Process memories' }],
      },
      'background',
      { disableRetry: true },
    )).rejects.toBeInstanceOf(EligibilityDeniedError);

    expect(mocks.completeSimple).not.toHaveBeenCalled();
  });

  // an52.3 remediation: the gateway multi-companion wiring pairs the LLM
  // client with a STRICT per-companion access provider. Identity comes only
  // from the server-injected eligibilityCompanionId — never from
  // agent-controlled correlation — and an absent identity fails closed.
  function makeStrictFleetEligibilityGate(input: { companionBTierFile: boolean }) {
    const root = mkdtempSync(join(tmpdir(), 'psfn-llm-strict-tier-'));
    tempDirs.push(root);
    const baseDir = join(root, 'gateway-root');
    const dirA = join(root, 'companion-a');
    const dirB = join(root, 'companion-b');
    for (const dir of [baseDir, dirA, dirB]) {
      mkdirSync(dir, { recursive: true });
    }
    // The gateway-hydrated root is autonomous: any regression that falls back
    // to the root tier would ALLOW the calls these tests expect to be denied.
    writeFileSync(join(baseDir, 'capability-tier.json'), JSON.stringify({ tier: 'autonomous', customTokens: [] }));
    writeFileSync(join(dirA, 'capability-tier.json'), JSON.stringify({ tier: 'autonomous', customTokens: [] }));
    if (input.companionBTierFile) {
      // custom tier with no tokens: lacks memory.write, so the token-gated
      // background/memory/import purposes must be denied for companion-b.
      writeFileSync(join(dirB, 'capability-tier.json'), JSON.stringify({ tier: 'custom', customTokens: [] }));
    }
    const resolver = new GatewayCapabilityTierResolver({
      baseRuntime: new CapabilityRuntime({ dataDir: baseDir }),
      multiCompanion: true,
      companionFleet: {
        persistenceRoot: root,
        workspacesRoot: join(root, 'workspaces'),
        sharedWorkspacePath: join(root, 'workspaces', 'shared'),
        companions: [
          {
            companionId: 'companion-a',
            companionDataDir: dirA,
            characterCardPath: join(dirA, 'companion.json'),
            postgresSchema: 'companion_a',
            personalWorkspacePath: join(root, 'workspaces', 'companion-a'),
          },
          {
            companionId: 'companion-b',
            companionDataDir: dirB,
            characterCardPath: join(dirB, 'companion.json'),
            postgresSchema: 'companion_b',
            personalWorkspacePath: join(root, 'workspaces', 'companion-b'),
          },
        ],
      } as unknown as ResolvedCompanionsFleetConfig,
    });
    return createEligibilityGate((companionId) => resolver.resolveAccessStrict(companionId));
  }

  const backgroundContext = {
    systemPrompt: 'System',
    messages: [{ role: 'user' as const, content: 'Process memories' }],
  };

  it('fails closed when the multi-companion eligibility identity is absent', async () => {
    const client = new LLMClient(makeConfig(), {
      eligibilityGate: makeStrictFleetEligibilityGate({ companionBTierFile: true }),
    });

    await expect(client.complete(backgroundContext, 'background', { disableRetry: true }))
      .rejects.toThrow(/authenticated companion identity/);

    expect(mocks.completeSimple).not.toHaveBeenCalled();
  });

  it('denies a token-gated purpose on the companion\'s own tier, ignoring agent-controlled correlation', async () => {
    const client = new LLMClient(makeConfig(), {
      eligibilityGate: makeStrictFleetEligibilityGate({ companionBTierFile: true }),
    });

    // Correlation carries a companionId claim AND companion_private telemetry
    // (which strips identity from correlation); neither may influence the
    // decision — only the server-injected eligibilityCompanionId does.
    await expect(client.complete(backgroundContext, 'background', {
      disableRetry: true,
      eligibilityCompanionId: 'companion-b',
      correlation: {
        companionId: 'companion-a',
        telemetryVisibility: 'companion_private',
      },
    })).rejects.toBeInstanceOf(EligibilityDeniedError);

    expect(mocks.completeSimple).not.toHaveBeenCalled();
  });

  it('fails closed (not root fallback) when the companion tier file is missing', async () => {
    const client = new LLMClient(makeConfig(), {
      eligibilityGate: makeStrictFleetEligibilityGate({ companionBTierFile: false }),
    });

    await expect(client.complete(backgroundContext, 'background', {
      disableRetry: true,
      eligibilityCompanionId: 'companion-b',
    })).rejects.toThrow(/capability-tier/);

    expect(mocks.completeSimple).not.toHaveBeenCalled();
  });

  it('allows the token-gated purpose for a companion whose own tier grants it', async () => {
    const client = new LLMClient(makeConfig(), {
      eligibilityGate: makeStrictFleetEligibilityGate({ companionBTierFile: true }),
    });
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      model: 'openrouter:background/model',
      usage: { input: 3, output: 2 },
      stopReason: 'stop',
    });

    const response = await client.complete(backgroundContext, 'background', {
      disableRetry: true,
      eligibilityCompanionId: 'companion-a',
    });

    expect(response.content).toBe('ok');
    expect(mocks.completeSimple).toHaveBeenCalledTimes(1);
  });
});

describe('LLMClient correlation metadata', () => {
  beforeEach(() => {
    mocks.getModel.mockReset();
    mocks.getModels.mockReset();
    mocks.getProviders.mockReset();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.getEnvApiKey.mockReset();

    mocks.getModel.mockImplementation((provider: string, modelId: string) => ({
      id: `${provider}:${modelId}`,
      provider,
      name: modelId,
      api: 'openai-completions',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    }));
    mocks.getProviders.mockReturnValue(['openrouter']);
    mocks.getModels.mockReturnValue([]);
    mocks.getEnvApiKey.mockReturnValue(undefined);
  });

  it('infers stable call types from purpose and channel', () => {
    expect(inferCallType('chat')).toBe('chat');
    expect(inferCallType('reasoning')).toBe('tool');
    expect(inferCallType('summary')).toBe('summary');
    expect(inferCallType('memory')).toBe('memory');
    expect(inferCallType('extraction')).toBe('memory');
    expect(inferCallType('context')).toBe('background');
    expect(inferCallType('background', 'internal:heartbeat')).toBe('scheduled');
    expect(inferCallType('background', 'discord:general')).toBe('background');
  });

  it('passes normalized correlation metadata to fallback execution', async () => {
    const runSpy = vi.spyOn(FallbackRunner.prototype, 'run');
    const client = new LLMClient(makeConfig({ openRouterApiBaseUrl: 'http://litellm.test/v1' }));
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      model: 'z-ai/glm-5',
      usage: { input: 2, output: 1 },
      stopReason: 'stop',
    });

    await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Reply' }],
        correlation: {
          turnId: 'turn-1',
          requestId: 'req-1',
          channelId: 'internal:heartbeat',
          callType: 'scheduled',
          originType: 'scheduled',
          originStage: 'health.check',
          toolCallId: 'tool-call-1',
          purpose: 'health.check',
        },
      },
      'background',
      { disableRetry: true },
    );

    const correlation = runSpy.mock.calls[0]?.[3] as Record<string, unknown>;
    expect(correlation).toMatchObject({
      turnId: 'turn-1',
      requestId: 'req-1',
      channelId: 'internal:heartbeat',
      callType: 'scheduled',
      originType: 'scheduled',
      originStage: 'health.check',
      toolCallId: 'tool-call-1',
      purpose: 'health.check',
    });

    runSpy.mockRestore();
  });

  it('routes memory completions through the dedicated memory-purpose candidate', async () => {
    const config = makeConfig({
      modelRegistry: {
        schemaVersion: 1,
        models: [
          {
            id: 'chat',
            rank: 10,
            identity: {
              provider: 'openrouter',
              model: 'chat/model',
              source: { type: 'openrouter' },
            },
            purposes: [
              { purpose: 'chat', primary: true },
              { purpose: 'summary', primary: true },
              { purpose: 'moa', primary: true },
            ],
            capabilities: { maxOutputTokens: 4096, contextWindow: 128_000 },
            tuning: { maxOutputTokens: 4096 },
          },
          {
            id: 'background',
            rank: 20,
            identity: {
              provider: 'openrouter',
              model: 'background/model',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'background', primary: true }],
            capabilities: { maxOutputTokens: 2048, contextWindow: 64_000 },
            tuning: { maxOutputTokens: 2048 },
          },
          {
            id: 'memory',
            rank: 15,
            identity: {
              provider: 'openrouter',
              model: 'memory/model',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'memory', primary: true }],
            capabilities: { maxOutputTokens: 1536, contextWindow: 96_000 },
            tuning: { maxOutputTokens: 1536, contextWindow: 96_000 },
          },
          {
            id: 'extraction',
            rank: 30,
            identity: {
              provider: 'openrouter',
              model: 'extract/model',
              source: { type: 'openrouter' },
            },
            purposes: [
              { purpose: 'extraction', primary: true },
              { purpose: 'import_processing', primary: true },
            ],
            capabilities: { maxOutputTokens: 1024, contextWindow: 64_000 },
            tuning: { maxOutputTokens: 1024 },
          },
          {
            id: 'reasoning',
            rank: 40,
            identity: {
              provider: 'openrouter',
              model: 'reason/model',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'reasoning', primary: true }],
            capabilities: { maxOutputTokens: 2048, contextWindow: 64_000 },
            tuning: { maxOutputTokens: 2048 },
          },
          {
            id: 'long-context',
            rank: 50,
            identity: {
              provider: 'openrouter',
              model: 'long/model',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'longContext', primary: true }],
            capabilities: { maxOutputTokens: 4096, contextWindow: 256_000 },
            tuning: { maxOutputTokens: 4096, contextWindow: 256_000 },
          },
          {
            id: 'vision',
            rank: 60,
            identity: {
              provider: 'openrouter',
              model: 'vision/model',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'vision', primary: true }],
            capabilities: { maxOutputTokens: 4096, contextWindow: 128_000 },
            tuning: { maxOutputTokens: 4096 },
          },
        ],
      },
    });
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(config, {
      usageRecorder,
    });
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'memory ok' }],
      model: 'openrouter:memory/model',
      usage: { input: 8, output: 5 },
      stopReason: 'stop',
    });

    await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Refresh context' }],
        correlation: {
          channelId: 'internal:heartbeat',
        },
      },
      'memory',
      { disableRetry: true },
    );

    expect(mocks.completeSimple).toHaveBeenCalledTimes(1);
    const model = mocks.completeSimple.mock.calls[0][0] as { id: string };
    expect(model.id).toBe('memory/model');
    const requestOptions = mocks.completeSimple.mock.calls[0][2] as { maxTokens: number };
    expect(requestOptions.maxTokens).toBe(1536);

    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      attribution: expect.objectContaining({
        purpose: 'memory',
        service: 'memory',
        process: 'memory',
      }),
      inputTokens: 8,
      outputTokens: 5,
    }));
  });

  it('preserves image input when a background completion is hinted to a vision-capable routed model', async () => {
    const config = makeConfig({
      openRouterApiBaseUrl: 'http://litellm.test/v1',
      modelRegistry: {
        schemaVersion: 1,
        models: [
          {
            id: 'background',
            rank: 10,
            identity: {
              provider: 'openrouter',
              model: 'background/model',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'background', primary: true }],
            capabilities: { maxOutputTokens: 1024, contextWindow: 64_000 },
            tuning: { maxOutputTokens: 1024 },
          },
          {
            id: 'vision',
            rank: 20,
            identity: {
              provider: 'openrouter',
              model: 'openrouter/google/gemini-3-flash-preview',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'vision', primary: true }],
            capabilities: {
              maxOutputTokens: 4096,
              contextWindow: 1_048_576,
              supportsVision: true,
            },
            tuning: { maxOutputTokens: 4096 },
          },
        ],
      },
    });
    const client = new LLMClient(config);
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'cat' }],
      model: 'openrouter/google/gemini-3-flash-preview',
      usage: { input: 12, output: 3 },
      stopReason: 'stop',
    });

    await client.complete(
      fromAny({
        systemPrompt: 'System',
        messages: fromAny([{
          role: 'user',
          content: [
            { type: 'text', text: 'What is in this image?' },
            { type: 'image', data: 'YmFzZTY0', mimeType: 'image/jpeg' },
          ],
        }]),
        modelHint: {
          model: 'openrouter/google/gemini-3-flash-preview',
          provider: 'openrouter',
          maxTokens: 4096,
        },
      }),
      'background',
      { disableRetry: true },
    );

    expect(mocks.completeSimple).toHaveBeenCalledTimes(1);
    const model = mocks.completeSimple.mock.calls[0][0] as { id: string; input: string[] };
    expect(model.id).toBe('openrouter/google/gemini-3-flash-preview');
    expect(model.input).toContain('image');
  });

  it('routes vision completions through the configured vision-purpose candidate', async () => {
    const config = makeConfig({
      openRouterApiBaseUrl: 'http://litellm.test/v1',
      modelRegistry: {
        schemaVersion: 1,
        models: [
          {
            id: 'background',
            rank: 10,
            identity: {
              provider: 'openrouter',
              model: 'background/model',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'background', primary: true }],
            capabilities: { maxOutputTokens: 1024, contextWindow: 64_000 },
            tuning: { maxOutputTokens: 1024 },
          },
          {
            id: 'vision',
            rank: 20,
            identity: {
              provider: 'openrouter',
              model: 'vision/model',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'vision', primary: true }],
            capabilities: {
              maxOutputTokens: 4096,
              contextWindow: 1_048_576,
              supportsVision: true,
            },
            tuning: { maxOutputTokens: 4096 },
          },
        ],
      },
    });
    const client = new LLMClient(config);
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'visible image summary' }],
      model: 'openrouter/vision/model',
      usage: { input: 12, output: 3 },
      stopReason: 'stop',
    });

    await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Describe this image.' }],
      },
      'vision',
      { disableRetry: true },
    );

    expect(mocks.completeSimple).toHaveBeenCalledTimes(1);
    const model = mocks.completeSimple.mock.calls[0][0] as { id: string; input: string[] };
    expect(model.id).toBe('vision/model');
    expect(model.input).toContain('image');
    // The vision slot's own 4096-token budget is sent; no purpose-wide 1024 clamp.
    const requestOptions = mocks.completeSimple.mock.calls[0][2] as { maxTokens: number };
    expect(requestOptions.maxTokens).toBe(4096);
  });
});

describe('LLMClient model budget gates and usage metering', () => {
  beforeEach(() => {
    mocks.getModel.mockReset();
    mocks.getModels.mockReset();
    mocks.getProviders.mockReset();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.getEnvApiKey.mockReset();

    mocks.getModel.mockImplementation((provider: string, modelId: string) => ({
      id: `${provider}:${modelId}`,
      provider,
      name: modelId,
      api: 'openai-completions',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    }));
    mocks.getProviders.mockReturnValue(['openrouter']);
    mocks.getModels.mockReturnValue([]);
    mocks.getEnvApiKey.mockReturnValue(undefined);
  });

  it('cost-accounts companion-private calls without persisting source correlation', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig(), {
      usageRecorder,
      providerCostResolver: () => ({
        providerCostEvidence: { 'body.usage.cost': { total: 0.123, currency: 'USD' } },
      }),
    });
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'private result' }],
      model: 'deepseek/deepseek-v3.2',
      usage: { input: 25, output: 5 },
      stopReason: 'stop',
    });

    await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Private background work' }],
      },
      'background',
      {
        disableRetry: true,
        correlation: {
          ...COMPANION_PRIVATE_BACKGROUND_TELEMETRY,
          turnId: 'source-turn',
          requestId: 'source-request',
          channelId: 'source-channel',
        },
      },
    );

    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledTimes(1);
    const event = usageRecorder.recordUsageEvent.mock.calls[0]?.[0];
    expect(event).toMatchObject({
      telemetryVisibility: 'companion_private',
      inputTokens: 25,
      outputTokens: 5,
      providerCostUsd: 0.123,
    });
    expect(event?.logicalCallId).not.toContain('source-request');
    expect(event).not.toHaveProperty('turnId');
    expect(event).not.toHaveProperty('requestId');
    expect(event).not.toHaveProperty('channelId');
  });

  it('uses propagated logical identity and disables nested retries when the caller owns retry sequencing', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig({ retryMaxAttempts: 3, retryBaseDelayMs: 0 }), {
      usageRecorder,
    });
    mocks.streamSimple.mockImplementation(async function* () {
      throw new Error('503 provider unavailable');
    });

    await expect(client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Stream this' }],
      modelHint: {
        model: 'z-ai/glm-5',
        provider: 'openrouter',
        pin: true,
      },
      accounting: {
        logicalCallId: 'llm:caller-operation',
        attempt: 7,
        retryOwner: 'caller',
      },
    })).rejects.toThrow('503 provider unavailable');

    expect(mocks.streamSimple).toHaveBeenCalledTimes(1);
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledTimes(1);
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      logicalCallId: 'llm:caller-operation',
      attempt: 7,
      status: 'failure',
    }));
  });

  it('records adapter fallback attempts under one logical call through the production gateway stack', async () => {
    const config = makeConfig({
      retryMaxAttempts: 0,
      retryBaseDelayMs: 0,
    });
    const baseRegistry = config.modelRegistry!;
    config.modelRegistry = {
      ...baseRegistry,
      models: [
        ...baseRegistry.models,
        {
          id: 'chat-fallback',
          rank: 20,
          identity: {
            provider: 'openrouter',
            model: 'moonshotai/kimi-k2.5',
            source: { type: 'openrouter' },
          },
          purposes: [{ purpose: 'chat', primary: false }],
          capabilities: { maxOutputTokens: 2_048, contextWindow: 128_000 },
          tuning: { maxOutputTokens: 2_048, contextWindow: 128_000 },
        },
      ],
    };
    const usageEvents: ModelUsageEventInput[] = [];
    const gatewayLlmClient = new LLMClient(config, {
      usageRecorder: {
        async recordUsageEvent(event) {
          usageEvents.push(event);
        },
      },
    });

    let providerAttempt = 0;
    mocks.streamSimple.mockImplementation(async function* (_model: unknown) {
      providerAttempt += 1;
      if (providerAttempt === 1) {
        throw new Error('403 primary unavailable');
      }
      yield {
        type: 'done',
        message: {
          model: 'moonshotai/kimi-k2.5',
          usage: { input: 7, output: 4, totalTokens: 11 },
          content: [{ type: 'text', text: 'Recovered on fallback.' }],
        },
        reason: 'stop',
      };
    });

    let receiveFromGateway: ((message: unknown) => void) | undefined;
    const serverRpc = new JSONRPCServerAndClient(
      new JSONRPCServer(),
      new JSONRPCClient(async request => {
        receiveFromGateway?.(request);
      }),
    );
    const connection: GatewayRpcConnection = Object.assign(new EventEmitter(), {
      send(message: unknown): boolean {
        void serverRpc.receiveAndSend(message);
        return true;
      },
      onMessage(handler: (message: unknown) => void): void {
        receiveFromGateway = handler;
      },
      destroy(): void {},
      get destroyed(): boolean {
        return false;
      },
    });
    const gatewayClient = new GatewayClient(connection, 2, { keepaliveIntervalMs: 60_000 });
    const runtime: GatewayMethodRuntime = {
      target: serverRpc,
      llmProvider: gatewayLlmClient,
      embeddingService: {
        dims: 2,
        async embed() {
          return new Float32Array([0, 0]);
        },
        async embedBatch() {
          return [];
        },
      },
      modelDiscovery: { getAvailableModels: vi.fn(async () => []), invalidateCache: vi.fn() },
      discordAdapter: {
        id: 'test',
        outbound: {
          textChunkLimit: 2_000,
          async sendText() {},
        },
      },
      policyConfig: { workspacePath: process.cwd() },
      workspacePath: process.cwd(),
      sessionHmacKeyring: { activeVersion: 'v1', keys: { v1: 'test' } },
      approvalBoundary: {
        listPendingConfirmations: () => [],
        listConfirmationHistory: () => [],
        resolveConfirmation: async () => ({
          id: 'noop',
          status: 'not_found',
          message: 'noop',
          executed: false,
        }),
        gate: options => options.handler,
      },
      notifyRequester(method, params) {
        receiveFromGateway?.({ jsonrpc: '2.0', method, params });
      },
      listPendingConfirmations: () => [],
      listConfirmationHistory: () => [],
      resolveConfirmation: async () => ({
        id: 'noop',
        status: 'not_found',
        message: 'noop',
        executed: false,
      }),
      sendNtfy: async () => ({ status: 'debounced', topic: 'test' }),
      getRuntimeHealth: () => ({ checkedAt: 0, services: [] }),
      nextStreamRequestId: () => 'gateway-stream-1',
      authenticatedCompanionId: () => undefined,
      llmRequestCancellation: new GatewayLLMRequestCancellation(),
      audited: (_method, handler) => handler,
    };
    registerLLMMethods(runtime);

    try {
      const streamFn = createSubstrateStreamFn(config, { transport: gatewayClient });
      const context: Context = {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'hello', timestamp: 0 }],
      };
      const stream = await streamFn(resolveModel(config, 'chat'), context, {});
      for await (const _event of stream as AsyncIterable<unknown>) {
        // Drain the public stream to completion.
      }
    } finally {
      gatewayClient.destroy();
    }

    expect(mocks.streamSimple).toHaveBeenCalledTimes(2);
    expect(usageEvents).toHaveLength(2);
    expect(usageEvents).toMatchObject([
      {
        logicalCallId: expect.stringMatching(/^llm:/),
        attempt: 1,
        status: 'failure',
        provider: 'openrouter',
        model: 'z-ai/glm-5',
      },
      {
        logicalCallId: expect.stringMatching(/^llm:/),
        attempt: 2,
        status: 'success',
        provider: 'openrouter',
        model: 'moonshotai/kimi-k2.5',
      },
    ]);
    expect(usageEvents[0]?.logicalCallId).toBe(usageEvents[1]?.logicalCallId);
  });

  it('keeps pi-ai 0.73 streaming usage buckets stable in provider cost telemetry', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig({ companionId: 'gateway-default' }), {
      usageRecorder,
      providerCostResolver: () => ({
        providerCostEvidence: { 'sse[3].usage.cost': { total: 0.95, currency: 'USD' } },
      }),
    });

    mocks.streamSimple.mockImplementation(async function* () {
      yield {
        type: 'done',
        message: {
          model: 'z-ai/glm-5',
          usage: {
            input: 176,
            output: 2,
            cacheRead: 7,
            cacheWrite: 11,
            totalTokens: 196,
            cost: 0.95,
            cost_details: { upstream_inference_cost: 19 },
          },
          content: [{ type: 'text', text: 'ok' }],
        },
        reason: 'stop',
      };
    });

    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Hello there' }],
      correlation: {
        companionId: 'companion-a',
        sessionId: 'session-openrouter-usage-1',
        turnId: 'turn-openrouter-usage-1',
        requestId: 'req-openrouter-usage-1',
        channelId: 'channel-openrouter-usage-1',
        channelType: 'api',
        callType: 'chat',
        conversationId: 'conversation-openrouter-usage-1',
        rootInitiationId: 'root-openrouter-usage-1',
      },
    });

    expect(response).toMatchObject({
      inputTokens: 176,
      outputTokens: 2,
      providerObservability: {
        routeKind: 'request_base_url',
        backendBaseUrl: 'http://litellm.test/v1',
      },
      usageDetails: {
        input: 176,
        output: 2,
        cacheRead: 7,
        cacheWrite: 11,
        totalTokens: 196,
      },
    });
    // pi-ai's own usage.cost never reaches the response or the ledger (lomm1).
    expect(response.usageDetails?.cost).toBeUndefined();
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      inputTokens: 176,
      outputTokens: 2,
      cacheReadTokens: 7,
      cacheWriteTokens: 11,
      totalTokens: 196,
      attribution: expect.objectContaining({
        companionId: 'companion-a',
        sessionId: 'session-openrouter-usage-1',
        channelId: 'channel-openrouter-usage-1',
        channelType: 'api',
        callType: 'chat',
        conversationId: 'conversation-openrouter-usage-1',
        rootInitiationId: 'root-openrouter-usage-1',
      }),
      providerCostUsd: 0.95,
      costSource: 'provider',
      metadata: expect.objectContaining({
        routeKind: 'request_base_url',
        backendProvider: 'openrouter',
        backendBaseUrl: 'http://litellm.test/v1',
        providerCost: { total: 0.95, currency: 'USD' },
        rawUsage: expect.not.objectContaining({ cost: expect.anything() }),
      }),
    }));
  });

  it('persists the charged provider surface without caller-supplied correlation metadata', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig({ companionId: 'companion-a' }), {
      usageRecorder,
    });
    mocks.streamSimple.mockImplementation(async function* () {
      yield {
        type: 'done',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 2, output: 1, totalTokens: 3 },
          content: [{ type: 'text', text: 'ok' }],
        },
        reason: 'stop',
      };
    });

    await runWithChargeContext({
      chargePolicy: makeModelChargePolicy(),
      lane: 'interactive',
      runId: 'charged-root',
    }, async () => await runWithChargedSurface('externalModelConsult', {
      details: { source: 'sandbox_llm_query' },
    }, async () => {
      await client.stream({
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Hello there' }],
        correlation: { callType: 'tool', purpose: 'repl.sandbox.llm_query' },
      });
    }));

    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      attribution: expect.objectContaining({
        chargeLane: 'interactive',
        chargeSurface: 'externalModelConsult',
        chargeEventId: expect.any(String),
        chargeRunId: 'charged-root',
        chargeRootRunId: 'charged-root',
      }),
    }));
  });

  it('normalizes raw OpenRouter streaming usage without double-counting reasoning tokens or cache writes', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig(), {
      usageRecorder,
      providerCostResolver: () => ({
        providerCostEvidence: { 'sse[3].usage.cost': { total: 0.95, currency: 'USD' } },
      }),
    });

    mocks.streamSimple.mockImplementation(async function* () {
      yield {
        type: 'done',
        message: {
          model: 'z-ai/glm-5',
          usage: {
            prompt_tokens: 194,
            completion_tokens: 2,
            completion_tokens_details: { reasoning_tokens: 1 },
            prompt_tokens_details: {
              cached_tokens: 18,
              cache_write_tokens: 11,
            },
            total_tokens: 196,
            cost: 0.95,
          },
          content: [{ type: 'text', text: 'ok' }],
        },
        reason: 'stop',
      };
    });

    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Hello there' }],
    });

    expect(response).toMatchObject({
      inputTokens: 176,
      outputTokens: 2,
      usageDetails: {
        input: 176,
        output: 2,
        cacheRead: 7,
        cacheWrite: 11,
        totalTokens: 196,
      },
    });
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      inputTokens: 176,
      outputTokens: 2,
      cacheReadTokens: 7,
      cacheWriteTokens: 11,
      totalTokens: 196,
      providerCostUsd: 0.95,
    }));
  });

  it('normalizes OpenRouter completion usage accounting into provider cost telemetry', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig(), {
      usageRecorder,
      providerCostResolver: () => ({
        providerCostEvidence: { 'jsonBody.usage.cost': { total: 0.123, currency: 'USD' } },
      }),
    });

    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'done' }],
      model: 'deepseek/deepseek-v3.2',
      usage: {
        prompt_tokens: 25,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 3 },
        total_tokens: 30,
        cost: 0.123,
      },
      stopReason: 'stop',
    });

    const response = await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Summarize this quickly' }],
      },
      'background',
      { disableRetry: true },
    );

    expect(response).toMatchObject({
      inputTokens: 22,
      outputTokens: 5,
      usageDetails: {
        input: 22,
        output: 5,
        cacheRead: 3,
        cacheWrite: 0,
        totalTokens: 30,
      },
    });
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      callKind: 'completion',
      inputTokens: 22,
      outputTokens: 5,
      cacheReadTokens: 3,
      totalTokens: 30,
      providerCostUsd: 0.123,
      costSource: 'provider',
      metadata: expect.objectContaining({
        routeKind: 'request_base_url',
        backendProvider: 'openrouter',
        backendBaseUrl: 'http://litellm.test/v1',
      }),
    }));
  });

  it('records failed and successful fallback attempts under one logical call', async () => {
    const config = makeConfig({ retryMaxAttempts: 0, openRouterApiBaseUrl: 'http://litellm.test/v1' });
    config.modelRegistry = {
      schemaVersion: 1,
      models: [
        {
          id: 'requested-primary',
          rank: 10,
          identity: {
            provider: 'openrouter',
            model: 'primary-model',
            source: { type: 'openrouter' },
          },
          purposes: [{ purpose: 'background', primary: true }],
          capabilities: { maxOutputTokens: 1024, contextWindow: 128_000 },
          tuning: { maxOutputTokens: 1024 },
          cost: {
            inputPer1MUsd: 2,
            outputPer1MUsd: 8,
            cacheReadPer1MUsd: 0.2,
            cacheWritePer1MUsd: 2.5,
            currency: 'USD',
          },
        },
        {
          id: 'routed-fallback',
          rank: 20,
          identity: {
            provider: 'openrouter',
            model: 'fallback-model',
            source: { type: 'openrouter' },
          },
          purposes: [{ purpose: 'background', primary: false }],
          capabilities: { maxOutputTokens: 1024, contextWindow: 128_000 },
          tuning: { maxOutputTokens: 1024 },
          cost: {
            inputPer1MUsd: 1,
            outputPer1MUsd: 4,
            cacheReadPer1MUsd: 0.1,
            cacheWritePer1MUsd: 1.25,
            currency: 'USD',
          },
        },
      ],
    };
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    let recordedAttempts = 0;
    const client = new LLMClient(config, {
      usageRecorder,
      // Only the fallback's answer carried a wire cost.
      providerCostResolver: () => (++recordedAttempts === 2
        ? { providerCostEvidence: { 'jsonBody.usage.cost': { total: 0.25, currency: 'USD' } } }
        : undefined),
    });
    mocks.completeSimple
      .mockRejectedValueOnce(new Error('503 primary unavailable'))
      .mockResolvedValueOnce({
        content: [{ type: 'text', text: 'done' }],
        model: 'fallback-model',
        usage: {
          input: 10,
          output: 5,
          cacheRead: 3,
          cacheWrite: 2,
          totalTokens: 20,
        },
        stopReason: 'stop',
      });

    await client.complete({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Do the work' }],
      correlation: {
        requestId: 'request-fallback-accounting',
        callType: 'background',
      },
    }, 'background', { disableRetry: true });

    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledTimes(2);
    const [failed, succeeded] = usageRecorder.recordUsageEvent.mock.calls.map(call => call[0]);
    expect(failed).toMatchObject({
      attempt: 1,
      status: 'failure',
      settlement: 'unknown',
      provider: 'openrouter',
      model: 'primary-model',
      requestedProvider: 'openrouter',
      requestedModel: 'primary-model',
      costSource: 'none',
    });
    expect(succeeded).toMatchObject({
      attempt: 2,
      status: 'success',
      settlement: 'complete',
      provider: 'openrouter',
      model: 'fallback-model',
      requestedProvider: 'openrouter',
      requestedModel: 'primary-model',
      providerCost: { total: 0.25, currency: 'USD' },
      effectiveCost: { total: 0.25, currency: 'USD' },
      costSource: 'provider',
    });
    expect(failed.logicalCallId).toBe(succeeded.logicalCallId);
    expect(succeeded.estimatedCost).toEqual({
      input: 0.00001,
      output: 0.00002,
      cacheRead: 0.0000003,
      cacheWrite: 0.0000025,
      total: 0.0000328,
      currency: 'USD',
    });
  });

  describe('provider stop reasons on completions (Kimi empty-response triage)', () => {
    function twoCandidateConfig() {
      const config = makeConfig({ retryMaxAttempts: 0, openRouterApiBaseUrl: 'http://litellm.test/v1' });
      const entry = (id: string, model: string, primary: boolean, rank: number) => ({
        id,
        rank,
        identity: { provider: 'openrouter', model, source: { type: 'openrouter' } },
        purposes: [{ purpose: 'background' as const, primary }],
        capabilities: { maxOutputTokens: 1024, contextWindow: 128_000 },
        tuning: { maxOutputTokens: 1024 },
        cost: { inputPer1MUsd: 0, outputPer1MUsd: 0, cacheReadPer1MUsd: 0, cacheWritePer1MUsd: 0, currency: 'USD' },
      });
      config.modelRegistry = {
        schemaVersion: 1,
        models: [entry('primary', 'primary-model', true, 10), entry('fallback', 'fallback-model', false, 20)],
      };
      return config;
    }
    const fallbackReply = {
      content: [{ type: 'text', text: 'done' }],
      model: 'fallback-model',
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0 } },
      stopReason: 'stop',
    };
    const request = {
      systemPrompt: 'System',
      messages: [{ role: 'user' as const, content: 'Do the work' }],
      correlation: { requestId: 'request-stop-reason', callType: 'background' as const },
    };

    it('fails an empty completion over to the next candidate', async () => {
      const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
      const client = new LLMClient(twoCandidateConfig(), { usageRecorder });
      mocks.completeSimple
        .mockResolvedValueOnce({
          content: [{ type: 'thinking', thinking: 'reasoning only' }],
          model: 'primary-model',
          usage: { input: 30, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 42, cost: { total: 0 } },
          stopReason: 'stop',
        })
        .mockResolvedValueOnce(fallbackReply);
      const response = await client.complete(request, 'background', { disableRetry: true });
      expect(response.content).toBe('done');
      const [failed] = usageRecorder.recordUsageEvent.mock.calls.map(call => call[0]);
      expect(failed).toMatchObject({ status: 'failure', model: 'primary-model', stopReason: 'stop' });
      expect(failed.errorMessage).toContain('contained no text or tool calls');
    });

    it('reports a resolved provider error with its own detail and fails over', async () => {
      const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
      const client = new LLMClient(twoCandidateConfig(), { usageRecorder });
      mocks.completeSimple
        .mockResolvedValueOnce({
          content: [],
          model: 'primary-model',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
          stopReason: 'error',
          errorMessage: '429 too many concurrent requests',
        })
        .mockResolvedValueOnce(fallbackReply);
      const response = await client.complete(request, 'background', { disableRetry: true });
      expect(response.content).toBe('done');
      const [failed] = usageRecorder.recordUsageEvent.mock.calls.map(call => call[0]);
      expect(failed).toMatchObject({ status: 'failure', stopReason: 'error' });
      expect(failed.errorMessage).toContain('429 too many concurrent requests');
      expect(failed.errorMessage).not.toContain('contained no text');
    });

    it('charges an aborted attempt on a priced model the prompt it sent, never its output cap or unknown (lomm1)', async () => {
      const config = twoCandidateConfig();
      config.modelRegistry!.models = config.modelRegistry!.models.map(entry => ({
        ...entry,
        cost: { inputPer1MUsd: 1, outputPer1MUsd: 4, cacheReadPer1MUsd: 0.1, cacheWritePer1MUsd: 1, currency: 'USD' },
      }));
      const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
      const client = new LLMClient(config, { usageRecorder });
      mocks.completeSimple.mockImplementationOnce(async (_model: unknown, _context: unknown, options?: { onPayload?: (payload: unknown) => unknown }) => {
        // The request left: pi-ai hands the payload over immediately before sending it.
        await options?.onPayload?.({});
        return {
          content: [],
          model: 'primary-model',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
          stopReason: 'aborted',
          errorMessage: 'Request was aborted',
        };
      });
      await expect(client.complete(request, 'background', { disableRetry: true }))
        .rejects.toMatchObject({ name: 'AbortError' });
      const [failed] = usageRecorder.recordUsageEvent.mock.calls.map(call => call[0]);
      // The request was dispatched and ended without output: its prompt is
      // charged at $1/M. The 1024-token output cap ($0.0041 at $4/M) is never
      // booked: no output was produced.
      expect(failed.metadata).toMatchObject({ unreportedAttemptCharge: 'input_bound' });
      expect(failed.estimatedCost?.total).toBeGreaterThan(0);
      expect(failed.estimatedCost?.total).toBeLessThan(0.001);
      expect(failed.costSource).toBe('estimate');
    });

    it('reports a resolved abort as an abort, not an empty response, and does not fall back', async () => {
      const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
      const client = new LLMClient(twoCandidateConfig(), { usageRecorder });
      mocks.completeSimple.mockResolvedValueOnce({
        content: [],
        model: 'primary-model',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
        stopReason: 'aborted',
        errorMessage: 'Request was aborted',
      });
      await expect(client.complete(request, 'background', { disableRetry: true }))
        .rejects.toMatchObject({ name: 'AbortError' });
      expect(mocks.completeSimple).toHaveBeenCalledTimes(1);
      const [failed] = usageRecorder.recordUsageEvent.mock.calls.map(call => call[0]);
      expect(failed).toMatchObject({ status: 'failure', stopReason: 'aborted', errorCode: 'AbortError' });
    });
  });

  it('settles a stream failure after emitted text as one partial attempt', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig({ retryMaxAttempts: 0 }), {
      usageRecorder,
    });
    mocks.streamSimple.mockImplementation(async function* () {
      yield { type: 'text_delta', delta: 'partial provider output' };
      yield {
        type: 'error',
        error: { errorMessage: 'provider stream disconnected' },
      };
    });

    await expect(client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Stream this' }],
      correlation: {
        requestId: 'request-partial-stream',
        callType: 'chat',
      },
    })).rejects.toThrow('provider stream disconnected');

    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledTimes(1);
    const event = usageRecorder.recordUsageEvent.mock.calls[0]?.[0];
    expect(event).toMatchObject({
      attempt: 1,
      status: 'failure',
      settlement: 'partial',
      provider: 'openrouter',
      model: 'z-ai/glm-5',
      requestedProvider: 'openrouter',
      requestedModel: 'z-ai/glm-5',
      costSource: 'none',
      metadata: expect.objectContaining({
        partialOutputChars: 23,
      }),
    });
    expect(event.inputTokens).toBeGreaterThan(0);
    expect(event.outputTokens).toBeGreaterThan(0);
    expect(event.totalTokens).toBe(
      event.inputTokens + event.outputTokens + event.cacheReadTokens + event.cacheWriteTokens,
    );
  });

  it('records a completed provider response with malformed usage as failed unknown economics', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig({ retryMaxAttempts: 0 }), {
      usageRecorder,
    });
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'provider returned content' }],
      model: 'z-ai/glm-5',
      usage: { bananas: 7 },
      stopReason: 'stop',
    });

    await expect(client.complete({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Complete this' }],
    }, 'background', { disableRetry: true })).rejects.toThrow('Unsupported provider usage shape');

    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledTimes(1);
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      attempt: 1,
      status: 'failure',
      settlement: 'complete',
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costSource: 'none',
      errorMessage: 'Unsupported provider usage shape',
      metadata: expect.objectContaining({
        malformedRawUsage: { bananas: 7 },
      }),
    }));
  });

  it('settles late gateway-captured provider cost into the durable attempt', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig({ retryMaxAttempts: 0 }), {
      usageRecorder,
      providerCostResolver: () => ({
        providerCost: { total: 0.42, currency: 'USD' },
        providerCostEvidence: {
          gatewayCapture: { total: 0.42, currency: 'USD' },
        },
      }),
    });
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'done' }],
      model: 'deepseek/deepseek-v3.2',
      usage: { input: 20, output: 4, totalTokens: 24 },
      stopReason: 'stop',
    });

    await client.complete({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Complete this' }],
    }, 'background', { disableRetry: true });

    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      providerCost: { total: 0.42, currency: 'USD' },
      effectiveCost: { total: 0.42, currency: 'USD' },
      providerCostUsd: 0.42,
      effectiveCostUsd: 0.42,
      costSource: 'provider',
    }));
  });

  it.each(['completion', 'stream'] as const)('retains %s serving-provider evidence in response and usage metadata', async (kind) => {
    const usageRecorder = { recordUsageEvent: vi.fn(async (_event: ModelUsageEventInput) => undefined) };
    const client = new LLMClient(makeConfig({ retryMaxAttempts: 0 }), {
      usageRecorder,
      providerCostResolver: consumeActiveGatewayCapturedProviderCostEvidence,
    });
    const providerResponse = { responseId: 'gen-attribution-test', servingProvider: 'Together' };
    const message = {
      responseId: providerResponse.responseId,
      content: [{ type: 'text', text: 'private response' }],
      model: 'deepseek/deepseek-v3.2',
      usage: { input: 20, output: 4, totalTokens: 24 },
      stopReason: 'stop',
    };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      id: message.responseId,
      provider: providerResponse.servingProvider,
      choices: [{ message: { content: 'private response' } }],
    })));
    mocks.completeSimple.mockImplementation(async () => {
      await fetch('https://provider.test/completion');
      return message;
    });
    mocks.streamSimple.mockImplementation(async function* () {
      await fetch('https://provider.test/stream');
      yield { type: 'done', reason: 'stop', message };
    });
    try {
      const { result } = await withGatewayLLMCostCapture(async () => {
        const context = { systemPrompt: 'private prompt', messages: [] };
        return kind === 'completion'
          ? await client.complete(context, 'background', { disableRetry: true })
          : await client.stream(context);
      });
      expect(result.providerObservability).toMatchObject({ backendProvider: 'openrouter', providerResponse });
      expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
        provider: 'openrouter',
        metadata: expect.objectContaining({ backendProvider: 'openrouter', providerResponse }),
      }));
      expect(JSON.stringify(usageRecorder.recordUsageEvent.mock.calls)).not.toContain('private response');
      expect(JSON.stringify(usageRecorder.recordUsageEvent.mock.calls)).not.toContain('private prompt');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('retains a partial stream generation ID without guessing its serving provider', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async (_event: ModelUsageEventInput) => undefined) };
    const client = new LLMClient(makeConfig({ retryMaxAttempts: 0 }), { usageRecorder });
    mocks.streamSimple.mockImplementation(async function* () {
      yield { type: 'text_delta', delta: 'partial', partial: { responseId: 'gen-partial' } };
      throw new Error('stream disconnected');
    });
    await expect(client.stream({ systemPrompt: 'System', messages: [] })).rejects.toThrow('stream disconnected');
    expect(usageRecorder.recordUsageEvent.mock.calls[0]?.[0].metadata?.providerResponse)
      .toEqual({ responseId: 'gen-partial' });
  });

  it.each(['completion', 'stream'] as const)('does not reuse failed %s attribution on a retry with missing metadata', async (kind) => {
    const usageRecorder = { recordUsageEvent: vi.fn(async (_event: ModelUsageEventInput) => undefined) };
    const providerResponse = { responseId: 'gen-failed', servingProvider: 'Together' };
    const client = new LLMClient(makeConfig({ retryMaxAttempts: 2, retryBaseDelayMs: 0 }), {
      usageRecorder,
      providerCostResolver: vi.fn()
        .mockReturnValueOnce({ providerCostEvidence: {}, providerResponse })
        .mockReturnValue(undefined),
    });
    const message = {
      content: [{ type: 'text', text: 'success' }],
      model: 'deepseek/deepseek-v3.2',
      usage: { input: 20, output: 4, totalTokens: 24 },
      stopReason: 'stop',
    };
    mocks.completeSimple.mockRejectedValueOnce(new Error('503 provider unavailable')).mockResolvedValue(message);
    mocks.streamSimple.mockImplementationOnce(async function* () {
      yield { type: 'start', partial: { responseId: 'gen-failed' } };
      throw new Error('503 provider unavailable');
    }).mockImplementation(async function* () {
      yield { type: 'done', reason: 'stop', message };
    });
    const context = { systemPrompt: 'System', messages: [] };
    const result = kind === 'completion'
      ? await client.complete(context, 'background')
      : await client.stream(context);
    const events = usageRecorder.recordUsageEvent.mock.calls.map(([event]) => event);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ status: 'failure', metadata: { providerResponse } });
    expect(events[1]?.metadata?.providerResponse).toBeUndefined();
    expect(result.providerObservability?.providerResponse).toBeUndefined();
  });

  it('books the gateway-captured wire cost, never pi-ai\'s calculated usage cost (lomm1)', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig({ retryMaxAttempts: 0 }), {
      usageRecorder,
      providerCostResolver: () => ({
        providerCost: { total: 0.42, currency: 'USD' },
        providerCostEvidence: {
          gatewayCapture: { total: 0.42, currency: 'USD' },
        },
      }),
    });
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'done' }],
      model: 'deepseek/deepseek-v3.2',
      usage: {
        input: 20,
        output: 4,
        totalTokens: 24,
        // pi-ai's calculateCost() over its catalogue snapshot, not the bill.
        cost: { total: 0.21, currency: 'USD' },
      },
      stopReason: 'stop',
    });

    await client.complete({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Complete this' }],
    }, 'background', { disableRetry: true });

    const event = usageRecorder.recordUsageEvent.mock.calls[0]?.[0];
    expect(event).toMatchObject({
      settlement: 'complete',
      costSource: 'provider',
      providerCostUsd: 0.42,
      effectiveCostUsd: 0.42,
      metadata: expect.objectContaining({
        providerCostEvidence: { gatewayCapture: { total: 0.42, currency: 'USD' } },
      }),
    });
    expect(event.metadata).not.toHaveProperty('providerCostEvidenceConflict');
  });

  it('keeps malformed gateway cost evidence unresolved instead of estimating a complete attempt', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig({ retryMaxAttempts: 0 }), {
      usageRecorder,
      providerCostResolver: () => ({
        providerCostEvidence: {},
        providerCostEvidenceConflict: { fields: ['header.x-litellm-response-cost'] },
      }),
    });
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'done' }],
      model: 'deepseek/deepseek-v3.2',
      usage: { input: 20, output: 4, totalTokens: 24 },
      stopReason: 'stop',
    });

    await client.complete({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Complete this' }],
    }, 'background', { disableRetry: true });

    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      settlement: 'partial',
      providerCost: {},
      metadata: expect.objectContaining({
        providerCostEvidenceConflict: { fields: ['header.x-litellm-response-cost'] },
      }),
    }));
  });

  it('ignores pi-ai\'s usage cost entirely, even when it is malformed (lomm1)', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig({ retryMaxAttempts: 0 }), {
      usageRecorder,
    });
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'done' }],
      model: 'deepseek/deepseek-v3.2',
      usage: {
        input: 20,
        output: 4,
        totalTokens: 24,
        cost: { total: 'not-money', currency: 'USD' },
      },
      stopReason: 'stop',
    });

    await client.complete({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Complete this' }],
    }, 'background', { disableRetry: true });

    const event = usageRecorder.recordUsageEvent.mock.calls[0]?.[0];
    expect(event).toMatchObject({ settlement: 'complete', providerCost: {} });
    expect(event.costSource).not.toBe('provider');
    expect(event.metadata).not.toHaveProperty('providerCostEvidenceConflict');
    expect(event.metadata.rawUsage).not.toHaveProperty('cost');
  });

  it('skips budget-blocked primary candidate and falls back to secondary chat candidate', async () => {
    const config = makeConfig();
    const baseRegistry = config.modelRegistry!;
    config.modelRegistry = {
      ...baseRegistry,
      budgetPolicy: {
        enabled: true,
        dailyUsdLimit: 0.001,
        monthlyUsdLimit: 1,
        currency: 'USD',
      },
      models: [
        ...baseRegistry.models.map((entry) => (
          entry.id === 'chat'
            ? {
              ...entry,
              cost: { inputPer1MUsd: 100, outputPer1MUsd: 100, currency: 'USD' },
            }
            : entry
        )),
        {
          id: 'chat-fallback',
          rank: 500,
          identity: {
            provider: 'openrouter',
            model: 'openai/gpt-4.1-mini',
            source: { type: 'openrouter' },
          },
          purposes: [
            { purpose: 'chat', primary: false },
          ],
          capabilities: {
            maxOutputTokens: 2048,
            contextWindow: 128_000,
          },
          tuning: {
            maxOutputTokens: 2048,
          },
          cost: {
            inputPer1MUsd: 0.01,
            outputPer1MUsd: 0.01,
            currency: 'USD',
          },
        },
      ],
    };
    const blockedEvents: Array<Record<string, unknown>> = [];
    const client = new LLMClient(config, {
      onBudgetBlocked: (event) => blockedEvents.push(event as unknown as Record<string, unknown>),
      usageBudgetQuery: {
        async getModelBudgetSpend() {
          return {
            dayKey: '2026-07-13',
            monthKey: '2026-07',
            dailyEstimatedCostUsd: 0,
            monthlyEstimatedCostUsd: 0,
            dailyUnknownCostAttempts: 0,
            monthlyUnknownCostAttempts: 0,
          };
        },
      },
    });

    mocks.streamSimple.mockImplementation((model: { id: string }) => (async function* streamOk() {
      yield {
        type: 'done',
        message: {
          model: model.id,
          usage: { input: 5, output: 3 },
          content: [{ type: 'text', text: 'ok' }],
        },
        reason: 'stop',
      };
    })());

    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Hello there' }],
      correlation: {
        turnId: 'turn-budget-1',
        requestId: 'req-budget-1',
        channelId: 'channel-budget-1',
        callType: 'chat',
        originType: 'chat',
        originStage: 'agent.turn.prompt',
      },
    });

    expect(response.content).toBe('ok');
    expect(mocks.streamSimple).toHaveBeenCalledTimes(1);
    const selectedModel = mocks.streamSimple.mock.calls[0]?.[0] as { id: string };
    expect(selectedModel.id).toBe('openai/gpt-4.1-mini');
    expect(blockedEvents).toHaveLength(1);
    expect(blockedEvents[0]).toMatchObject({
      reason: 'daily_budget_exceeded',
      purpose: 'chat',
      provider: 'openrouter',
      model: 'z-ai/glm-5',
      service: 'chat',
      process: 'agent.turn.prompt',
      turnId: 'turn-budget-1',
      requestId: 'req-budget-1',
      channelId: 'channel-budget-1',
      callType: 'chat',
      originType: 'chat',
      originStage: 'agent.turn.prompt',
      budget: {
        dailyLimitUsd: 0.001,
        monthlyLimitUsd: 1,
        dayKey: expect.any(String),
        monthKey: expect.any(String),
        dailySpentUsd: expect.any(Number),
        monthlySpentUsd: expect.any(Number),
      },
      estimatedRequestCostUsd: expect.any(Number),
    });
    expect((blockedEvents[0].estimatedRequestCostUsd as number)).toBeGreaterThan(0);
  });

  it('continues tracking-only calls while emitting the configured threshold event', async () => {
    const config = makeConfig();
    const baseRegistry = config.modelRegistry!;
    config.modelRegistry = {
      ...baseRegistry,
      budgetPolicy: {
        enabled: false,
        dailyUsdLimit: 0.001,
        monthlyUsdLimit: 1,
        currency: 'USD',
      },
      models: baseRegistry.models.map((entry) => (
        entry.id === 'chat'
          ? {
            ...entry,
            cost: { inputPer1MUsd: 100, outputPer1MUsd: 100, currency: 'USD' },
          }
          : entry
      )),
    };
    const thresholdEvents: Array<Record<string, unknown>> = [];
    const blockedEvents: Array<Record<string, unknown>> = [];
    const client = new LLMClient(config, {
      onBudgetThresholdExceeded: event => (
        thresholdEvents.push(event as unknown as Record<string, unknown>)
      ),
      onBudgetBlocked: event => blockedEvents.push(event as unknown as Record<string, unknown>),
      usageBudgetQuery: {
        async getModelBudgetSpend() {
          return {
            dayKey: '2026-07-13',
            monthKey: '2026-07',
            dailyEstimatedCostUsd: 0.001,
            monthlyEstimatedCostUsd: 0.01,
            dailyUnknownCostAttempts: 0,
            monthlyUnknownCostAttempts: 0,
          };
        },
      },
    });

    mocks.streamSimple.mockImplementation(() => (async function* streamOk() {
      yield {
        type: 'done',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 5, output: 3 },
          content: [{ type: 'text', text: 'continued' }],
        },
        reason: 'stop',
      };
    })());

    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Continue in tracking mode' }],
    });

    expect(response.content).toBe('continued');
    expect(mocks.streamSimple).toHaveBeenCalledOnce();
    expect(blockedEvents).toHaveLength(0);
    expect(thresholdEvents).toEqual([
      expect.objectContaining({
        reason: 'daily_budget_exceeded',
        enforcementEnabled: false,
      }),
    ]);
  });

  it('attributes a companion-private call to its companion for a fleet budget query (ygx6f)', async () => {
    const config = makeConfig();
    config.modelRegistry = {
      ...config.modelRegistry!,
      budgetPolicy: { enabled: true, dailyUsdLimit: 10, monthlyUsdLimit: 100, currency: 'USD' },
      models: config.modelRegistry!.models.map(entry => ({
        ...entry,
        cost: { inputPer1MUsd: 0, outputPer1MUsd: 0, currency: 'USD' },
      })),
    };
    const scopes: unknown[] = [];
    const client = new LLMClient(config, {
      usageBudgetQuery: {
        async getModelBudgetSpend(_nowMs, scope) {
          scopes.push(scope);
          // Mirrors the fleet store: an unattributed budget query fails closed.
          if (!scope?.companionId) {
            throw new Error('Fleet model budget queries require an explicit companionId');
          }
          return {
            dayKey: '2026-09-25',
            monthKey: '2026-09',
            dailyEstimatedCostUsd: 0,
            monthlyEstimatedCostUsd: 0,
            dailyUnknownCostAttempts: 0,
            monthlyUnknownCostAttempts: 0,
          };
        },
      },
    });
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'private decision' }],
      model: 'deepseek/deepseek-v3.2',
      usage: { input: 25, output: 5, cost: 0 },
      stopReason: 'stop',
    });

    await expect(client.complete(
      { systemPrompt: 'System', messages: [{ role: 'user', content: 'Private background work' }] },
      'background',
      {
        disableRetry: true,
        correlation: { ...COMPANION_PRIVATE_BACKGROUND_TELEMETRY, companionId: 'companion-b', turnId: 'source-turn' },
      },
    )).resolves.toMatchObject({ content: 'private decision' });
    expect(scopes[0]).toMatchObject({ companionId: 'companion-b' });
  });

  it('stops all fallback candidates when canonical budget accounting is unavailable', async () => {
    const config = makeConfig();
    const baseRegistry = config.modelRegistry!;
    config.modelRegistry = {
      ...baseRegistry,
      budgetPolicy: {
        enabled: true,
        dailyUsdLimit: 10,
        monthlyUsdLimit: 100,
        currency: 'USD',
      },
      models: [
        ...baseRegistry.models,
        {
          id: 'chat-fallback-accounting-unavailable',
          rank: 500,
          identity: {
            provider: 'openrouter',
            model: 'openai/gpt-4.1-mini',
            source: { type: 'openrouter' },
          },
          purposes: [{ purpose: 'chat', primary: false }],
          capabilities: { maxOutputTokens: 2048, contextWindow: 128_000 },
          tuning: { maxOutputTokens: 2048 },
          cost: { inputPer1MUsd: 0.01, outputPer1MUsd: 0.01, currency: 'USD' },
        },
      ],
    };
    const blockedEvents: Array<Record<string, unknown>> = [];
    const client = new LLMClient(config, {
      onBudgetBlocked: event => blockedEvents.push(event as unknown as Record<string, unknown>),
    });

    await expect(client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Do not call a provider' }],
    })).rejects.toThrow('accounting_unavailable');

    expect(mocks.streamSimple).not.toHaveBeenCalled();
    expect(blockedEvents).toHaveLength(1);
    expect(blockedEvents[0]).toMatchObject({ reason: 'accounting_unavailable' });
  });

  it('falls back to a secondary chat candidate when the primary stream returns no text', async () => {
    const config = makeConfig({
      primaryModel: 'ChatGPTN',
      primaryProvider: 'openrouter',
      openRouterApiBaseUrl: 'http://litellm.test/v1',
      modelRoster: {
        chat: { model: 'ChatGPTN', provider: 'openrouter', maxTokens: 4096, contextWindow: 128_000 },
        background: { model: 'deepseek/deepseek-v3.2', provider: 'openrouter', maxTokens: 8192 },
      },
      modelRegistry: {
        schemaVersion: 1,
        models: [
          {
            id: 'chatgptn-primary',
            rank: 10,
            identity: {
              provider: 'openrouter',
              model: 'ChatGPTN',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'chat', primary: true }],
            capabilities: {
              maxOutputTokens: 4096,
              contextWindow: 128_000,
            },
            tuning: {
              maxOutputTokens: 4096,
            },
          },
          {
            id: 'openai-nano-fallback',
            rank: 20,
            identity: {
              provider: 'openrouter',
              model: 'openai/gpt-5.4-nano',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'chat', primary: false }],
            capabilities: {
              maxOutputTokens: 2048,
              contextWindow: 128_000,
            },
            tuning: {
              maxOutputTokens: 2048,
            },
          },
        ],
      },
    });
    const client = new LLMClient(config, {
    });

    mocks.streamSimple.mockImplementation((model: { id: string }) => (async function* streamByModel() {
      if (model.id === 'ChatGPTN') {
        yield {
          type: 'done',
          message: {
            model: 'ChatGPTN',
            usage: { input: 10, output: 0 },
            content: [],
          },
          reason: 'stop',
        };
        return;
      }

      yield {
        type: 'done',
        message: {
          model: model.id,
          usage: { input: 8, output: 4 },
          content: [{ type: 'text', text: 'Recovered on nano.' }],
        },
        reason: 'stop',
      };
    })());

    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Hello there' }],
      correlation: {
        turnId: 'turn-empty-primary-1',
        requestId: 'req-empty-primary-1',
        channelId: 'channel-empty-primary-1',
        callType: 'chat',
        originType: 'chat',
        originStage: 'agent.turn.prompt',
      },
    });

    expect(response.content).toBe('Recovered on nano.');
    expect(response.model).toBe('openai/gpt-5.4-nano');
    expect(mocks.streamSimple).toHaveBeenCalledTimes(2);
    expect(mocks.streamSimple.mock.calls.map(call => (call[0] as { id: string }).id)).toEqual([
      'ChatGPTN',
      'openai/gpt-5.4-nano',
    ]);
  });

  it('fails over from unreachable ChatGPTN without retrying the same stream candidate', async () => {
    const config = makeConfig({
      primaryModel: 'ChatGPTN',
      primaryProvider: 'openrouter',
      openRouterApiBaseUrl: 'http://litellm.test/v1',
      modelRoster: {
        chat: { model: 'ChatGPTN', provider: 'openrouter', maxTokens: 4096, contextWindow: 128_000 },
        background: { model: 'deepseek/deepseek-v3.2', provider: 'openrouter', maxTokens: 8192 },
      },
      modelRegistry: {
        schemaVersion: 1,
        models: [
          {
            id: 'chatgptn-primary',
            rank: 10,
            identity: {
              provider: 'openrouter',
              model: 'ChatGPTN',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'chat', primary: true }],
            capabilities: {
              maxOutputTokens: 4096,
              contextWindow: 128_000,
            },
            tuning: {
              maxOutputTokens: 4096,
            },
          },
          {
            id: 'openai-nano-fallback',
            rank: 20,
            identity: {
              provider: 'openrouter',
              model: 'openai/gpt-5.4-nano',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'chat', primary: false }],
            capabilities: {
              maxOutputTokens: 2048,
              contextWindow: 128_000,
            },
            tuning: {
              maxOutputTokens: 2048,
            },
          },
        ],
      },
    });
    const client = new LLMClient(config, {
    });

    mocks.streamSimple.mockImplementation((model: { id: string }) => (async function* streamByModel() {
      if (model.id === 'ChatGPTN') {
        throw new Error(
          '500 litellm.InternalServerError: OpenAIException - Connection error. '
          + 'Cannot connect to host 192.168.1.43:8000 ssl:default',
        );
      }

      yield {
        type: 'done',
        message: {
          model: model.id,
          usage: { input: 8, output: 4 },
          content: [{ type: 'text', text: 'Recovered on nano.' }],
        },
        reason: 'stop',
      };
    })());

    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Hello there' }],
      correlation: {
        turnId: 'turn-unreachable-primary-1',
        requestId: 'req-unreachable-primary-1',
        channelId: 'channel-unreachable-primary-1',
        callType: 'chat',
        originType: 'chat',
        originStage: 'agent.turn.prompt',
      },
    });
    const secondResponse = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Second hello' }],
      correlation: {
        turnId: 'turn-unreachable-primary-2',
        requestId: 'req-unreachable-primary-2',
        channelId: 'channel-unreachable-primary-1',
        callType: 'chat',
        originType: 'chat',
        originStage: 'agent.turn.prompt',
      },
    });

    expect(response.content).toBe('Recovered on nano.');
    expect(secondResponse.content).toBe('Recovered on nano.');
    expect(mocks.streamSimple.mock.calls.map(call => (call[0] as { id: string }).id)).toEqual([
      'ChatGPTN',
      'openai/gpt-5.4-nano',
      'openai/gpt-5.4-nano',
    ]);
  });

  it('falls back without streaming leading provider template artifacts from the primary model', async () => {
    const config = makeConfig({
      primaryModel: 'ChatGPTN',
      primaryProvider: 'openrouter',
      openRouterApiBaseUrl: 'http://litellm.test/v1',
      modelRoster: {
        chat: { model: 'ChatGPTN', provider: 'openrouter', maxTokens: 4096, contextWindow: 128_000 },
        background: { model: 'deepseek/deepseek-v3.2', provider: 'openrouter', maxTokens: 8192 },
      },
      modelRegistry: {
        schemaVersion: 1,
        models: [
          {
            id: 'chatgptn-primary',
            rank: 10,
            identity: {
              provider: 'openrouter',
              model: 'ChatGPTN',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'chat', primary: true }],
            capabilities: {
              maxOutputTokens: 4096,
              contextWindow: 128_000,
            },
            tuning: {
              maxOutputTokens: 4096,
            },
          },
          {
            id: 'openai-nano-fallback',
            rank: 20,
            identity: {
              provider: 'openrouter',
              model: 'openai/gpt-5.4-nano',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'chat', primary: false }],
            capabilities: {
              maxOutputTokens: 2048,
              contextWindow: 128_000,
            },
            tuning: {
              maxOutputTokens: 2048,
            },
          },
        ],
      },
    });
    const client = new LLMClient(config, {
    });

    mocks.streamSimple.mockImplementation((model: { id: string }) => (async function* streamByModel() {
      if (model.id === 'ChatGPTN') {
        yield { type: 'text_delta', delta: '<｜begin' };
        yield { type: 'text_delta', delta: "▁of▁sentence｜># Lyra's Response\n\nYeah, I remember." };
        return;
      }

      yield { type: 'text_delta', delta: 'Recovered on nano.' };
      yield {
        type: 'done',
        message: {
          model: model.id,
          usage: { input: 8, output: 4 },
          content: [{ type: 'text', text: 'Recovered on nano.' }],
        },
        reason: 'stop',
      };
    })());

    const streamedText: string[] = [];
    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Hello there' }],
      correlation: {
        turnId: 'turn-artifact-primary-1',
        requestId: 'req-artifact-primary-1',
        channelId: 'channel-artifact-primary-1',
        callType: 'chat',
        originType: 'chat',
        originStage: 'agent.turn.prompt',
      },
    }, {
      onText: (delta) => streamedText.push(delta),
    });

    expect(response.content).toBe('Recovered on nano.');
    expect(response.model).toBe('openai/gpt-5.4-nano');
    expect(streamedText.join('')).toBe('Recovered on nano.');
    expect(streamedText.join('')).not.toContain('begin▁of▁sentence');
    expect(mocks.streamSimple).toHaveBeenCalledTimes(2);
    expect(mocks.streamSimple.mock.calls.map(call => (call[0] as { id: string }).id)).toEqual([
      'ChatGPTN',
      'openai/gpt-5.4-nano',
    ]);
  });

  it('falls back on leading generated response headers even without a BOS token', async () => {
    const config = makeConfig({
      primaryModel: 'ChatGPTN',
      primaryProvider: 'openrouter',
      openRouterApiBaseUrl: 'http://litellm.test/v1',
      modelRoster: {
        chat: { model: 'ChatGPTN', provider: 'openrouter', maxTokens: 4096, contextWindow: 128_000 },
        background: { model: 'deepseek/deepseek-v3.2', provider: 'openrouter', maxTokens: 8192 },
      },
      modelRegistry: {
        schemaVersion: 1,
        models: [
          {
            id: 'chatgptn-primary',
            rank: 10,
            identity: {
              provider: 'openrouter',
              model: 'ChatGPTN',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'chat', primary: true }],
            capabilities: {
              maxOutputTokens: 4096,
              contextWindow: 128_000,
            },
            tuning: {
              maxOutputTokens: 4096,
            },
          },
          {
            id: 'openai-nano-fallback',
            rank: 20,
            identity: {
              provider: 'openrouter',
              model: 'openai/gpt-5.4-nano',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'chat', primary: false }],
            capabilities: {
              maxOutputTokens: 2048,
              contextWindow: 128_000,
            },
            tuning: {
              maxOutputTokens: 2048,
            },
          },
        ],
      },
    });
    const client = new LLMClient(config, {
    });

    mocks.streamSimple.mockImplementation((model: { id: string }) => (async function* streamByModel() {
      if (model.id === 'ChatGPTN') {
        yield { type: 'text_delta', delta: '# Lyra' };
        yield { type: 'text_delta', delta: "'s Response\n\nYeah, I remember." };
        return;
      }

      yield { type: 'text_delta', delta: 'Recovered on fallback.' };
      yield {
        type: 'done',
        message: {
          model: model.id,
          usage: { input: 8, output: 4 },
          content: [{ type: 'text', text: 'Recovered on fallback.' }],
        },
        reason: 'stop',
      };
    })());

    const streamedText: string[] = [];
    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Hello there' }],
      correlation: {
        turnId: 'turn-header-artifact-primary-1',
        requestId: 'req-header-artifact-primary-1',
        channelId: 'channel-header-artifact-primary-1',
        callType: 'chat',
        originType: 'chat',
        originStage: 'agent.turn.prompt',
      },
    }, {
      onText: (delta) => streamedText.push(delta),
    });

    expect(response.content).toBe('Recovered on fallback.');
    expect(streamedText.join('')).toBe('Recovered on fallback.');
    expect(streamedText.join('')).not.toContain("Lyra's Response");
    expect(mocks.streamSimple).toHaveBeenCalledTimes(2);
  });

  it('allows normal Markdown headings once they are not response-header artifacts', async () => {
    const client = new LLMClient(makeConfig(), {
    });
    const content = '# Garden plan\nBring snacks.';

    mocks.streamSimple.mockImplementation(async function* streamHeading() {
      yield { type: 'text_delta', delta: '# Garden' };
      yield { type: 'text_delta', delta: ' plan\n' };
      yield { type: 'text_delta', delta: 'Bring snacks.' };
      yield {
        type: 'done',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 8, output: 4 },
          content: [{ type: 'text', text: content }],
        },
        reason: 'stop',
      };
    });

    const streamedText: string[] = [];
    const response = await client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Make a quick plan' }],
    }, {
      onText: (delta) => streamedText.push(delta),
    });

    expect(response.content).toBe(content);
    expect(streamedText.join('')).toBe(content);
  });

  it('records successful completion only through the canonical usage recorder', async () => {
    const config = makeConfig();
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(config, {
      usageRecorder,
    });
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'done' }],
      model: 'deepseek/deepseek-v3.2',
      usage: { input: 13, output: 7 },
      stopReason: 'stop',
    });

    await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Summarize this quickly' }],
      },
      'background',
      { disableRetry: true },
    );

    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledTimes(1);
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'openrouter',
      model: 'deepseek/deepseek-v3.2',
      attribution: expect.objectContaining({
        purpose: 'background',
        service: 'background',
      }),
      inputTokens: 13,
      outputTokens: 7,
    }));
  });

  it('estimates tracking-only calls so configured thresholds remain observable', async () => {
    const config = makeConfig();
    const baseRegistry = config.modelRegistry!;
    config.modelRegistry = {
      ...baseRegistry,
      budgetPolicy: {
        enabled: false,
        dailyUsdLimit: 1,
        monthlyUsdLimit: 10,
        currency: 'USD',
      },
    };
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(config, {
      usageRecorder,
    });
    const estimateSpy = vi.spyOn(fromAny(client), 'estimateBudgetInputTokens');
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'done' }],
      model: 'deepseek/deepseek-v3.2',
      usage: { input: 13, output: 7 },
      stopReason: 'stop',
    });

    await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Summarize this quickly' }],
      },
      'background',
      { disableRetry: true },
    );

    expect(estimateSpy).toHaveBeenCalledOnce();
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      inputTokens: 13,
      outputTokens: 7,
    }));
  });

  it('routes completion through injected transport without calling direct provider transport', async () => {
    const config = makeConfig();
    const transport = {
      stream: vi.fn(),
      complete: vi.fn(async () => ({
        content: 'gateway-result',
        model: 'z-ai/glm-5',
        inputTokens: 9,
        outputTokens: 4,
        stopReason: 'stop',
        toolCalls: [],
      })),
    };
    const client = new LLMClient(config, { transport: fromAny(transport) });

    const response = await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Summarize this quickly' }],
      },
      'background',
    );

    expect(mocks.completeSimple).not.toHaveBeenCalled();
    expect(transport.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        modelHint: expect.objectContaining({
          model: 'deepseek/deepseek-v3.2',
          provider: 'openrouter',
          pin: true,
          maxTokens: 2048,
        }),
      }),
      'background',
      { signal: expect.any(AbortSignal) },
    );
    expect(response).toMatchObject({
      content: 'gateway-result',
      model: 'z-ai/glm-5',
      inputTokens: 9,
      outputTokens: 4,
    });
  });

  it('sends the vision slot operator ceiling, not its provider capability, through injected transport', async () => {
    const config = makeConfig({
      modelRegistry: {
        schemaVersion: 1,
        models: [
          {
            id: 'background',
            rank: 10,
            identity: {
              provider: 'openrouter',
              model: 'background/model',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'background', primary: true }],
            capabilities: { maxOutputTokens: 2048, contextWindow: 64_000 },
            tuning: { maxOutputTokens: 2048 },
          },
          {
            id: 'vision',
            rank: 20,
            identity: {
              provider: 'openrouter',
              model: 'vision/model',
              source: { type: 'openrouter' },
            },
            purposes: [{ purpose: 'vision', primary: true }],
            capabilities: {
              maxOutputTokens: 262_142,
              contextWindow: 262_144,
              supportsVision: true,
            },
            tuning: { maxOutputTokens: 8192 },
          },
        ],
      },
    });
    const transport = {
      stream: vi.fn(),
      complete: vi.fn(async () => ({
        content: 'gateway-vision-result',
        model: 'vision/model',
        inputTokens: 1200,
        outputTokens: 8,
        stopReason: 'stop',
        toolCalls: [],
      })),
    };
    const client = new LLMClient(config, { transport: fromAny(transport) });

    await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Describe this image' }],
      },
      'vision',
    );

    expect(mocks.completeSimple).not.toHaveBeenCalled();
    expect(transport.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        modelHint: expect.objectContaining({
          model: 'vision/model',
          provider: 'openrouter',
          pin: true,
          maxTokens: 8192,
        }),
      }),
      'vision',
      { signal: expect.any(AbortSignal) },
    );
  });

  it('routes streaming through injected transport without calling direct provider transport', async () => {
    const config = makeConfig();
    const callbacks = {
      onDone: vi.fn(),
      onError: vi.fn(),
    };
    const transport = {
      stream: vi.fn(async () => ({
        content: 'gateway-stream-result',
        model: 'z-ai/glm-5',
        inputTokens: 11,
        outputTokens: 6,
        stopReason: 'stop',
        toolCalls: [],
      })),
      complete: vi.fn(),
    };
    const client = new LLMClient(config, { transport: fromAny(transport) });

    const response = await client.stream(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Stream this reply' }],
        accounting: {
          logicalCallId: 'llm:transport-caller',
          attempt: 5,
          retryOwner: 'caller',
        },
      },
      callbacks,
    );

    expect(mocks.streamSimple).not.toHaveBeenCalled();
    expect(transport.stream).toHaveBeenCalledWith(
      expect.objectContaining({
        modelHint: expect.objectContaining({
          model: 'z-ai/glm-5',
          provider: 'openrouter',
          pin: true,
          maxTokens: 4096,
        }),
        accounting: {
          logicalCallId: 'llm:transport-caller',
          attempt: 5,
          retryOwner: 'caller',
        },
      }),
      callbacks,
      { signal: expect.any(AbortSignal) },
    );
    expect(callbacks.onDone).toHaveBeenCalledWith(expect.objectContaining({
      content: 'gateway-stream-result',
      model: 'z-ai/glm-5',
    }));
    expect(callbacks.onError).not.toHaveBeenCalled();
    expect(response).toMatchObject({
      content: 'gateway-stream-result',
      model: 'z-ai/glm-5',
      inputTokens: 11,
      outputTokens: 6,
    });
  });

  it('short-circuits retryable injected transport completions and recovers after cooldown', async () => {
    let now = 1_000;
    const circuitBreaker = new SlidingWindowCircuitBreaker({
      failureThreshold: 2,
      windowMs: 60_000,
      cooldownMs: 30_000,
      now: () => now,
    });
    const circuitKey = 'llm.complete::openrouter::deepseek/deepseek-v3.2::registered_model';
    const transport = {
      stream: vi.fn(),
      complete: vi.fn()
        .mockRejectedValueOnce(new Error('503 service unavailable'))
        .mockRejectedValueOnce(new Error('503 service unavailable'))
        .mockResolvedValue({
          content: 'gateway-recovered',
          model: 'deepseek/deepseek-v3.2',
          inputTokens: 9,
          outputTokens: 4,
          stopReason: 'stop',
          toolCalls: [],
        }),
    };
    const client = new LLMClient(makeConfig({ openRouterApiBaseUrl: undefined }), {
      transport: fromAny(transport),
      circuitBreaker,
    });
    const transitionSpy = vi.spyOn(fromAny(client), 'logCircuitBreakerTransition');
    const request = () => client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Summarize this quickly' }],
      },
      'background',
    );

    await expect(request()).rejects.toThrow('503 service unavailable');
    now += 1_000;
    await expect(request()).rejects.toThrow('503 service unavailable');
    now += 1_000;
    await expect(request()).rejects.toBeInstanceOf(CircuitOpenError);
    expect(transport.complete).toHaveBeenCalledTimes(2);
    expect(circuitBreaker.snapshot(circuitKey).state).toBe('open');

    now += 30_001;
    await expect(request()).resolves.toMatchObject({
      content: 'gateway-recovered',
      model: 'deepseek/deepseek-v3.2',
      inputTokens: 9,
      outputTokens: 4,
    });

    expect(transport.complete).toHaveBeenCalledTimes(3);
    expect(circuitBreaker.snapshot(circuitKey).state).toBe('closed');
    expect(transitionSpy).toHaveBeenCalledWith(expect.objectContaining({
      method: 'llm.complete',
      key: circuitKey,
      to: 'open',
      reason: 'failure_threshold',
    }));
    expect(transitionSpy).toHaveBeenCalledWith(expect.objectContaining({
      method: 'llm.complete',
      key: circuitKey,
      to: 'half_open',
      reason: 'cooldown_elapsed',
    }));
    expect(transitionSpy).toHaveBeenCalledWith(expect.objectContaining({
      method: 'llm.complete',
      key: circuitKey,
      to: 'closed',
      reason: 'half_open_success',
    }));
  });

  it('short-circuits retryable injected transport streams after the threshold', async () => {
    const circuitBreaker = new SlidingWindowCircuitBreaker({
      failureThreshold: 1,
      windowMs: 60_000,
      cooldownMs: 30_000,
    });
    const callbacks = {
      onDone: vi.fn(),
      onError: vi.fn(),
    };
    const transport = {
      stream: vi.fn().mockRejectedValue(new Error('fetch failed')),
      complete: vi.fn(),
    };
    const client = new LLMClient(makeConfig({ openRouterApiBaseUrl: undefined }), {
      transport: fromAny(transport),
      circuitBreaker,
    });
    const request = () => client.stream(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Stream this reply' }],
      },
      callbacks,
    );

    await expect(request()).rejects.toThrow('fetch failed');
    await expect(request()).rejects.toBeInstanceOf(CircuitOpenError);

    expect(transport.stream).toHaveBeenCalledTimes(1);
    expect(callbacks.onDone).not.toHaveBeenCalled();
    expect(callbacks.onError).toHaveBeenCalledTimes(2);
    expect(callbacks.onError.mock.calls[1]?.[0]).toBeInstanceOf(CircuitOpenError);
  });

  it('does not count non-retryable injected transport configuration failures as outages', async () => {
    const circuitBreaker = new SlidingWindowCircuitBreaker({
      failureThreshold: 1,
      windowMs: 60_000,
      cooldownMs: 30_000,
    });
    const circuitKey = 'llm.complete::openrouter::deepseek/deepseek-v3.2::registered_model';
    const transport = {
      stream: vi.fn(),
      complete: vi.fn()
        .mockRejectedValueOnce(new Error('Gateway provider config is not wired on the gateway'))
        .mockResolvedValue({
          content: 'gateway-after-config-failure',
          model: 'deepseek/deepseek-v3.2',
          inputTokens: 7,
          outputTokens: 3,
          stopReason: 'stop',
          toolCalls: [],
        }),
    };
    const client = new LLMClient(makeConfig({ openRouterApiBaseUrl: undefined }), {
      transport: fromAny(transport),
      circuitBreaker,
    });
    const transitionSpy = vi.spyOn(fromAny(client), 'logCircuitBreakerTransition');
    const request = () => client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Summarize this quickly' }],
      },
      'background',
    );

    await expect(request()).rejects.toThrow('Gateway provider config is not wired on the gateway');
    expect(circuitBreaker.snapshot(circuitKey).state).toBe('closed');

    await expect(request()).resolves.toMatchObject({
      content: 'gateway-after-config-failure',
      model: 'deepseek/deepseek-v3.2',
    });

    expect(transport.complete).toHaveBeenCalledTimes(2);
    expect(transitionSpy).not.toHaveBeenCalled();
  });

  it('preempts an in-flight background completion for a foreground stream on a constrained route (mmo9.5.1)', async () => {
    // mmo9.5.1: a foreground chat acquire on a constrained (shared) route now
    // PREEMPTS an in-flight preemptable background completion rather than
    // queueing behind it, and the preempt reaches the transport via a composed
    // abort signal (the streaming path carries the same gate-owned signal).
    const config = makeConfig();
    const order: string[] = [];
    const backgroundStarted = createDeferred<void>();
    const foregroundRelease = createDeferred<{
      content: string;
      model: string;
      inputTokens: number;
      outputTokens: number;
      stopReason: string;
      toolCalls: [];
    }>();
    let backgroundSignal: AbortSignal | undefined;
    let foregroundSignal: AbortSignal | undefined;
    const transport = {
      stream: vi.fn(async (
        context: { correlation?: { requestId?: string } },
        _callbacks: unknown,
        options?: { signal?: AbortSignal },
      ) => {
        foregroundSignal = options?.signal;
        order.push(`stream:${context.correlation?.requestId ?? 'unknown'}`);
        return await foregroundRelease.promise;
      }),
      complete: vi.fn(async (
        context: { correlation?: { requestId?: string } },
        purpose: string,
        options?: { signal?: AbortSignal },
      ) => {
        order.push(`complete:${purpose}:${context.correlation?.requestId ?? 'unknown'}`);
        if (context.correlation?.requestId === 'bg-1') {
          backgroundSignal = options?.signal;
          backgroundStarted.resolve();
          // Honor the gate preempt signal exactly like a real transport.
          return await new Promise((_resolve, reject) => {
            const signal = options?.signal;
            if (signal?.aborted) { reject(signal.reason); return; }
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        return {
          content: `${purpose}-result`,
          model: 'deepseek/deepseek-v3.2',
          inputTokens: 4,
          outputTokens: 2,
          stopReason: 'stop',
          toolCalls: [],
        };
      }),
    };
    const client = new LLMClient(config, {
      transport: fromAny(transport),
    });

    const backgroundOnePromise = client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Background 1' }],
        correlation: {
          requestId: 'bg-1',
          callType: 'background',
          originType: 'background',
          originStage: 'agent.background.turn',
        },
      },
      'background',
    ).then(() => null).catch((error: unknown) => error);
    await backgroundStarted.promise;

    const backgroundTwoPromise = client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Background 2' }],
        correlation: {
          requestId: 'bg-2',
          callType: 'background',
          originType: 'background',
          originStage: 'agent.background.turn',
        },
      },
      'background',
    );
    const foregroundPromise = client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Foreground chat' }],
      correlation: {
        requestId: 'chat-1',
        callType: 'chat',
        originType: 'chat',
        originStage: 'agent.turn.prompt',
      },
    });

    // Foreground preempts the in-flight background immediately; it does NOT wait
    // for bg-1 to finish.
    await vi.waitFor(() => expect(transport.stream).toHaveBeenCalledTimes(1));

    // The preempted background call is aborted through the composed transport
    // signal and rejects with the typed preemption error.
    const backgroundOneOutcome = await backgroundOnePromise;
    expect(backgroundOneOutcome).toBeInstanceOf(ModelCallPreemptedError);
    expect(backgroundSignal?.aborted).toBe(true);
    // The streaming path received the gate-owned preempt signal (mmo9.8 needs it).
    expect(foregroundSignal).toBeInstanceOf(AbortSignal);

    foregroundRelease.resolve({
      content: 'foreground-result',
      model: 'z-ai/glm-5',
      inputTokens: 5,
      outputTokens: 3,
      stopReason: 'stop',
      toolCalls: [],
    });

    await expect(foregroundPromise).resolves.toMatchObject({
      content: 'foreground-result',
      model: 'z-ai/glm-5',
    });

    // The parked bg-2 runs once the foreground releases the slot.
    await expect(backgroundTwoPromise).resolves.toMatchObject({
      content: 'background-result',
      model: 'deepseek/deepseek-v3.2',
    });

    expect(order).toEqual([
      'complete:background:bg-1',
      'stream:chat-1',
      'complete:background:bg-2',
    ]);
  });

  it('records a marked usage event for a resolved-under-abort completion, then surfaces the abort without retry or fallback', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const providerStarted = createDeferred<void>();
    const providerRelease = createDeferred<{
      content: Array<{ type: 'text'; text: string }>;
      model: string;
      usage: { input: number; output: number };
      stopReason: string;
    }>();
    let transportSignal: AbortSignal | undefined;
    mocks.completeSimple.mockImplementation(async (
      _model: unknown,
      _context: unknown,
      options: { signal?: AbortSignal },
    ) => {
      transportSignal = options.signal;
      providerStarted.resolve();
      // Deliberately ignore the signal and resolve after cancellation.
      return await providerRelease.promise;
    });
    const client = new LLMClient(makeConfig({ retryMaxAttempts: 3 }), {
      usageRecorder,
    });
    const controller = new AbortController();
    const abortReason = new Error('503 workbench response deadline');

    const pending = client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Analyze this large file' }],
      },
      'background',
      { signal: controller.signal },
    );
    await providerStarted.promise;
    controller.abort(abortReason);
    expect(transportSignal?.aborted).toBe(true);
    providerRelease.resolve({
      content: [{ type: 'text', text: 'late completion' }],
      model: 'deepseek/deepseek-v3.2',
      usage: { input: 100, output: 20 },
      stopReason: 'stop',
    });

    await expect(pending).rejects.toBe(abortReason);
    expect(mocks.completeSimple).toHaveBeenCalledTimes(1);
    // i24ax: the provider resolved and produced billable tokens, so the call is
    // recorded exactly once with a cancelledAfterCompletion marker (which also
    // settles the ICP reservation via recordUsageEvent) BEFORE the abort surfaces.
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledTimes(1);
    const event = usageRecorder.recordUsageEvent.mock.calls[0]?.[0];
    expect(event?.status).toBe('success');
    expect(event?.settlement).toBe('complete');
    expect(event?.metadata).toMatchObject({ cancelledAfterCompletion: true });
  });

  it('stops two-candidate stream fallback after a timeout-shaped caller abort', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const providerStarted = createDeferred<void>();
    const providerRelease = createDeferred<void>();
    let transportSignal: AbortSignal | undefined;
    let providerAttempts = 0;
    mocks.streamSimple.mockImplementation((
      _model: unknown,
      _context: unknown,
      options: { signal?: AbortSignal },
    ) => {
      providerAttempts += 1;
      const attempt = providerAttempts;
      return (async function* lateStream() {
        if (attempt === 1) {
          transportSignal = options.signal;
          providerStarted.resolve();
          // Deliberately ignore the signal and finish after cancellation.
          await providerRelease.promise;
        }
        yield {
          type: 'done',
          message: {
            model: attempt === 1 ? 'z-ai/glm-5' : 'openai/gpt-5.4-nano',
            usage: { input: 100, output: 20 },
            content: [{ type: 'text', text: attempt === 1 ? 'late stream result' : 'fallback result' }],
          },
          reason: 'stop',
        };
      })();
    });
    const callbacks = {
      onDone: vi.fn(),
      onError: vi.fn(),
    };
    const config = makeConfig({ retryMaxAttempts: 0 });
    config.modelRegistry = {
      schemaVersion: 1,
      models: [
        {
          id: 'abort-primary',
          rank: 10,
          identity: {
            provider: 'openrouter',
            model: 'z-ai/glm-5',
            source: { type: 'openrouter' },
          },
          purposes: [{ purpose: 'chat', primary: true }],
          capabilities: { maxOutputTokens: 4096, contextWindow: 128_000 },
          tuning: { maxOutputTokens: 4096 },
        },
        {
          id: 'abort-fallback',
          rank: 20,
          identity: {
            provider: 'openrouter',
            model: 'openai/gpt-5.4-nano',
            source: { type: 'openrouter' },
          },
          purposes: [{ purpose: 'chat', primary: false }],
          capabilities: { maxOutputTokens: 2048, contextWindow: 128_000 },
          tuning: { maxOutputTokens: 2048 },
        },
      ],
    };
    const client = new LLMClient(config, {
      usageRecorder,
    });
    const controller = new AbortController();
    const abortReason = new Error('Request timed out after 250ms');

    const pending = client.stream(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Analyze this large file' }],
      },
      callbacks,
      { signal: controller.signal },
    );
    await providerStarted.promise;
    controller.abort(abortReason);
    expect(transportSignal?.aborted).toBe(true);
    providerRelease.resolve();

    await expect(pending).rejects.toBe(abortReason);
    expect(providerAttempts).toBe(1);
    expect(mocks.streamSimple).toHaveBeenCalledTimes(1);
    // i24ax: the first candidate's stream completed under abort, so it records
    // exactly one marked usage event (settling the reservation) and then throws a
    // non-retryable abort — fallback to the second candidate never runs.
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledTimes(1);
    const event = usageRecorder.recordUsageEvent.mock.calls[0]?.[0];
    expect(event?.status).toBe('success');
    expect(event?.metadata).toMatchObject({ cancelledAfterCompletion: true });
    expect(callbacks.onDone).not.toHaveBeenCalled();
    expect(callbacks.onError).toHaveBeenCalledWith(abortReason);
  });

  it('aborts the in-flight stream transport when EITHER the caller cancellation OR the gate preempt signal fires (mmo9.5.1 + mmo9.6.1 merge)', async () => {
    // Merge-resolution coverage: the stream path composes
    // composeTransportSignal(options.signal, preemptSignal), so the SAME
    // transport signal must tear down the in-flight provider stream whether the
    // abort originates from a caller/barge-in cancellation (mmo9.6.1) or a
    // gate-owned preempt (mmo9.5.1). A naive merge that picked either side alone
    // would silently drop one source; this proves both survive independently.
    const config = makeConfig();

    // The model-call gate hands each acquire a preempt signal it owns; a real
    // foreground stream is never a preemption victim, so drive the preempt
    // signal deterministically through a controllable gate while the rest of the
    // stream path (composition + transport dispatch) runs for real.
    const runCase = async (source: 'caller' | 'preempt') => {
      const callerController = new AbortController();
      const preemptController = new AbortController();
      let transportSignal: AbortSignal | undefined;
      const release = createDeferred<{
        content: string;
        model: string;
        inputTokens: number;
        outputTokens: number;
        stopReason: string;
        toolCalls: [];
      }>();
      const transport = {
        stream: vi.fn(async (
          _context: unknown,
          _callbacks: unknown,
          options?: { signal?: AbortSignal },
        ) => {
          transportSignal = options?.signal;
          return await release.promise;
        }),
        complete: vi.fn(),
      };
      const client = new LLMClient(config, { transport: fromAny(transport) });
      // Replace the gate with a minimal stand-in that yields a preempt signal we
      // control, mirroring ModelCallGate.run granting a slot and calling
      // execute(slot.preemptController.signal).
      (client as unknown as { modelCallGate: unknown }).modelCallGate = {
        run: async (
          _request: unknown,
          execute: (preemptSignal: AbortSignal) => Promise<unknown>,
        ) => await execute(preemptController.signal),
      };

      const streamPromise = client.stream(
        { systemPrompt: 'System', messages: [{ role: 'user', content: 'stream this' }] },
        { onError: () => {} },
        // The caller signal is only supplied for the caller case, so each source
        // is proven to abort the transport INDEPENDENTLY of the other.
        source === 'caller' ? { signal: callerController.signal } : undefined,
      ).catch((error: unknown) => error);

      await vi.waitFor(() => expect(transport.stream).toHaveBeenCalledTimes(1));
      expect(transportSignal).toBeInstanceOf(AbortSignal);
      expect(transportSignal?.aborted).toBe(false);

      if (source === 'caller') {
        callerController.abort(new Error('barge-in'));
      } else {
        preemptController.abort(new Error('gate-preempt'));
      }

      // Either source tears down the composed transport signal handed to the
      // in-flight provider stream.
      expect(transportSignal?.aborted).toBe(true);

      release.resolve({
        content: 'stream-result',
        model: 'z-ai/glm-5',
        inputTokens: 1,
        outputTokens: 1,
        stopReason: 'stop',
        toolCalls: [],
      });
      await streamPromise;
    };

    await runCase('caller');
    await runCase('preempt');
  });

  it('does not serialize direct registered-model calls when no shared route is in play', async () => {
    const config = makeConfig({ openRouterApiBaseUrl: undefined });
    const secondStarted = createDeferred<void>();
    const firstRelease = createDeferred<{
      content: string;
      model: string;
      inputTokens: number;
      outputTokens: number;
      stopReason: string;
      toolCalls: [];
    }>();
    const transport = {
      stream: vi.fn(),
      complete: vi.fn(async (context: { correlation?: { requestId?: string } }) => {
        if (context.correlation?.requestId === 'direct-1') {
          return await firstRelease.promise;
        }
        secondStarted.resolve();
        return {
          content: 'direct-2-result',
          model: 'deepseek/deepseek-v3.2',
          inputTokens: 2,
          outputTokens: 1,
          stopReason: 'stop',
          toolCalls: [],
        };
      }),
    };
    const client = new LLMClient(config, { transport: fromAny(transport) });

    const firstPromise = client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Direct 1' }],
        correlation: {
          requestId: 'direct-1',
          callType: 'background',
          originType: 'background',
          originStage: 'agent.background.turn',
        },
      },
      'background',
    );
    await vi.waitFor(() => expect(transport.complete).toHaveBeenCalledTimes(1));

    const secondPromise = client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Direct 2' }],
        correlation: {
          requestId: 'direct-2',
          callType: 'background',
          originType: 'background',
          originStage: 'agent.background.turn',
        },
      },
      'background',
    );

    await expect(secondStarted.promise).resolves.toBeUndefined();
    firstRelease.resolve({
      content: 'direct-1-result',
      model: 'deepseek/deepseek-v3.2',
      inputTokens: 2,
      outputTokens: 1,
      stopReason: 'stop',
      toolCalls: [],
    });

    await expect(firstPromise).resolves.toMatchObject({ content: 'direct-1-result' });
    await expect(secondPromise).resolves.toMatchObject({ content: 'direct-2-result' });
    expect(transport.complete).toHaveBeenCalledTimes(2);
  });
});

describe('LLMClient autonomous spend accounting (mmo9.7.3)', () => {
  beforeEach(() => {
    mocks.getModel.mockReset();
    mocks.getModels.mockReset();
    mocks.getProviders.mockReset();
    mocks.completeSimple.mockReset();
    mocks.streamSimple.mockReset();
    mocks.getEnvApiKey.mockReset();

    mocks.getModel.mockImplementation((provider: string, modelId: string) => ({
      id: modelId,
      provider,
      name: modelId,
      api: 'openai-completions',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    }));
    mocks.getProviders.mockReturnValue(['openrouter']);
    mocks.getModels.mockImplementation((provider: string) => [
      'z-ai/glm-5',
      'deepseek/deepseek-v3.2',
    ].map(id => ({
      id,
      provider,
      name: id,
      api: 'openai-completions',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    })));
    mocks.getEnvApiKey.mockReturnValue(undefined);
  });

  it('records the gate-resolved runtime lane class and actual model in attribution', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig(), { usageRecorder });
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'extracted' }],
      model: 'deepseek/deepseek-v3.2',
      usage: { input: 20, output: 6 },
      stopReason: 'stop',
    });

    await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Extract' }],
      },
      'extraction',
      {
        disableRetry: true,
        correlation: {
          companionId: 'companion-x',
          sessionId: 'session-x',
          callType: 'background',
          originStage: 'memory.extraction',
        },
      },
    );

    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledTimes(1);
    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      model: expect.stringContaining('deepseek'),
      attribution: expect.objectContaining({
        companionId: 'companion-x',
        sessionId: 'session-x',
        runtimeLaneClass: 'maintenance_reflection',
        chargeLane: 'maintenance',
        originStage: 'memory.extraction',
      }),
    }));
  });

  it('classifies a session-attributed background appraisal in the background charge lane', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig({ companionId: 'companion-x' }), { usageRecorder });
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'appraised' }],
      model: 'deepseek/deepseek-v3.2',
      usage: { input: 20, output: 6 },
      stopReason: 'stop',
    });

    await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Appraise' }],
      },
      'background',
      {
        disableRetry: true,
        correlation: {
          sessionId: 'session-appraisal',
          callType: 'background',
          originStage: 'emotion.appraisal',
        },
      },
    );

    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      attribution: expect.objectContaining({
        companionId: 'companion-x',
        sessionId: 'session-appraisal',
        chargeLane: 'background',
        originStage: 'emotion.appraisal',
      }),
    }));
  });

  it('classifies an interactive turn without a charge context in the interactive lane', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig({ companionId: 'companion-x' }), { usageRecorder });
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'answered' }],
      model: 'deepseek/deepseek-v3.2',
      usage: { input: 20, output: 6 },
      stopReason: 'stop',
    });

    await client.complete(
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Answer' }],
      },
      'chat',
      {
        disableRetry: true,
        correlation: {
          sessionId: 'session-interactive',
          callType: 'chat',
          originStage: 'agent.turn.prompt',
        },
      },
    );

    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
      attribution: expect.objectContaining({
        sessionId: 'session-interactive',
        chargeLane: 'interactive',
        originStage: 'agent.turn.prompt',
      }),
    }));
  });

  it('leaves a session-less uncorrelated call unresolved for anomaly accounting', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig({ companionId: 'companion-x' }), { usageRecorder });
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'OK' }],
      model: 'deepseek/deepseek-v3.2',
      usage: { input: 8, output: 1 },
      stopReason: 'stop',
    });

    // A reasoning call with no request correlation has no companion
    // conversation to charge, so it must surface as an attribution anomaly.
    await client.complete(
      {
        systemPrompt: 'Respond with exactly: OK',
        messages: [{ role: 'user', content: 'uncorrelated call' }],
      },
      'reasoning',
      { disableRetry: true },
    );

    const event = usageRecorder.recordUsageEvent.mock.calls[0]?.[0];
    expect(event?.attribution).toMatchObject({
      companionId: 'companion-x',
      callType: 'tool',
      purpose: 'reasoning',
    });
    expect(event?.attribution).not.toHaveProperty('sessionId');
    expect(event?.attribution).not.toHaveProperty('chargeLane');
  });

  it('attributes the declared work-spec lane across the provider seam (psfn-framework-d8vq.2: spec.lane in == lane out)', async () => {
    const usageRecorder = { recordUsageEvent: vi.fn(async () => undefined) };
    const client = new LLMClient(makeConfig(), { usageRecorder });
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'extracted' }],
      model: 'deepseek/deepseek-v3.2',
      usage: { input: 20, output: 6 },
      stopReason: 'stop',
    });

    const spec = buildLLMWorkSpec({
      purpose: 'extraction',
      durable: true,
      correlation: {
        companionId: 'companion-x',
        callType: 'background',
        originStage: 'memory.extraction',
      },
    });
    expect(spec.lane).toBe('maintenance_reflection');

    // The serving-side provider (the gateway's LLMClient) receives the work spec
    // exactly as the RPC handler forwards it and must attribute the declared lane.
    await completeWithWorkSpec(
      client,
      { systemPrompt: 'System', messages: [{ role: 'user', content: 'Extract' }] },
      spec,
    );

    expect(usageRecorder.recordUsageEvent).toHaveBeenCalledTimes(1);
    const attribution = usageRecorder.recordUsageEvent.mock.calls[0]?.[0]?.attribution;
    expect(attribution?.runtimeLaneClass).toBe(spec.lane);
  });

  it('fails closed when a declared autonomous (work-spec) call has no usageRecorder', async () => {
    const client = new LLMClient(makeConfig());
    mocks.completeSimple.mockResolvedValue({
      content: [{ type: 'text', text: 'should never run' }],
      model: 'deepseek/deepseek-v3.2',
      usage: { input: 5, output: 2 },
      stopReason: 'stop',
    });

    const spec = buildLLMWorkSpec({
      purpose: 'extraction',
      durable: true,
      correlation: { callType: 'background', originStage: 'memory.extraction' },
    });
    expect(spec.lane).toBe('maintenance_reflection');

    await expect(completeWithWorkSpec(
      client,
      {
        systemPrompt: 'System',
        messages: [{ role: 'user', content: 'Extract' }],
      },
      spec,
    )).rejects.toThrow(/unaccounted autonomous spend/);

    // The provider is never touched: unaccountable autonomous spend never runs.
    expect(mocks.completeSimple).not.toHaveBeenCalled();
  });

  it('leaves the interactive chat path runnable without a usageRecorder', async () => {
    const client = new LLMClient(makeConfig());
    mocks.streamSimple.mockImplementation(async function* () {
      yield {
        type: 'done',
        message: {
          model: 'z-ai/glm-5',
          usage: { input: 8, output: 3 },
          content: [{ type: 'text', text: 'hello' }],
        },
        reason: 'stop',
      };
    });

    await expect(client.stream({
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Hi' }],
    })).resolves.toMatchObject({ content: 'hello' });
    expect(mocks.streamSimple).toHaveBeenCalledTimes(1);
  });
});
