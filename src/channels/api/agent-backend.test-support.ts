import { rmSync } from 'node:fs';
import { fromPartial } from '@total-typescript/shoehorn';
import { createEnvCredentialVault, envCredential } from '../../boundary/custody/credential-vault.js';
import { SubstrateAgent } from '../../core/agent/substrate-agent.js';
import { SessionManager } from '../../core/session/manager.js';
import { SessionStore, type SessionStoreOptions } from '../../persistence/sessions/store.js';
import type { LLMClient } from '../../primitives/llm/client.js';
import { EventBus } from '../../shared/event-bus.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { createProviderRuntimeServices } from '../../system/config/provider-runtime-factory.js';
import { sanitizeCoreSubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { createInMemoryTurnRecordStore } from '../../test-support/in-memory-turn-record-rows.js';
import { makeReasoningWireConfig } from '../../test-support/reasoning-wire.js';
import { AgentApiBackend, type AgentApiBackendConfig } from './agent-backend.js';

/**
 * A chat request through the production classes: API backend, agent, stream
 * adapter, LLM client, session manager and journal. The test stubs only the
 * network, with `captureWire`.
 */
export function createApiTurnHarness(
  backendOverrides: Partial<AgentApiBackendConfig> = {},
  options: { config?: Partial<SubstrateConfig>; sessionStore?: SessionStoreOptions } = {},
): {
  dataDir: string;
  eventBus: EventBus;
  sessionManager: SessionManager;
  sessionStore: SessionStore;
  agent: SubstrateAgent;
  llmClient: LLMClient;
  config: SubstrateConfig;
  backend: AgentApiBackend;
  dispose(): void;
} {
  const wire = makeReasoningWireConfig({
    openRouterApiKeyRef: envCredential('OPENROUTER_API_KEY'),
    credentialVault: createEnvCredentialVault({ OPENROUTER_API_KEY: 'test-openrouter-key' }),
  }, {
    companionId: createCompanionId('11111111-1111-4111-8111-111111111111'),
    characterName: 'Test Companion',
    ...options.config,
  });
  const config = {
    ...wire,
    modelRoster: {
      chat: {
        model: wire.primaryModel,
        provider: wire.primaryProvider,
        maxTokens: wire.primaryMaxTokens,
        contextWindow: wire.defaultContextWindow,
      },
    },
  };
  const coreConfig = sanitizeCoreSubstrateConfig(config);
  const eventBus = new EventBus();
  const sessionStore = new SessionStore(config.dataDir, {
    turnRecordStore: createInMemoryTurnRecordStore(config.dataDir),
    ...options.sessionStore,
  });
  const sessionManager = new SessionManager(sessionStore, coreConfig, eventBus);
  const { runtime, llmClient } = createProviderRuntimeServices({
    config,
    modelUsageRecorder: { recordUsageEvent: async () => undefined },
    embeddingProvider: fromPartial({ kind: 'transformers', model: 'unused' }),
  });
  const agent = new SubstrateAgent(
    eventBus, llmClient, sessionManager, 'You are a test companion.', coreConfig,
    { runtime, backgroundWorkDisabled: true },
  );
  const backend = new AgentApiBackend({
    agentLoop: agent, eventBus, sessionManager, ...backendOverrides,
  });
  return {
    dataDir: config.dataDir,
    eventBus,
    sessionManager,
    sessionStore,
    agent,
    llmClient,
    config,
    backend,
    dispose() {
      backend.dispose();
      rmSync(config.dataDir, { recursive: true, force: true });
    },
  };
}
