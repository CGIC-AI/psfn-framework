import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromAny } from '@total-typescript/shoehorn';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createEnvCredentialVault } from '../../../boundary/custody/credential-vault.js';
import { createCompanionId } from '../../../shared/routing/companion-id.js';
import {
  createDefaultObserverEvalSidecarSettings,
  type SubstrateConfig,
} from '../../../system/config/runtime-config-contracts.js';
import { COMPANION_SETTINGS_OVERLAY_FILE_NAME } from '../../../system/config/settings-overlay.js';
import { saveSettings, type EditableSettings } from '../../../system/settings.js';
import {
  DEFAULT_BACKGROUND_WORK_WELFARE_CONFIG,
  loadSchedulerSeedDefaults,
  saveSchedulerConfig,
} from '../../../system/config/scheduler-config.js';
import { PER_COMPANION_OWNER_FILES } from '../../../system/config/settings-contract.js';
import {
  RUNTIME_MODE,
  resolveRuntimeModeContract,
  toRuntimeStatusMetadata,
} from '../../../system/lifecycle/runtime-mode.js';
import {
  resolveStartupLifecycleBundle,
  resolveStartupPreflightBundle,
} from './startup-preflight.js';

function makeStartupHydrationConfig(
  systemDataDir: string,
  companionDataDir: string,
): SubstrateConfig {
  return {
    // Gateway-authority preflight requires the vault hydrateSecretBearingConfig
    // installs before it (psfn-framework-f77ca).
    credentialVault: createEnvCredentialVault(process.env),
    primaryModel: 'openrouter/deepseek/deepseek-v3.2',
    primaryProvider: 'openrouter',
    extractionModel: 'openrouter/deepseek/deepseek-v3.2',
    extractionProvider: 'openrouter',
    primaryMaxTokens: 8192,
    extractionMaxTokens: 4096,
    discordToken: '',
    discordBotId: '',
    characterCardPath: join(companionDataDir, 'character.json'),
    systemDataDir,
    companionDataDir,
    dataDir: systemDataDir,
    databasePath: join(companionDataDir, 'companion.db'),
    sessionMessageLimit: 30,
    memoryRetrievalLimit: 15,
    extractionInterval: 5,
    maintenanceIntervalMs: 300_000,
    defaultContextWindow: 128_000,
    extractionThresholdPct: 30,
    compactionThresholdPct: 70,
    modelRoster: {
      chat: {
        model: 'openrouter/deepseek/deepseek-v3.2',
        provider: 'openrouter',
        maxTokens: 8192,
        contextWindow: 128_000,
      },
      background: {
        model: 'openrouter/deepseek/deepseek-v3.2',
        provider: 'openrouter',
        maxTokens: 4096,
      },
    },
  };
}

describe('resolveStartupLifecycleBundle', () => {
  it.each([
    RUNTIME_MODE.SPLIT,
    RUNTIME_MODE.GATEWAY_AGENT,
  ])('matches runtime-mode contract semantics for %s entrypoints', (entrypoint) => {
    const bundle = resolveStartupLifecycleBundle({
      entrypoint,
      env: {
        PSFN_RUNTIME_MODE: entrypoint,
      },
    });
    const contract = resolveRuntimeModeContract({
      entrypoint,
      runtimeModeEnv: entrypoint,
    });

    expect(bundle.lifecycleRuntimeContract).toEqual(contract);
    expect(bundle.runtimeStatusMeta).toEqual(toRuntimeStatusMetadata(contract));
  });

  it('rejects disabled startup contracts through the shared preflight surface', () => {
    expect(() => resolveStartupLifecycleBundle({
      entrypoint: fromAny('single'),
      env: {},
    })).toThrow('Unsupported runtime entrypoint "single"');
  });
});

