import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import { SubstrateAgent } from '../../core/agent/substrate-agent.js';
import { reloadOwnerModelsFromDisk } from '../../operator/garden/services/settings-service.js';
import { resolveCandidates } from '../../primitives/llm/model-hint-routing.js';
import { resolveRoutingCandidates } from '../../primitives/llm/routing.js';
import { createMemoryAppCache } from '../../shared/cache/memory-cache.js';
import { EventBus } from '../../shared/event-bus.js';
import { createOwnerFileConfigStore } from '../../system/config/config-store.js';
import { loadAutomataPolicySeedDefaults, saveAutomataPolicyConfig } from '../../system/config/automata-policy-config.js';
import { saveModelsConfig } from '../../system/config/models-config.js';
import { saveProvidersConfig } from '../../system/config/providers-config.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { PER_COMPANION_OWNER_FILES } from '../../system/config/settings-contract.js';
import { prepareAgentStartupContext } from './startup-context.js';

const ORIGINAL_ENV = { ...process.env };
const TEMP_DIRS: string[] = [];
const REQUIRED_OWNER_EXAMPLES = [
  'settings.json',
  'scheduler.json',
  'trust-policy.json',
  'capability-tier.json',
  'charge-policy.json',
  'backup.json',
] as const;

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) {
      delete process.env[key];
    }
  }
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    process.env[key] = value;
  }
}

