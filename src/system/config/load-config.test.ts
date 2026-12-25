import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { loadAgentConfig, loadOperatorConfig } from './load-config.js';
import { getIgnoredJsonBackedConfigEnvKeys } from './legacy-env.js';
import { loadConfig } from './load-gateway-config.js';
import {
  createDefaultObserverEvalSidecarSettings,
  createDefaultSessionTailCacheSettings,
} from './runtime-config-contracts.js';
import { createDefaultMemoryRetrievalPolicy } from './memory-retrieval-policy.js';

const ORIGINAL_ENV = { ...process.env };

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

function clearRuntimePathEnv(): void {
  delete process.env.COMPANION_ID;
  delete process.env.COMPANION_PG_SCHEMA;
  delete process.env.CREDENTIAL_VAULT_BACKEND;
  delete process.env.DATA_DIR;
  delete process.env.SYSTEM_DATA_DIR;
  delete process.env.COMPANION_DATA_DIR;
  delete process.env.DATABASE_PATH;
  delete process.env.DATABASE_BASENAME;
  delete process.env.CHARACTER_CARD_PATH;
  delete process.env.PSFN_RUNTIME_LAYOUT_MODE;
  delete process.env.PSFN_RUNTIME_ROOT;
  delete process.env.WORKSPACE_PATH;
  delete process.env.PSFN_LOGS_DIR;
  delete process.env.PSFN_TEMP_DIR;
  delete process.env.BACKUP_ROOT_DIR;
  delete process.env.DISCORD_TOKEN;
  delete process.env.DISCORD_BOT_ID;
  delete process.env.PERSISTENCE_BACKEND;
  delete process.env.POSTGRES_DATABASE_URL;
  delete process.env.POSTGRES_DATABASE_URL_FILE;
  delete process.env.POSTGRES_DATABASE_URL_FD;
  delete process.env.OPENBAO_ADDR;
  delete process.env.OPENBAO_TOKEN;
  delete process.env.OPENBAO_KV_MOUNT;
  delete process.env.OPENBAO_KV_PATH;
  delete process.env.OPENBAO_KV_VERSION;
  delete process.env.OPENBAO_NAMESPACE;
  delete process.env.GATEWAY_TLS_CA_PATH;
  delete process.env.GATEWAY_TLS_REJECT_UNAUTHORIZED;
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  delete process.env.GATEWAY_COMPANION_AUTH_TOKEN;
  delete process.env.GATEWAY_SESSION_INTEGRITY_AUTH_TOKEN;
  process.env.COMPANION_ID = '11111111-1111-4111-8111-111111111111';
  process.env.COMPANION_PG_SCHEMA = 'public';
  process.env.GATEWAY_COMPANION_AUTH_TOKEN = 'v1.agent-token';
  process.env.POSTGRES_DATABASE_URL = 'postgres://postgres:8ec0db3f5a927641ec7d05a3b269814f@localhost:5432/psfn_test';
}

const DEFAULT_TEST_COMPANION_ID = '11111111-1111-4111-8111-111111111111';
const seededManifestCleanups: Array<() => void> = [];

/**
 * The companions.json fleet manifest is mandatory for every deployment, so
 * loadConfig now requires one at the resolved systemDataDir. Seed a one-entry
 * manifest whose path/schema tuple matches the runtime wiring under test.
 * Cleanup removes only files/dirs this helper created.
 */
function seedManifestAt(input: {
  systemDataDir: string;
  companionDataDir: string;
  runtimeRoot?: string;
  companionId?: string;
}): void {
  const companionId = input.companionId ?? DEFAULT_TEST_COMPANION_ID;
  const runtimeRoot = resolve(input.runtimeRoot ?? '.');
  const companionDataDir = resolve(input.companionDataDir);
  const abs = resolve(input.systemDataDir);
  const firstCreatedDir = mkdirSync(abs, { recursive: true });
  const manifestPath = join(abs, 'companions.json');
  const manifestPreexisted = existsSync(manifestPath);
  writeFileSync(manifestPath, `${JSON.stringify({
    postgres: {
      sharedMigrationRole: 'shared_schema_migration',
      sharedMigrationDatabaseUrlRef: { kind: 'env', envName: 'SHARED_MIGRATION_URL' },
    },
    companions: [{
      companionId,
      companionDataDir: relative(runtimeRoot, companionDataDir),
      characterCardPath: relative(runtimeRoot, join(companionDataDir, 'companion.json')),
      postgresSchema: 'public',
      postgresRole: 'single_companion_runtime',
      postgresDatabaseUrlRef: { kind: 'env', envName: 'SINGLE_COMPANION_DATABASE_URL' },
    }],
  })}\n`);
  seededManifestCleanups.push(() => {
    if (!manifestPreexisted) rmSync(manifestPath, { force: true });
    if (firstCreatedDir) rmSync(firstCreatedDir, { recursive: true, force: true });
  });
}

function cleanupSeededManifests(): void {
  for (const cleanup of seededManifestCleanups.splice(0).reverse()) {
    cleanup();
  }
}

afterEach(() => {
  cleanupSeededManifests();
  restoreEnv();
});