describe('resolveStartupPreflightBundle', () => {
  const tempDirs: string[] = [];
  const requiredOwnerFiles = [
    'models.json',
    'providers.json',
    'trust-policy.json',
    'capability-tier.json',
    'charge-policy.json',
    'automata-policy.json',
  ] as const;

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function copyOwnerExample(
    systemDataDir: string,
    companionDataDir: string,
    ownerFile: typeof requiredOwnerFiles[number],
  ): void {
    const ownerDir = PER_COMPANION_OWNER_FILES.has(ownerFile)
      ? companionDataDir
      : systemDataDir;
    writeFileSync(
      join(ownerDir, ownerFile),
      readFileSync(
        join(process.cwd(), 'config', ownerFile.replace(/\.json$/, '.seed.json')),
        'utf8',
      ),
      'utf-8',
    );
  }

  it('warns on ignored JSON-owned env keys and returns hydrated startup state', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'psfn-startup-preflight-'));
    const systemDataDir = join(rootDir, 'system-data');
    const companionDataDir = join(rootDir, 'companion-data');
    const legacyDataDir = join(rootDir, 'legacy-data-empty');
    mkdirSync(systemDataDir, { recursive: true });
    mkdirSync(companionDataDir, { recursive: true });
    mkdirSync(legacyDataDir, { recursive: true });
    tempDirs.push(rootDir);
    for (const ownerFile of requiredOwnerFiles) {
      copyOwnerExample(systemDataDir, companionDataDir, ownerFile);
    }

    saveSettings(systemDataDir, {
      sessionMessageLimit: 41,
      memoryRetrievalLimit: 12,
    });
    saveSchedulerConfig(companionDataDir, {
      ...loadSchedulerSeedDefaults(),
      tickIntervalMs: 2_000,
      heartbeatIntervalMs: 8_000,
      backgroundMaintenance: {
        ...loadSchedulerSeedDefaults().backgroundMaintenance,
        intervalMs: 123_000,
      },
      backgroundWorkWelfare: { ...DEFAULT_BACKGROUND_WORK_WELFARE_CONFIG },
    });

    const config = makeStartupHydrationConfig(systemDataDir, companionDataDir);
    const logger = { warn: vi.fn() };
    const env = {
      ...process.env,
      CONFIG_DIR: './config',
      PSFN_RUNTIME_LAYOUT_MODE: 'continuous',
      DATA_DIR: legacyDataDir,
      PRIMARY_MODEL: 'env-owned-model-should-be-ignored',
      EXTRACTION_INTERVAL: '12',
    };

    const bundle = resolveStartupPreflightBundle(config, {
      entrypoint: RUNTIME_MODE.GATEWAY_AGENT,
      env,
      logger,
    });

    expect(bundle.ignoredMutableEnvKeys).toEqual(['PRIMARY_MODEL', 'EXTRACTION_INTERVAL']);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'Ignoring JSON-owned config env vars; move runtime config into system-data JSON files and keep .env for secrets/bootstrap wiring only',
      { keys: ['PRIMARY_MODEL', 'EXTRACTION_INTERVAL'] },
    );
    expect(bundle.lifecycleRuntimeContract).toEqual(resolveRuntimeModeContract({
      entrypoint: RUNTIME_MODE.GATEWAY_AGENT,
      runtimeModeEnv: undefined,
      restartCommandEnv: undefined,
    }));
    expect(bundle.runtimeStatusMeta).toEqual(toRuntimeStatusMetadata(bundle.lifecycleRuntimeContract));
    expect(bundle.startupHydration.systemDataDir).toBe(systemDataDir);
    expect(bundle.startupHydration.companionDataDir).toBe(companionDataDir);
    expect(bundle.startupHydration.pathSnapshot.systemDataDir).toBe(systemDataDir);
    expect(bundle.startupHydration.pathSnapshot.companionDataDir).toBe(companionDataDir);
    expect(bundle.startupHydration.schedulerConfig.backgroundMaintenance.intervalMs).toBe(123_000);
    expect(bundle.startupHydration.schedulerConfig.backgroundWorkWelfare)
      .toEqual(DEFAULT_BACKGROUND_WORK_WELFARE_CONFIG);
    expect(config.sessionMessageLimit).toBe(30);
    expect(config.memoryRetrievalLimit).toBe(15);
    expect(config.maintenanceIntervalMs).toBe(300_000);
  });

  describe('for the gateway of several companions', () => {
    /** The gateway carries the identity of one of them; her overlay lies in its companion data. */
    function startFleetGateway(overlay: string, shared: EditableSettings) {
      const rootDir = mkdtempSync(join(tmpdir(), 'psfn-startup-preflight-fleet-'));
      const systemDataDir = join(rootDir, 'system-data');
      const companionDataDir = join(rootDir, 'companion-data');
      const legacyDataDir = join(rootDir, 'legacy-data-empty');
      for (const dir of [systemDataDir, companionDataDir, legacyDataDir]) mkdirSync(dir, { recursive: true });
      tempDirs.push(rootDir);
      for (const ownerFile of requiredOwnerFiles) copyOwnerExample(systemDataDir, companionDataDir, ownerFile);
      saveSchedulerConfig(companionDataDir, loadSchedulerSeedDefaults());
      saveSettings(systemDataDir, shared);
      writeFileSync(join(companionDataDir, COMPANION_SETTINGS_OVERLAY_FILE_NAME), overlay, 'utf-8');

      const config = makeStartupHydrationConfig(systemDataDir, companionDataDir);
      config.multiCompanion = true;
      config.companionId = createCompanionId('11111111-1111-4111-8111-111111111111');
      const { startupHydration } = resolveStartupPreflightBundle(config, {
        entrypoint: RUNTIME_MODE.GATEWAY_AGENT,
        env: {
          ...process.env,
          CONFIG_DIR: './config',
          PSFN_RUNTIME_LAYOUT_MODE: 'continuous',
          DATA_DIR: legacyDataDir,
        },
        settingsOf: 'fleet',
      });
      return { config, settings: startupHydration.effectiveRuntimeSettings };
    }

    it('takes only what they share, not what the companion it belongs to has chosen', () => {
      const shared = {
        speechServerVoice: 'house-voice',
        imageProvider: 'fal' as const,
        modelPurposeSelection: { chat: 'primary' },
      };
      const { config, settings } = startFleetGateway(JSON.stringify({
        speechServerVoice: 'her-voice',
        imageProvider: 'comfyui',
        modelPurposeSelection: { vision: 'kimi-k2.6' },
      }), shared);

      expect(config).toMatchObject(shared);
      expect(config.modelPurposeSelection).toEqual(shared.modelPurposeSelection);
      expect(settings).toMatchObject(shared);
      expect(settings.modelPurposeSelection).toEqual(shared.modelPurposeSelection);
    });

    it('starts for the others when her overlay is broken', () => {
      const { config } = startFleetGateway('{ "speechServerVoice": ', { speechServerVoice: 'house-voice' });

      expect(config.speechServerVoice).toBe('house-voice');
    });

    it('leaves the observer of each companion to her agent', () => {
      const observerEvalSidecar = {
        ...createDefaultObserverEvalSidecarSettings(),
        enabled: true,
        adapter: {
          kind: 'emosim_server' as const,
          serverUrl: 'http://shared-observer.test:17342',
          sessionLabel: 'shared-session',
          agentName: 'shared-agent',
          includeWorldState: false,
        },
      };

      expect(() => startFleetGateway('{}', { observerEvalSidecar })).not.toThrow();
    });
  });

  it('requires explicit WORKSPACE_PATH for production startup preflight', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'psfn-startup-preflight-production-'));
    const systemDataDir = join(rootDir, 'system-data');
    const companionDataDir = join(rootDir, 'companion-data');
    mkdirSync(systemDataDir, { recursive: true });
    mkdirSync(companionDataDir, { recursive: true });
    tempDirs.push(rootDir);
    for (const ownerFile of requiredOwnerFiles) {
      copyOwnerExample(systemDataDir, companionDataDir, ownerFile);
    }
    saveSettings(systemDataDir, {});
    saveSchedulerConfig(companionDataDir, loadSchedulerSeedDefaults());

    const config = makeStartupHydrationConfig(systemDataDir, companionDataDir);
    const env = {
      CONFIG_DIR: './config',
      PSFN_RUNTIME_LAYOUT_MODE: 'production',
      SYSTEM_DATA_DIR: systemDataDir,
      COMPANION_DATA_DIR: companionDataDir,
    };

    expect(() => resolveStartupPreflightBundle(config, {
      entrypoint: RUNTIME_MODE.GATEWAY_AGENT,
      env,
      logger: { warn: vi.fn() },
    })).toThrow(
      'WORKSPACE_PATH is required for production runtime startup. Set WORKSPACE_PATH to the explicit personal files root.',
    );
  });
});