afterEach(() => {
  restoreEnv();
  for (const dir of TEMP_DIRS.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function copyOwnerExample(
  systemDataDir: string,
  companionDataDir: string,
  ownerFile: typeof REQUIRED_OWNER_EXAMPLES[number],
): void {
  const ownerDir = PER_COMPANION_OWNER_FILES.has(ownerFile)
    ? companionDataDir
    : systemDataDir;
  writeFileSync(
    join(ownerDir, ownerFile),
    readFileSync(join(process.cwd(), 'config', ownerFile.replace(/\.json$/, '.seed.json')), 'utf8'),
    'utf-8',
  );
}

describe('prepareAgentStartupContext', () => {
  function prepareContext(settingsOverlay?: Record<string, unknown>) {
    const rootDir = mkdtempSync(join(tmpdir(), 'psfn-agent-startup-context-'));
    TEMP_DIRS.push(rootDir);
    const systemDataDir = join(rootDir, 'system-data');
    const companionDataDir = join(rootDir, 'companions', 'main');
    const companionId = '11111111-1111-4111-8111-111111111111';
    const workspaceDir = join(rootDir, 'workspaces', 'personal', companionId);
    mkdirSync(systemDataDir, { recursive: true });
    mkdirSync(companionDataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    for (const ownerFile of REQUIRED_OWNER_EXAMPLES) {
      copyOwnerExample(systemDataDir, companionDataDir, ownerFile);
    }
    if (settingsOverlay) writeFileSync(join(companionDataDir, 'settings.overlay.json'), JSON.stringify(settingsOverlay), 'utf8');
    // The companions.json fleet manifest is mandatory. A one-entry manifest is
    // the single-companion topology (multiCompanion=false).
    writeFileSync(join(systemDataDir, 'companions.json'), `${JSON.stringify({
      postgres: {
        sharedMigrationRole: 'shared_schema_migration',
        sharedMigrationDatabaseUrlRef: { kind: 'env', envName: 'SHARED_MIGRATION_URL' },
      },
      companions: [{
        companionId,
        companionDataDir: 'companions/main',
        characterCardPath: 'companions/main/companion.json',
        postgresSchema: 'companion_main',
        postgresRole: 'companion_main_runtime',
        postgresDatabaseUrlRef: { kind: 'env', envName: 'SINGLE_COMPANION_DATABASE_URL' },
      }],
    })}\n`, 'utf8');

    saveModelsConfig(systemDataDir, {
      schemaVersion: 1,
      models: [
        {
          id: 'primary',
          rank: 50,
          identity: {
            provider: 'shared-router',
            model: 'openrouter/z-ai/glm-5.1',
            source: {
              type: 'generic_openai',
              label: 'Shared Router',
              baseUrl: 'https://inference.example.invalid/v1',
            },
          },
          purposes: [
            { purpose: 'chat', primary: true },
            { purpose: 'summary', primary: true },
            { purpose: 'reasoning', primary: true },
            { purpose: 'moa', primary: true },
          ],
          capabilities: {
            maxOutputTokens: 65535,
            contextWindow: 202752,
            supportsVision: false,
            supportsReasoning: true,
          },
          tuning: {
            maxOutputTokens: 65535,
          },
        },
        {
          id: 'extraction',
          rank: 20,
          identity: {
            provider: 'openrouter',
            model: 'openrouter/deepseek/deepseek-v3.2-speciale',
            source: {
              type: 'openrouter',
              label: 'OpenRouter',
            },
          },
          purposes: [
            { purpose: 'background', primary: true },
            { purpose: 'memory', primary: true },
            { purpose: 'extraction', primary: true },
            { purpose: 'import_processing', primary: true },
          ],
          capabilities: {
            maxOutputTokens: 163840,
            contextWindow: 163840,
            supportsReasoning: true,
          },
          tuning: {
            maxOutputTokens: 163840,
          },
        },
        {
          id: 'vision',
          rank: 10,
          identity: {
            provider: 'openrouter',
            model: 'openrouter/google/gemini-3.1-flash-lite-preview',
            source: {
              type: 'openrouter',
              label: 'OpenRouter',
            },
          },
          purposes: [
            { purpose: 'vision', primary: true },
            { purpose: 'longContext', primary: true },
          ],
          capabilities: {
            maxOutputTokens: 65536,
            contextWindow: 1048576,
            supportsVision: true,
            supportsReasoning: true,
          },
          tuning: {
            maxOutputTokens: 65536,
          },
        },
      ],
    }, { defaultContextWindow: 128_000 });

    const automataPolicy = loadAutomataPolicySeedDefaults();
    saveAutomataPolicyConfig(systemDataDir, {
      ...automataPolicy,
      bus: { ...automataPolicy.bus, reviewer: { ...automataPolicy.bus.reviewer, model: 'extraction' } },
    });

    saveProvidersConfig(systemDataDir, {
      schemaVersion: 1,
      providers: [
        {
          id: 'shared-router',
          type: 'generic_openai',
          enabled: true,
          label: 'Shared Router',
          apiBaseUrl: 'https://inference.example.invalid/v1',
          apiKeyRef: {
            kind: 'env',
            envName: 'SHARED_ROUTER_API_KEY',
          },
        },
        {
          id: 'openrouter',
          type: 'openrouter',
          enabled: true,
          label: 'OpenRouter',
          apiBaseUrl: 'https://openrouter.ai/api/v1',
          modelsApiUrl: 'https://openrouter.ai/api/v1/models',
          apiKeyRef: {
            kind: 'env',
            envName: 'OPENROUTER_API_KEY',
          },
        },
      ],
    });

    delete process.env.DATA_DIR;
    process.env.PSFN_RUNTIME_LAYOUT_MODE = 'production';
    process.env.PSFN_RUNTIME_ROOT = rootDir;
    process.env.SYSTEM_DATA_DIR = systemDataDir;
    process.env.COMPANION_DATA_DIR = companionDataDir;
    process.env.WORKSPACE_PATH = workspaceDir;
    process.env.CHARACTER_CARD_PATH = join(companionDataDir, 'companion.json');
    process.env.COMPANION_ID = companionId;
    process.env.COMPANION_PG_SCHEMA = 'companion_main';
    process.env.ADMIN_TRANSPORT_SOCKET = join(rootDir, 'run', `garden-admin-${companionId}.sock`);
    const postgresCredentialPath = join(rootDir, 'postgres-database-url');
    writeFileSync(
      postgresCredentialPath,
      'postgresql://test:file-secret-5c1e9a07d4b28f63e1a0@127.0.0.1:5432/test\n',
      'utf8',
    );
    delete process.env.POSTGRES_DATABASE_URL;
    process.env.POSTGRES_DATABASE_URL_FILE = postgresCredentialPath;
    process.env.GATEWAY_COMPANION_AUTH_TOKEN = 'test-companion-proof';
    process.env.GATEWAY_SESSION_INTEGRITY_AUTH_TOKEN = 'v1.worker-proof';
    process.env.SHARED_ROUTER_API_KEY = 'test-shared-router-key';
    process.env.OPENROUTER_API_KEY = 'test-openrouter-key';
    process.env.PSFN_BACKUP_ENCRYPTION_KEY = 'test-backup-secret-e4a19c0b7d52f836a1';

    const context = prepareAgentStartupContext({
      env: process.env,
      log: {
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
    });
    return { context, systemDataDir, companionDataDir };
  }

  function runCompanion(coreConfig: ReturnType<typeof prepareContext>['context']['coreConfig'], appCache = createMemoryAppCache({ name: 'test' })) {
    const agent = new SubstrateAgent(
      new EventBus(),
      fromPartial({ stream: vi.fn(), complete: vi.fn() }),
      fromPartial({}),
      'System prompt',
      coreConfig,
      { backgroundWorkDisabled: true, appCache },
    );
    return {
      agent,
      currentModel: () => fromAny<{ agent: { state: { model: { id: string } } } }, unknown>(agent).agent.state.model.id,
    };
  }

  function editModelsFile(systemDataDir: string, gardenConfig: SubstrateConfig, edit: (text: string) => string) {
    const modelsPath = join(systemDataDir, 'models.json');
    const before = readFileSync(modelsPath, 'utf8');
    const after = edit(before);
    expect(after).not.toBe(before);
    writeFileSync(modelsPath, after, 'utf8');
    return reloadOwnerModelsFromDisk({
      config: gardenConfig,
      configStore: createOwnerFileConfigStore({ dataDir: systemDataDir, defaultContextWindow: 128_000 }),
    });
  }

  it('hydrates owner-file model settings before freezing core runtime config', () => {
    const { context } = prepareContext();

    try {
      expect(context.config.primaryModel).toBe('openrouter/z-ai/glm-5.1');
      expect(context.config.modelRoster.vision?.model).toBe('openrouter/google/gemini-3.1-flash-lite-preview');
      expect(context.coreConfig.primaryModel).toBe('openrouter/z-ai/glm-5.1');
      expect(context.coreConfig.modelRoster.vision?.model).toBe('openrouter/google/gemini-3.1-flash-lite-preview');
      expect(context.coreConfig.modelRoster.chat?.provider).toBe('shared-router');
      expect(process.env.POSTGRES_DATABASE_URL).toBeUndefined();
      expect(Object.values(process.env).join('\n')).not.toContain('file-secret');
      expect(context.config.postgresDatabaseUrl)
        .toBe('postgresql://test:file-secret-5c1e9a07d4b28f63e1a0@127.0.0.1:5432/test');
      expect(context.coreConfig.postgresDatabaseUrl).toBeUndefined();
      expect(JSON.stringify(context.coreConfig)).not.toContain('file-secret');
      expect(context.gatewayRpcEndpoint).toEqual({
        kind: 'unix',
        socketPath: '/run/psfn/gateway.sock',
      });
    } finally {
      context.stopDebugObserver();
    }
  });

  it('brings a models.json change to the running companion without a restart', () => {
    const { context, systemDataDir } = prepareContext();

    try {
      const { currentModel } = runCompanion(context.coreConfig);
      expect(currentModel()).toContain('glm-5.1');

      // The Garden works on its own copy of the process config, as in admin-surface.ts.
      const gardenConfig = { ...context.config };
      const reloaded = editModelsFile(systemDataDir, gardenConfig, text => text.replaceAll('z-ai/glm-5.1', 'z-ai/glm-5.4'));

      expect(reloaded).toMatchObject({ ok: true, divergences: [] });
      expect(currentModel()).toContain('glm-5.4');
      for (const config of [context.config, context.coreConfig, gardenConfig]) {
        expect(config.primaryModel).toBe('openrouter/z-ai/glm-5.4');
        expect(resolveRoutingCandidates(fromAny(config), 'chat')[0]?.model).toContain('glm-5.4');
      }
    } finally {
      context.stopDebugObserver();
    }
  });

  it('keeps the companion on its model, and says so, when its selection points at a slot the change removes', () => {
    const { context, systemDataDir } = prepareContext({ modelPurposeSelection: { chat: 'vision' } });

    try {
      runCompanion(context.coreConfig);
      const chatModel = () => resolveCandidates(fromAny(context.coreConfig), 'chat', undefined)[0]?.model;
      expect(chatModel()).toContain('gemini-3.1-flash-lite');

      const reloaded = editModelsFile(systemDataDir, { ...context.config }, text => text.replace('"id": "vision"', '"id": "seeing"'));

      expect(reloaded).toMatchObject({
        ok: true,
        divergences: [{ key: 'models', state: 'diverged', detail: expect.stringContaining('modelPurposeSelection.chat references slot "vision"') }],
      });
      expect(chatModel()).toContain('gemini-3.1-flash-lite');
    } finally {
      context.stopDebugObserver();
    }
  });

  it('brings a capability change to the companion and to the process config its shards and subagents read', () => {
    const { context, companionDataDir } = prepareContext();

    try {
      const { agent } = runCompanion(context.coreConfig);
      agent.setCapabilityRuntime(context.capabilityRuntime);
      expect(context.config).toMatchObject({ capabilityTier: 'autonomous', disabledTools: [] });

      writeFileSync(join(companionDataDir, 'capability-tier.json'), JSON.stringify({ tier: 'nursery', customTokens: [], disabledTools: ['web'] }), 'utf8');
      context.config.runtimeHooks?.refreshCapabilities?.();

      for (const config of [context.coreConfig, context.config]) {
        expect(config).toMatchObject({ capabilityTier: 'nursery', disabledTools: ['web'] });
      }
    } finally {
      context.stopDebugObserver();
    }
  });

  it('drops the cached prompt prefix of the running companion when a prompt changes', () => {
    const { context } = prepareContext();

    try {
      const appCache = createMemoryAppCache({ name: 'test' });
      const invalidatePrefix = vi.spyOn(appCache, 'invalidatePrefix');
      runCompanion(context.coreConfig, appCache);

      context.config.runtimeHooks?.invalidatePromptPrefixCache?.('test');

      expect(invalidatePrefix).toHaveBeenCalledOnce();
    } finally {
      context.stopDebugObserver();
    }
  });
});