describe('loadConfig path defaults', () => {
  const tempDirs: string[] = [];

  // The companions.json manifest is mandatory. Seed a one-entry manifest at
  // each relative data root these tests resolve to. Multi-companion tests write
  // their own two-entry manifest in a temp root.
  beforeEach(() => {
    seedManifestAt({ systemDataDir: './data', companionDataDir: './companion' });
    seedManifestAt({ systemDataDir: './sandbox-data', companionDataDir: './sandbox-data' });
    seedManifestAt({ systemDataDir: './system-data', companionDataDir: './companion-data' });
    seedManifestAt({
      systemDataDir: './runtime/production/system-data',
      companionDataDir: './runtime/production/companion-data',
      runtimeRoot: './runtime/production',
    });
  });

  function configureMultiCompanionEnv(): {
    root: string;
    companionId: string;
    dataDir: string;
    cardPath: string;
    postgresSchema: string;
    postgresRole: string;
  } {
    clearRuntimePathEnv();
    const root = mkdtempSync(join(tmpdir(), 'psfn-load-config-fleet-'));
    tempDirs.push(root);
    const systemDataDir = join(root, 'system-data');
    mkdirSync(systemDataDir, { recursive: true });
    const companionId = '11111111-1111-4111-8111-111111111111';
    const dataDir = join(root, 'companions/flagship');
    const cardPath = join(dataDir, 'character-card.json');
    const postgresSchema = 'companion_flagship';
    const postgresRole = 'companion_flagship_runtime';
    // A two-entry manifest makes this a multi-companion deployment
    // (multiCompanion derives from companions.length > 1). The process binds to
    // the first (flagship) entry via the environment below.
    writeFileSync(join(systemDataDir, 'companions.json'), `${JSON.stringify({
      postgres: {
        sharedMigrationRole: 'shared_schema_migration',
        sharedMigrationDatabaseUrlRef: { kind: 'env', envName: 'SHARED_MIGRATION_URL' },
      },
      companions: [
        {
          companionId,
          companionDataDir: 'companions/flagship',
          characterCardPath: 'companions/flagship/character-card.json',
          postgresSchema,
          postgresRole,
          postgresDatabaseUrlRef: { kind: 'env', envName: 'FLAGSHIP_DATABASE_URL' },
        },
        {
          companionId: '22222222-2222-4222-8222-222222222222',
          companionDataDir: 'companions/aria',
          characterCardPath: 'companions/aria/character-card.json',
          postgresSchema: 'companion_aria',
          postgresRole: 'companion_aria_runtime',
          postgresDatabaseUrlRef: { kind: 'env', envName: 'ARIA_DATABASE_URL' },
        },
      ],
    })}\n`);
    process.env.PSFN_RUNTIME_ROOT = root;
    process.env.SYSTEM_DATA_DIR = systemDataDir;
    process.env.COMPANION_DATA_DIR = dataDir;
    process.env.WORKSPACE_PATH = join(root, 'workspaces', 'personal', companionId);
    process.env.COMPANION_ID = companionId;
    process.env.CHARACTER_CARD_PATH = cardPath;
    process.env.COMPANION_PG_SCHEMA = postgresSchema;
    process.env.GATEWAY_COMPANION_AUTH_TOKEN = 'v1.agent-token';
    process.env.GATEWAY_SESSION_INTEGRITY_AUTH_TOKEN = 'v1.worker-token';
    const postgresCredentialPath = join(root, 'postgres-database-url');
    writeFileSync(
      postgresCredentialPath,
      'postgres://postgres:8ec0db3f5a927641ec7d05a3b269814f@localhost:5432/psfn_test\n',
      'utf8',
    );
    delete process.env.POSTGRES_DATABASE_URL;
    process.env.POSTGRES_DATABASE_URL_FILE = postgresCredentialPath;
    return { root, companionId, dataDir, cardPath, postgresSchema, postgresRole };
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses data-dir-relative defaults when explicit paths are not set', () => {
    clearRuntimePathEnv();

    const config = loadConfig();
    expect(config.systemDataDir).toBe('./data');
    expect(config.companionDataDir).toBe(resolve('./companion'));
    expect(config.workspacePath).toBe(resolve(
      './workspaces/personal/11111111-1111-4111-8111-111111111111',
    ));
    expect(config.dataDir).toBe('./data');
    expect(config.companionId).toBe('11111111-1111-4111-8111-111111111111');
    expect(config.characterCardPath).toBe(resolve('./companion/companion.json'));
    expect(config.databasePath).toBe(resolve('./companion/state/companion.db'));
    expect(config.memoryRetrievalPolicy).toEqual(createDefaultMemoryRetrievalPolicy());
  });

  it('loads with the retired startup backfill switch still set and reports it as ignored', () => {
    clearRuntimePathEnv();
    process.env.DISCORD_BACKFILL_ON_STARTUP = 'false';

    expect(loadConfig()).not.toHaveProperty('discordBackfillOnStartup');
    expect(getIgnoredJsonBackedConfigEnvKeys(process.env)).toContain('DISCORD_BACKFILL_ON_STARTUP');
  });

  it('requires explicit companion identity wiring', () => {
    clearRuntimePathEnv();
    delete process.env.COMPANION_ID;

    expect(() => loadConfig()).toThrow(
      'COMPANION_ID is required',
    );
  });

  it('derives card/database paths from DATA_DIR when only DATA_DIR is set', () => {
    clearRuntimePathEnv();
    process.env.DATA_DIR = './sandbox-data';

    const config = loadConfig();
    expect(config.systemDataDir).toBe('./sandbox-data');
    expect(config.companionDataDir).toBe(resolve('./sandbox-data'));
    expect(config.workspacePath).toBe(resolve(
      './workspaces/personal/11111111-1111-4111-8111-111111111111',
    ));
    expect(config.dataDir).toBe('./sandbox-data');
    expect(config.characterCardPath).toBe(resolve('./sandbox-data/companion.json'));
    expect(config.databasePath).toBe(resolve('./sandbox-data/state/companion.db'));
  });

  it('rejects a character-card path that drifts from the one-entry manifest', () => {
    clearRuntimePathEnv();
    process.env.DATA_DIR = './sandbox-data';
    process.env.CHARACTER_CARD_PATH = './cards/main.json';

    expect(() => loadConfig()).toThrow(/CHARACTER_CARD_PATH/);
  });

  it('respects an explicit non-authority DATABASE_PATH override', () => {
    clearRuntimePathEnv();
    process.env.DATA_DIR = './sandbox-data';
    process.env.DATABASE_PATH = './db/main.db';

    expect(loadConfig().databasePath).toBe('./db/main.db');
  });

  it('derives database path from DATABASE_BASENAME when DATABASE_PATH is not set', () => {
    clearRuntimePathEnv();
    process.env.DATA_DIR = './sandbox-data';
    process.env.DATABASE_BASENAME = 'Companion Prime';

    const config = loadConfig();
    expect(config.databasePath).toBe(resolve('sandbox-data/state/companion-prime.db'));
  });

  it('supports explicit split system and companion roots', () => {
    clearRuntimePathEnv();
    process.env.SYSTEM_DATA_DIR = './system-data';
    process.env.COMPANION_DATA_DIR = './companion-data';

    const config = loadConfig();
    expect(config.systemDataDir).toBe('./system-data');
    expect(config.companionDataDir).toBe(resolve('./companion-data'));
    expect(config.workspacePath).toBe(resolve(
      './workspaces/personal/11111111-1111-4111-8111-111111111111',
    ));
    expect(config.dataDir).toBe('./system-data');
    expect(config.characterCardPath).toBe(resolve('./companion-data/companion.json'));
    expect(config.databasePath).toBe(resolve('./companion-data/state/companion.db'));
  });

  it('uses the manifest-derived personal workspace instead of an ad hoc gateway override', () => {
    clearRuntimePathEnv();
    process.env.WORKSPACE_PATH = './personal-files';

    const config = loadConfig();
    expect(config.workspacePath).toBe(resolve(
      './workspaces/personal/11111111-1111-4111-8111-111111111111',
    ));
  });

  it('defaults persistence backend to postgres when the required database url is configured', () => {
    clearRuntimePathEnv();

    const config = loadConfig();

    expect(config.persistenceBackend).toBe('postgres');
    expect(config.postgresDatabaseUrl).toBe('postgres://postgres:8ec0db3f5a927641ec7d05a3b269814f@localhost:5432/psfn_test');
  });

  it('accepts the testing-harness Garden verifier without fleet auth (SSO is optional)', () => {
    // psfn-framework-rxp2h: the verifier only guards the fleet SSO Garden
    // router, so on a key-only deployment it is inert rather than a boot error.
    const { root } = configureMultiCompanionEnv();
    writeFileSync(join(root, 'system-data', 'channels.json'), `${JSON.stringify({
      api: {
        testingHarness: {
          principalId: 'testing-harness',
          tokenRef: { kind: 'env', envName: 'TESTING_HARNESS_API_KEY' },
          gardenAdmin: {
            enabled: true,
            principalId: 'testing-harness',
            operatorGrantId: 'testing-harness-garden-grant',
            role: 'admin',
            allowedActions: ['settings.read'],
          },
        },
      },
    })}\n`);
    delete process.env.PSFN_FLEET_AUTH;
    process.env.PSFN_TESTING_HARNESS_GARDEN_VERIFIER = 'true';

    const config = loadAgentConfig();

    expect(config.fleetAuth).toBeUndefined();
  });

  it('loads postgres backend wiring when explicitly configured', () => {
    clearRuntimePathEnv();
    process.env.PERSISTENCE_BACKEND = 'postgres';
    process.env.POSTGRES_DATABASE_URL = 'postgres://postgres:8ec0db3f5a927641ec7d05a3b269814f@localhost:5432/psfn';

    const config = loadConfig();

    expect(config.persistenceBackend).toBe('postgres');
    expect(config.postgresDatabaseUrl).toBe('postgres://postgres:8ec0db3f5a927641ec7d05a3b269814f@localhost:5432/psfn');
  });

  it('fails closed without a postgres database url', () => {
    clearRuntimePathEnv();
    delete process.env.POSTGRES_DATABASE_URL;

    expect(() => loadConfig()).toThrow(
      'POSTGRES_DATABASE_URL is required for runtime persistence',
    );
  });

  it('rejects weak PostgreSQL startup passwords without disclosing a credential URL', () => {
    clearRuntimePathEnv();
    const password = 'CHANGE_ME_private-postgres-credential-0123456789';
    process.env.POSTGRES_DATABASE_URL = `postgresql://postgres:${password}@localhost/psfn`;
    expect(() => loadConfig()).toThrow(/credential/u);
    try { loadConfig(); } catch (error) {
      expect(String(error)).not.toContain(password);
      expect(String(error)).not.toContain('postgresql://');
    }
  });

  it.each(['password=postgres', '%70assword=postgres', 'pass%77ord=postgres', 'password=%70%6f%73%74%67%72%65%73', 'password=unused&password=postgres'])(
    'rejects PostgreSQL authentication query overrides before config startup (%#)', query => {
      clearRuntimePathEnv();
      const password = randomBytes(32).toString('hex');
      const databaseUrl = `postgresql://postgres:${password}@127.0.0.1:5432/psfn?${query}`;
      process.env.POSTGRES_DATABASE_URL = databaseUrl;
      expect(() => loadConfig()).toThrow(/routing or authentication query override/u);
      try { loadConfig(); } catch (error) {
        expect(String(error)).not.toContain(password);
        expect(String(error)).not.toContain(databaseUrl);
      }
    },
  );

  it('preserves non-authentication PostgreSQL query options in a strong startup credential', () => {
    clearRuntimePathEnv();
    const databaseUrl = `postgresql://postgres:${randomBytes(32).toString('hex')}@127.0.0.1:5432/psfn?application_name=credential-test&sslmode=require`;
    process.env.POSTGRES_DATABASE_URL = databaseUrl;
    expect(loadConfig().postgresDatabaseUrl).toBe(databaseUrl);
  });

  it('loads the agent database credential from a secret file without a raw DSN env var', () => {
    clearRuntimePathEnv();
    const root = mkdtempSync(join(tmpdir(), 'psfn-load-agent-postgres-'));
    tempDirs.push(root);
    const credentialPath = join(root, 'database-url');
    writeFileSync(credentialPath, 'postgresql://psfn:file-secret-8d209ef57ab614c39e580b62@postgres/psfn\n', 'utf8');
    delete process.env.POSTGRES_DATABASE_URL;
    process.env.POSTGRES_DATABASE_URL_FILE = credentialPath;
    process.env.GATEWAY_SESSION_INTEGRITY_AUTH_TOKEN = 'v1.worker-proof';
    process.env.WORKSPACE_PATH = resolve(
      './workspaces/personal/11111111-1111-4111-8111-111111111111',
    );

    const config = loadAgentConfig();

    expect(process.env.POSTGRES_DATABASE_URL).toBeUndefined();
    expect(config.postgresDatabaseUrl).toBe('postgresql://psfn:file-secret-8d209ef57ab614c39e580b62@postgres/psfn');
  });

  it.each(['FILE', 'FD'])('rejects weak database passwords read from an isolated agent credential %s', source => {
    clearRuntimePathEnv();
    const root = mkdtempSync(join(tmpdir(), 'psfn-weak-agent-postgres-'));
    tempDirs.push(root);
    const path = join(root, 'database-url');
    const password = 'CHANGE_ME_private-agent-database-credential';
    writeFileSync(path, `postgresql://psfn:${password}@postgres/psfn\n`, { mode: 0o600 });
    delete process.env.POSTGRES_DATABASE_URL;
    process.env.GATEWAY_SESSION_INTEGRITY_AUTH_TOKEN = 'v1.worker-proof';
    process.env.WORKSPACE_PATH = resolve('./workspaces/personal/11111111-1111-4111-8111-111111111111');
    const fd = source === 'FD' ? openSync(path, 'r') : undefined;
    process.env[`POSTGRES_DATABASE_URL_${source}`] = fd === undefined ? path : String(fd);
    expect(() => loadAgentConfig()).toThrow(/credential must be/u);
  });

  it('rejects a raw database credential in the agent process environment', () => {
    clearRuntimePathEnv();
    process.env.GATEWAY_SESSION_INTEGRITY_AUTH_TOKEN = 'v1.worker-proof';
    process.env.WORKSPACE_PATH = resolve(
      './workspaces/personal/11111111-1111-4111-8111-111111111111',
    );

    expect(() => loadAgentConfig()).toThrow(
      'POSTGRES_DATABASE_URL must not be present in the agent process environment',
    );
  });

  it('resolves isolated production-mode defaults when runtime layout mode is production', () => {
    clearRuntimePathEnv();
    process.env.PSFN_RUNTIME_LAYOUT_MODE = 'production';

    const config = loadConfig();
    expect(config.systemDataDir).toBe('./runtime/production/system-data');
    expect(config.companionDataDir).toBe(resolve('./runtime/production/companion-data'));
    expect(config.workspacePath).toBe(resolve(
      './runtime/production/workspaces/personal/11111111-1111-4111-8111-111111111111',
    ));
    expect(config.dataDir).toBe('./runtime/production/system-data');
    expect(config.characterCardPath).toBe(resolve(
      './runtime/production/companion-data/companion.json',
    ));
    expect(config.databasePath).toBe(resolve(
      './runtime/production/companion-data/state/companion.db',
    ));
  });

  it('rejects shared DATA_DIR fallback when runtime layout mode resolves to production', () => {
    clearRuntimePathEnv();
    process.env.NODE_ENV = 'production';
    process.env.DATA_DIR = './shared-data';

    expect(() => loadConfig()).toThrow('DATA_DIR shared-root mode is forbidden');
  });

  it('rejects global TLS verification disable in production runtime layout', () => {
    clearRuntimePathEnv();
    process.env.PSFN_RUNTIME_LAYOUT_MODE = 'production';
    process.env.GATEWAY_TLS_REJECT_UNAUTHORIZED = 'false';

    expect(() => loadConfig()).toThrow(
      'GATEWAY_TLS_REJECT_UNAUTHORIZED=false is not supported in production runtime layout',
    );
  });

  it('rejects NODE_TLS_REJECT_UNAUTHORIZED=0 in production runtime layout', () => {
    clearRuntimePathEnv();
    process.env.PSFN_RUNTIME_LAYOUT_MODE = 'production';
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

    expect(() => loadConfig()).toThrow(
      'NODE_TLS_REJECT_UNAUTHORIZED=0 is not supported in production runtime layout',
    );
  });

  it('rejects partial split-root configuration', () => {
    clearRuntimePathEnv();
    process.env.SYSTEM_DATA_DIR = './system-data';

    expect(() => loadConfig()).toThrow(
      'SYSTEM_DATA_DIR and COMPANION_DATA_DIR must both be set together',
    );
  });

  it('ignores JSON-backed config env vars and keeps canonical defaults until JSON config is loaded', () => {
    clearRuntimePathEnv();
    process.env.PRIMARY_MODEL = 'env-primary';
    process.env.PRIMARY_PROVIDER = 'env-provider';
    process.env.PRIMARY_MAX_TOKENS = '999';
    process.env.DEFAULT_CONTEXT_WINDOW = '4096';
    process.env.EXTRACTION_MODEL = 'env-extraction';
    process.env.EXTRACTION_PROVIDER = 'env-extraction-provider';
    process.env.EXTRACTION_MAX_TOKENS = '111';
    process.env.SESSION_MESSAGE_LIMIT = '77';
    process.env.MAINTENANCE_INTERVAL_MS = '1234';
    process.env.RETRY_MAX_ATTEMPTS = '9';
    process.env.DEEPGRAM_MODEL = 'env-deepgram';
    process.env.DEEPGRAM_STT_ENDPOINT = 'wss://deepgram.invalid/listen';
    process.env.DEEPGRAM_LISTEN_ENDPOINT = 'https://deepgram.invalid/listen';
    process.env.ELEVENLABS_MODEL_ID = 'env-eleven-model';
    process.env.ELEVENLABS_ENDPOINT_BASE = 'https://eleven.invalid/v1';
    process.env.OPENROUTER_MODELS_API_URL = 'https://openrouter.invalid/models';
    process.env.EMBEDDING_PROVIDER = 'api';
    process.env.EMBEDDING_MODEL = 'env-embed-model';
    process.env.EMBEDDING_DIMS = '2048';
    process.env.OLLAMA_URL = 'http://env-ollama.invalid:11434';
    process.env.TRANSFORMERS_MODEL = 'env/transformers-model';
    process.env.TRANSFORMERS_CACHE_DIR = '/tmp/env-hf-cache';
    process.env.EMBEDDING_API_URL = 'https://embed.invalid/v1/embeddings';
    process.env.EMBEDDING_API_MODEL = 'env-embed-api-model';
    process.env.EMBEDDING_API_DIMS = '3072';
    process.env.SESSION_MIRROR_ENABLED = 'false';
    process.env.SESSION_MIRROR_MAX_CHARS = '999';
    process.env.SESSION_MIRROR_ACTIVE_WINDOW_MS = '3000';
    process.env.SESSION_MIRROR_CHANNEL_OVERRIDES = 'discord=false';
    process.env.CONTINUITY_MESSAGE_LIMIT = '77';
    process.env.THINK_MAX_TOKENS = '999999';
    process.env.THINK_MAX_WALL_TIME_MS = '999999';
    process.env.THINK_MAX_SUB_QUERIES = '99';
    process.env.DISCORD_VOICE_ENABLED = 'true';
    process.env.DISCORD_VOICE_GUILD_ID = 'env-guild';
    process.env.DISCORD_VOICE_USER_ID = 'env-user';
    process.env.DISCORD_VOICE_READY_CUE_TEXT = 'env-ready';
    process.env.WYOMING_SHARD_DELEGATION_ENABLED = 'true';
    process.env.WYOMING_SHARD_DELEGATION_SITE_ALLOWLIST = 'site-a,site-b';
    process.env.WYOMING_SHARD_DELEGATION_SATELLITE_ALLOWLIST = 'sat-a';
    process.env.SHARD_TOOLSET_NURSERY = 'env-tool';
    process.env.SHARD_TOOLSET_AUTONOMOUS = 'env-auto';
    process.env.DISCORD_TRIGGER_REACTIONS = '🔥';
    process.env.TELEGRAM_ENABLED = 'true';
    process.env.OBSIDIAN_AUTO_PUBLISH = 'true';
    process.env.TTS_PROVIDER = 'echo';

    const config = loadConfig();
    expect(config.primaryModel).toBe('__owner_file_required__');
    expect(config.primaryProvider).toBe('__owner_file_required__');
    expect(config.primaryMaxTokens).toBe(1);
    expect(config.defaultContextWindow).toBe(128_000);
    expect(config.extractionModel).toBe('__owner_file_required__');
    expect(config.extractionProvider).toBe('__owner_file_required__');
    expect(config.extractionMaxTokens).toBe(1);
    expect(config.sessionMessageLimit).toBe(30);
    expect(config.continuityMessageLimit).toBe(10);
    expect(config.maintenanceIntervalMs).toBe(3_600_000);
    expect(config.retryMaxAttempts).toBe(3);
    expect(config.sessionMirrorEnabled).toBe(true);
    expect(config.sessionMirrorMaxChars).toBe(220);
    expect(config.sessionMirrorActiveWindowMs).toBe(1_800_000);
    expect(config.sessionMirrorChannelOverrides).toEqual({});
    // The bootstrap workbench budget is the shipped seed budget, not an older one.
    const shippedSettings = JSON.parse(
      readFileSync(resolve('config/settings.seed.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(config.analysisWorkbenchMaxTokens).toBe(shippedSettings.analysisWorkbenchMaxTokens);
    expect(config.analysisWorkbenchMaxWallTimeMs).toBe(shippedSettings.analysisWorkbenchMaxWallTimeMs);
    expect(config.analysisWorkbenchMaxSubQueries).toBe(shippedSettings.analysisWorkbenchMaxSubQueries);
    expect(config.fsReadMaxBytes).toBe(100_000);
    expect(config.observerEvalSidecar).toEqual(createDefaultObserverEvalSidecarSettings());
    expect(config.sessionTailCache).toEqual(createDefaultSessionTailCacheSettings());
    expect(config.deepgramModel).toBeUndefined();
    expect(config.deepgramSttEndpoint).toBeUndefined();
    expect(config.deepgramListenEndpoint).toBeUndefined();
    expect(config.elevenLabsModelId).toBeUndefined();
    expect(config.elevenLabsEndpointBase).toBeUndefined();
    expect(config.imageProvider).toBeUndefined();
    expect(config.imageFalCreateModel).toBeUndefined();
    expect(config.imageFalEditModel).toBeUndefined();
    expect(config.imageSelfieEditModel).toBeUndefined();
    expect(config.modelPurposeSelection).toBeUndefined();
    expect(config.openRouterModelsApiUrl).toBeUndefined();
    expect(config.embeddingProvider).toBeUndefined();
    expect(config.embeddingModel).toBeUndefined();
    expect(config.embeddingDims).toBeUndefined();
    expect(config.embeddingOllamaUrl).toBeUndefined();
    expect(config.transformersModel).toBeUndefined();
    expect(config.transformersCacheDir).toBeUndefined();
    expect(config.textEmotionModel).toBeUndefined();
    expect(config.textEmotionCacheDir).toBeUndefined();
    expect(config.textEmotionDtype).toBeUndefined();
    expect(config.embeddingApiUrl).toBeUndefined();
    expect(config.embeddingApiModel).toBeUndefined();
    expect(config.embeddingApiDims).toBeUndefined();
    expect(config.voiceEnabled).toBe(false);
    expect(config.voiceTargetGuildId).toBe('');
    expect(config.voiceTargetUserId).toBe('');
    expect(config.voiceReadyCueText).toBe('');
    expect(config.discordTriggerReactions).toEqual(['👆']);
    expect(config.telegramEnabled).toBe(false);
    expect(config.wyomingShardRouting).toMatchObject({ enabled: false });
    expect(config.shardToolsets).toEqual({});
    expect(config.ttsProvider).toBeUndefined();
  });

  it('still reads secret and bootstrap env wiring', () => {
    clearRuntimePathEnv();
    process.env.DATA_DIR = './sandbox-data';
    process.env.DISCORD_TOKEN = 'discord-secret';
    process.env.DISCORD_BOT_ID = '123456789';
    process.env.DEEPGRAM_API_KEY = 'deepgram-secret';
    process.env.ELEVENLABS_API_KEY = 'eleven-secret';
    process.env.SPEECH_SERVER_API_KEY = 'speech-secret';
    process.env.GATEWAY_TLS_CA_PATH = './certs/dev-ca.pem';

    const config = loadConfig();
    expect(config.dataDir).toBe('./sandbox-data');
    expect(config.discordToken).toBe('discord-secret');
    expect(config.deepgramApiKey).toBe('deepgram-secret');
    expect(config.elevenLabsApiKey).toBe('eleven-secret');
    expect(config.speechServerApiKey).toBe('speech-secret');
    expect(config.gatewayTlsCaPath).toBe('./certs/dev-ca.pem');
  });

  it('defers secret-bearing config materialization when OpenBao is selected', () => {
    clearRuntimePathEnv();
    process.env.DATA_DIR = './sandbox-data';
    process.env.CREDENTIAL_VAULT_BACKEND = 'openbao';
    process.env.OPENBAO_ADDR = 'https://openbao.internal:8200';
    process.env.OPENBAO_TOKEN = 'openbao-token';
    process.env.OPENBAO_KV_MOUNT = 'kv';
    process.env.OPENBAO_KV_PATH = 'psfn/runtime';

    const config = loadConfig();

    expect(config.dataDir).toBe('./sandbox-data');
    expect(config.credentialVault).toBeUndefined();
    expect(config.discordToken).toBe('');
    expect(config.discordBotId).toBe('');
    expect(config.deepgramApiKey).toBeUndefined();
    expect(config.elevenLabsApiKey).toBeUndefined();
    expect(config.speechServerApiKey).toBeUndefined();
    expect(config.falApiKey).toBeUndefined();
  });

  it('keeps agent config free of secret-bearing startup fields', () => {
    clearRuntimePathEnv();
    const root = mkdtempSync(join(tmpdir(), 'psfn-agent-config-'));
    tempDirs.push(root);
    const postgresCredentialPath = join(root, 'postgres-database-url');
    writeFileSync(
      postgresCredentialPath,
      'postgres://postgres:8ec0db3f5a927641ec7d05a3b269814f@localhost:5432/psfn_test\n',
      'utf8',
    );
    delete process.env.POSTGRES_DATABASE_URL;
    process.env.POSTGRES_DATABASE_URL_FILE = postgresCredentialPath;
    process.env.DATA_DIR = './sandbox-data';
    process.env.DISCORD_TOKEN = 'discord-secret';
    process.env.DISCORD_BOT_ID = '123456789';
    process.env.DEEPGRAM_API_KEY = 'deepgram-secret';
    process.env.ELEVENLABS_API_KEY = 'eleven-secret';
    process.env.SPEECH_SERVER_API_KEY = 'speech-secret';
    process.env.FAL_API_KEY = 'fal-secret';
    process.env.GATEWAY_SESSION_INTEGRITY_AUTH_TOKEN = 'v1.worker-token';
    process.env.WORKSPACE_PATH = resolve(
      './workspaces/personal/11111111-1111-4111-8111-111111111111',
    );

    const config = loadAgentConfig() as Record<string, unknown>;

    expect(config.dataDir).toBe('./sandbox-data');
    expect(config.discordToken).toBeUndefined();
    expect(config.discordBotId).toBeUndefined();
    expect(config.credentialVault).toBeUndefined();
    expect(config.deepgramApiKey).toBeUndefined();
    expect(config.elevenLabsApiKey).toBeUndefined();
    expect(config.speechServerApiKey).toBeUndefined();
    expect(config.falApiKey).toBeUndefined();
  });

  it('requires the isolated session-integrity credential for every agent topology', () => {
    clearRuntimePathEnv();
    process.env.WORKSPACE_PATH = resolve(
      './workspaces/personal/11111111-1111-4111-8111-111111111111',
    );

    expect(() => loadAgentConfig()).toThrow(/GATEWAY_SESSION_INTEGRITY_AUTH_TOKEN/);
  });

  it('binds a multi-companion agent to its canonical fleet tuple', () => {
    const expected = configureMultiCompanionEnv();

    const config = loadAgentConfig();

    expect(config.companionRuntimeIdentity).toMatchObject({
      companionId: expected.companionId,
      companionDataDir: expected.dataDir,
      characterCardPath: expected.cardPath,
      postgresSchema: expected.postgresSchema,
      postgresRole: expected.postgresRole,
      personalWorkspacePath: join(expected.root, 'workspaces', 'personal', expected.companionId),
    });
    expect(config.workspacePath).toBe(
      join(expected.root, 'workspaces', 'personal', expected.companionId),
    );
    expect(config.gatewayCompanionAuthToken).toBe('v1.agent-token');
    expect(config.gatewaySessionIntegrityAuthToken).toBe('v1.worker-token');
  });

  it('binds a one-entry agent to its canonical fleet tuple', () => {
    clearRuntimePathEnv();
    const root = mkdtempSync(join(tmpdir(), 'psfn-load-config-one-entry-'));
    tempDirs.push(root);
    const systemDataDir = join(root, 'system-data');
    const companionId = '11111111-1111-4111-8111-111111111111';
    const companionDataDir = join(root, 'companions/main');
    const characterCardPath = join(companionDataDir, 'companion.json');
    const workspacePath = join(root, 'workspaces/personal', companionId);
    mkdirSync(systemDataDir, { recursive: true });
    mkdirSync(companionDataDir, { recursive: true });
    mkdirSync(workspacePath, { recursive: true });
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
        postgresDatabaseUrlRef: { kind: 'env', envName: 'COMPANION_MAIN_DATABASE_URL' },
      }],
    })}\n`);
    const postgresCredentialPath = join(root, 'postgres-database-url');
    writeFileSync(
      postgresCredentialPath,
      'postgres://companion_main_runtime:97b2fa63d451e80c6be904f72d3185ac@localhost:5432/psfn_test\n',
      'utf8',
    );
    process.env.PSFN_RUNTIME_ROOT = root;
    process.env.SYSTEM_DATA_DIR = systemDataDir;
    process.env.COMPANION_DATA_DIR = companionDataDir;
    process.env.WORKSPACE_PATH = workspacePath;
    process.env.CHARACTER_CARD_PATH = characterCardPath;
    process.env.COMPANION_ID = companionId;
    process.env.COMPANION_PG_SCHEMA = 'companion_main';
    process.env.GATEWAY_COMPANION_AUTH_TOKEN = 'v1.agent-token';
    process.env.GATEWAY_SESSION_INTEGRITY_AUTH_TOKEN = 'v1.worker-token';
    delete process.env.POSTGRES_DATABASE_URL;
    process.env.POSTGRES_DATABASE_URL_FILE = postgresCredentialPath;

    const config = loadAgentConfig();

    expect(config.multiCompanion).toBe(false);
    expect(config.companionFleet?.companions).toHaveLength(1);
    expect(config.companionRuntimeIdentity).toMatchObject({
      companionId,
      companionDataDir,
      characterCardPath,
      postgresSchema: 'companion_main',
      postgresRole: 'companion_main_runtime',
      personalWorkspacePath: workspacePath,
    });
    expect(config.postgresSchema).toBe('companion_main');
    expect(config.postgresRole).toBe('companion_main_runtime');
  });

  it('rejects direct multi-companion agent launches with tuple drift', () => {
    const expected = configureMultiCompanionEnv();
    process.env.COMPANION_DATA_DIR = join(expected.root, 'companions/other');
    expect(() => loadAgentConfig()).toThrow(/COMPANION_DATA_DIR/);

    configureMultiCompanionEnv();
    process.env.CHARACTER_CARD_PATH = join(expected.root, 'companions/other/card.json');
    expect(() => loadAgentConfig()).toThrow(/CHARACTER_CARD_PATH/);

    configureMultiCompanionEnv();
    process.env.COMPANION_PG_SCHEMA = 'companion_other';
    expect(() => loadAgentConfig()).toThrow(/COMPANION_PG_SCHEMA/);

    configureMultiCompanionEnv();
    process.env.WORKSPACE_PATH = join(expected.root, 'workspaces', 'personal', 'other');
    expect(() => loadAgentConfig()).toThrow(/WORKSPACE_PATH/);
  });

  it('requires both role-bound gateway credentials for multi-companion agents', () => {
    configureMultiCompanionEnv();
    delete process.env.GATEWAY_SESSION_INTEGRITY_AUTH_TOKEN;

    expect(() => loadAgentConfig()).toThrow(/GATEWAY_SESSION_INTEGRITY_AUTH_TOKEN/);
  });

  it('projects operator config without companion or database credentials', () => {
    const config = loadOperatorConfig({
      COMPANION_ID: '22222222-2222-4222-8222-222222222222',
      DISCORD_TOKEN: 'sentinel-discord',
      DISCORD_BOT_ID: 'sentinel-bot',
      DEEPGRAM_API_KEY: 'sentinel-deepgram',
      ELEVENLABS_API_KEY: 'sentinel-eleven',
      SPEECH_SERVER_API_KEY: 'sentinel-speech',
      FAL_API_KEY: 'sentinel-fal',
      POSTGRES_DATABASE_URL: 'postgres://sentinel-secret@localhost/db',
      GATEWAY_COMPANION_AUTH_TOKEN: 'sentinel-agent-token',
      GATEWAY_SESSION_INTEGRITY_AUTH_TOKEN: 'sentinel-worker-token',
    }) as Record<string, unknown>;

    expect(config.discordToken).toBeUndefined();
    expect(config.discordBotId).toBeUndefined();
    expect(config.deepgramApiKey).toBeUndefined();
    expect(config.elevenLabsApiKey).toBeUndefined();
    expect(config.speechServerApiKey).toBeUndefined();
    expect(config.falApiKey).toBeUndefined();
    expect(config.postgresDatabaseUrl).toBeUndefined();
    expect(config.gatewayCompanionAuthToken).toBeUndefined();
    expect(config.gatewaySessionIntegrityAuthToken).toBeUndefined();
  });

  it('does not read a companion database credential file in the operator process', () => {
    const config = loadOperatorConfig({
      COMPANION_ID: '22222222-2222-4222-8222-222222222222',
      POSTGRES_DATABASE_URL_FILE: '/does/not/exist/operator-must-not-read-this',
    }) as Record<string, unknown>;

    expect(config.postgresDatabaseUrl).toBeUndefined();
  });

  it('projects an operator config without a database credential when none is provided', () => {
    const config = loadOperatorConfig({
      COMPANION_ID: '22222222-2222-4222-8222-222222222222',
    }) as Record<string, unknown>;

    expect(config.postgresDatabaseUrl).toBeUndefined();
  });

  it('projects a multi-companion operator without a companion identity or personal workspace', () => {
    configureMultiCompanionEnv();
    delete process.env.COMPANION_ID;
    delete process.env.CHARACTER_CARD_PATH;
    delete process.env.COMPANION_PG_SCHEMA;
    delete process.env.WORKSPACE_PATH;

    const config = loadOperatorConfig();

    expect(config.multiCompanion).toBe(true);
    expect(config.companionFleet).toBeDefined();
    expect(config.companionId).toBeUndefined();
    expect(config.companionRuntimeIdentity).toBeUndefined();
    expect(config.workspacePath).toBeUndefined();
    expect(config.postgresSchema).toBeUndefined();
  });

  it('fails closed when DISCORD_TOKEN is set without DISCORD_BOT_ID', () => {
    clearRuntimePathEnv();
    process.env.DISCORD_TOKEN = 'discord-secret';

    expect(() => loadConfig()).toThrow(
      'DISCORD_BOT_ID is required when DISCORD_TOKEN is configured',
    );
  });

  it('fails closed when DISCORD_BOT_ID is set without DISCORD_TOKEN', () => {
    clearRuntimePathEnv();
    process.env.DISCORD_BOT_ID = '123456789';

    expect(() => loadConfig()).toThrow(
      'DISCORD_TOKEN is required when DISCORD_BOT_ID is configured',
    );
  });
});
