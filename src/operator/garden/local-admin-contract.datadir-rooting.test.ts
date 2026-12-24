import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventBus } from '../../shared/event-bus.js';
import {
  buildEpisodicWatermarkLaneDefinitions,
  createInProcessGardenAdminContract,
} from './local-admin-contract.js';
import { createPromptStatePort } from '../../core/identity/prompt-state-port.js';
import { InMemoryMemoryStore } from '../../test-support/in-memory-memory-store.js';
import { SessionStore } from '../../persistence/sessions/store.js';
import { SessionManager } from '../../core/session/manager.js';
import { Scheduler } from '../../core/scheduler/scheduler.js';
import { ShardManager } from '../../faculties/shards/manager.js';
import {
  resolveReflectionPolicyPath,
  resolveReflectionMetacognitionJournalPath,
} from '../../persistence/layout.js';
import type { CharacterCardV2 } from '../../core/identity/types.js';
import { createOwnerFileConfigStore } from '../../system/config/config-store.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { PER_COMPANION_OWNER_FILES } from '../../system/config/settings-contract.js';
import type { LLMProviderPort } from '../../core/agent/contracts.js';
import { readLastActiveSession } from '../../system/lifecycle/notifications.js';
import { createSessionActivityTracker } from '../../app/agent/session-activity.js';
import { startIcpRuntimeAvailability } from '../../app/agent/icp-runtime-availability.js';
import type { FleetGardenRequestContext } from './garden-request-context.js';

/**
 * Regression guard for psfn-framework-dnll.4: per-companion state files owned by
 * the Garden admin surface must resolve under companionDataDir, NOT the shared
 * system-data root (config.dataDir). On a multi-companion fleet the two roots
 * differ, so any file rooted at config.dataDir collides across companions.
 */

const testCard: CharacterCardV2 = {
  spec: 'chara_card_v2',
  spec_version: '2.0',
  data: {
    name: 'RootingTestBot',
    description: 'dataDir-rooting regression character',
    personality: 'Calm',
    scenario: '',
    first_mes: '',
    mes_example: '',
    system_prompt: '',
    post_history_instructions: '',
    tags: ['test'],
    creator: 'tester',
  },
};

describe('createInProcessGardenAdminContract per-companion dataDir rooting (dnll.4)', () => {
  let rootDir: string;
  let systemDataDir: string;
  let companionDataDir: string;
  let sessionsDir: string;
  let sessionStore: SessionStore;
  let sessionManager: SessionManager;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'dnll4-rooting-'));
    systemDataDir = join(rootDir, 'system-data');
    companionDataDir = join(rootDir, 'companion-data', 'companion-uuid');
    sessionsDir = join(companionDataDir, 'sessions');
    mkdirSync(systemDataDir, { recursive: true });
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(join(systemDataDir, 'settings.json'), '{}\n', 'utf-8');
    // The contract eagerly resolves the companion name from the character card.
    writeFileSync(
      join(companionDataDir, 'character.json'),
      `${JSON.stringify(testCard, null, 2)}\n`,
      'utf-8',
    );
    writeFileSync(
      join(companionDataDir, 'capability-tier.json'),
      `${JSON.stringify({ tier: 'nursery', customTokens: [] }, null, 2)}\n`,
      'utf-8',
    );
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  function buildContract(configureEventBus?: (eventBus: EventBus) => void, runtimeHooks?: SubstrateConfig['runtimeHooks']) {
    // Distinct roots: dataDir is the shared system-data root; companionDataDir
    // is this companion's private root — exactly the single-release fleet shape.
    const config: SubstrateConfig = {
      primaryModel: 'test-model',
      primaryProvider: 'test',
      extractionModel: 'test-extract',
      extractionProvider: 'test',
      discordToken: '',
      discordBotId: '123',
      companionId: 'companion-uuid',
      gatewaySessionIntegrityAuthToken: `v1.${'b'.repeat(64)}`,
      characterCardPath: join(companionDataDir, 'character.json'),
      dataDir: systemDataDir,
      companionDataDir,
      databasePath: '',
      sessionHistoryBudgetPct: 6,
      memoryRetrievalBudgetPct: 2,
      sessionMessageLimit: 30,
      memoryRetrievalLimit: 15,
      extractionInterval: 5,
      primaryMaxTokens: 16384,
      extractionMaxTokens: 8192,
      maintenanceIntervalMs: 300_000,
      defaultContextWindow: 128_000,
      extractionThresholdPct: 30,
      compactionThresholdPct: 70,
      modelRoster: {
        chat: { model: 'test-model', provider: 'test', maxTokens: 16384, contextWindow: 128_000 },
      },
      ...(runtimeHooks ? { runtimeHooks } : {}),
    };

    const eventBus = new EventBus();
    configureEventBus?.(eventBus);
    const memoryStore = new InMemoryMemoryStore().asPort();
    sessionStore = new SessionStore(sessionsDir);
    sessionManager = new SessionManager(sessionStore, config, eventBus);
    const scheduler = new Scheduler(eventBus);
    scheduler.registerHeartbeat(() => {});
    const mockLlmProvider = { stream: vi.fn(), complete: vi.fn() } as unknown as LLMProviderPort;
    const shardManager = new ShardManager({
      snapshotParentCapabilityGrant: () => ({
        tier: 'custom',
        customTokens: ['shard.spawn'],
        grantedTokens: ['shard.spawn'],
      }),
      eventBus,
      llmProvider: mockLlmProvider,
      sessionStore,
      embeddingService: null,
      memoryProvider: null,
      config,
      parentSystemPrompt: '',
    });

    return createInProcessGardenAdminContract({
      env: {},
      memoryStore,
      sessionStore,
      sessionManager,
      scheduler,
      shardManager,
      eventBus,
      characterCard: testCard,
      config,
      embeddingService: null,
      promptState: createPromptStatePort({}),
      startupRuntimeSettings: createOwnerFileConfigStore({ dataDir: systemDataDir, companionDataDir })
        .loadEffectiveRuntimeSettings(),
    });
  }

  it('roots the Garden reflection-policy under companionDataDir, not system-data', () => {
    const services = buildContract();
    const policyPath = (services.scheduler as unknown as {
      policyStore: { filePath: string };
    }).policyStore.filePath;

    expect(policyPath).toBe(resolveReflectionPolicyPath(companionDataDir));
    expect(policyPath.startsWith(companionDataDir)).toBe(true);
    expect(policyPath.startsWith(systemDataDir)).toBe(false);
    expect(policyPath).not.toBe(resolveReflectionPolicyPath(systemDataDir));
  });

  it('roots the scheduler reflection-metacognition journal under companionDataDir', () => {
    const services = buildContract();
    const journalPath = (services.scheduler as unknown as {
      reflectionMetacognitionJournal: { filePath: string };
    }).reflectionMetacognitionJournal.filePath;

    expect(journalPath).toBe(resolveReflectionMetacognitionJournalPath(companionDataDir));
    expect(journalPath.startsWith(companionDataDir)).toBe(true);
    expect(journalPath.startsWith(systemDataDir)).toBe(false);
  });

  it('writes garden-audit-history.jsonl under companionDataDir, not system-data', () => {
    const services = buildContract();
    services.auditHistory.appendGardenEntry({
      actionType: 'settings_change',
      decision: 'allowed',
      narrative: 'dnll.4 rooting probe',
      actor: 'operator',
    });

    expect(existsSync(join(companionDataDir, 'garden-audit-history.jsonl'))).toBe(true);
    expect(existsSync(join(systemDataDir, 'garden-audit-history.jsonl'))).toBe(false);
  });

  it('persists a content-free concern action in operator audit without pressuring companion context', () => {
    const services = buildContract();
    sessionManager.recordUserMessage(
      'api:companion-home',
      'Keep me informed about protected administration.',
      'person-1',
      'Person',
    );
    const context = {
      kind: 'fleet_principal',
      requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      decisionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      authorizationEventId: 'authorization-event-a',
      resolvedAt: '2026-08-06T17:59:59.000Z',
      versions: {
        authorityGeneration: 1, globalAuthEpoch: 1, sessionAuthnVersion: 1,
        sessionAuthzVersion: 1, bindingVersion: 1, grantVersion: 1, policyVersion: 1,
      },
      issuedAt: 1,
      expiresAt: 2,
      actor: {
        kind: 'fleet_principal', principalId: 'principal-owner-a', provider: 'discord',
        providerSubjectId: 'provider-subject-must-not-persist', contactId: 'contact-owner-a',
        contactBindingId: 'binding-owner-a', role: 'owner', operatorGrantId: 'grant-a',
        sessionRecordId: 'session-a', sessionAssurance: 'escalated', accessMode: 'sole_admin',
      },
      action: 'cogsec.manage',
      resource: {
        routeId: 'POST /api/admin/concerns/:concernId/resolve',
        scope: 'personal_workspace', area: 'cognitive_security',
        companionId: '11111111-1111-4111-8111-111111111111',
        pathParams: { concernId: 'protected-concern-id-must-not-persist' }, query: {},
      },
      subjectRelation: 'current_companion',
      authorization: {
        action: 'cogsec.manage', baseRole: 'admin',
        resource: { scope: 'personal_workspace', area: 'cognitive_security' },
        subjectRelation: 'current_companion',
        requirements: { assurance: 'escalated', confirmation: 'explicit', approvals: ['cogsec'] },
        publicAccess: 'never', recoveryAccess: 'forbidden',
      },
    } as FleetGardenRequestContext;

    services.subjectAudit?.recordConcernAction({
      context,
      action: 'resolve',
      reason: 'Verify the remediation after a policy incident',
    });

    const durableAudit = readFileSync(join(companionDataDir, 'garden-audit-history.jsonl'), 'utf8');
    const contextNotices = sessionStore.getRecent('api:companion-home', 10)
      .filter(entry => entry.role === 'system' && entry.content.includes('protected administration'));
    expect(contextNotices).toHaveLength(0);
    expect(durableAudit).toContain('principal-owner-a');
    expect(durableAudit).toContain('Cognitive Security concern');
    expect(durableAudit).toContain('Verify the remediation after a policy incident');
    expect(durableAudit).not.toContain('protected-concern-id-must-not-persist');
    expect(durableAudit).not.toContain('provider-subject-must-not-persist');
  });

  it('shows a models.json edit the companion did not take over, until a good one follows', async () => {
    const seedDir = join(process.cwd(), 'config');
    for (const seed of readdirSync(seedDir).filter(name => name.endsWith('.seed.json'))) {
      const ownerFile = seed.replace('.seed.json', '.json');
      copyFileSync(join(seedDir, seed), join(PER_COMPANION_OWNER_FILES.has(ownerFile) ? companionDataDir : systemDataDir, ownerFile));
    }
    let refusal: Error | null = new Error('slot "vision" is gone');
    const services = buildContract(undefined, { refreshModels: () => { if (refusal) throw refusal; } });
    const modelsPath = join(systemDataDir, 'models.json');
    const models = readFileSync(modelsPath, 'utf8');
    let editedAtSeconds = Date.now() / 1_000;
    const statusAfterEdit = async (text: string) => {
      writeFileSync(modelsPath, text, 'utf8');
      editedAtSeconds += 1;
      utimesSync(modelsPath, editedAtSeconds, editedAtSeconds);
      services.ownerFileReloadWatcher?.poll();
      return (await services.settings.getSettingsData()).status;
    };

    try {
      expect(await statusAfterEdit(models)).toMatchObject({
        status: 'degraded',
        divergences: [{ key: 'models', state: 'diverged', detail: expect.stringContaining('slot "vision" is gone') }],
      });
      refusal = null;
      expect(await statusAfterEdit(models)).toMatchObject({ status: 'healthy' });
      // A file nobody can read is no status: the settings themselves fail with the reason.
      await expect(statusAfterEdit('{')).rejects.toThrow('Invalid JSON owner file');
      expect(await statusAfterEdit(models)).toMatchObject({ status: 'healthy' });
    } finally {
      services.ownerFileReloadWatcher?.close();
    }
  });

  it('uses nightly cadence rather than the wiki review window for watermark staleness', () => {
    const definitions = buildEpisodicWatermarkLaneDefinitions({
      episodeSynthesis: { daytimeSlots: ['09:00', '12:00', '15:00', '18:00'] },
      arcFormation: { passIntervalDays: 6 },
    });

    expect(definitions.find(definition => definition.processor === 'episodic_synthesis')?.intervalMs)
      .toBe(15 * 60 * 60_000);
    expect(definitions.find(definition => definition.processor === 'wiki_pass')?.intervalMs)
      .toBe(24 * 60 * 60_000);
  });

  it('persists an operator tier-change notice into the companion latest conversation', async () => {
    const services = buildContract();
    sessionManager.recordUserMessage(
      'api:companion-home',
      'Please tell me if your capabilities change.',
      'person-1',
      'Person',
    );

    const result = await services.settings.saveSubConfigJson('capabilities', JSON.stringify({
      tier: 'custom',
      customTokens: ['identity.read', 'memory.delete'],
    }));

    expect(result.ok).toBe(true);
    const notices = sessionStore.getRecent('api:companion-home', 10)
      .filter(entry => entry.role === 'system' && entry.authorId === 'system:capability-policy');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.content).toContain('[System notice: capability access changed]');
    expect(notices[0]?.content).toContain('from "nursery" to "custom"');
    expect(notices[0]?.content).toContain('Newly granted: none.');
    expect(notices[0]?.content).toContain('Withdrawn:');
    expect(notices[0]?.content).toContain('identity.write.runtime');
    expect(notices[0]?.content).toContain('memory.write');
    expect(notices[0]?.content).toContain('not a fault in you');
  });

  it('reports failure when the required companion-capability withdrawal fence rejects', async () => {
    writeFileSync(
      join(companionDataDir, 'capability-tier.json'),
      `${JSON.stringify({ tier: 'autonomous', customTokens: [] }, null, 2)}\n`,
      'utf-8',
    );
    let markFenceReached!: () => void;
    let rejectFence!: (reason: Error) => void;
    const fenceReached = new Promise<void>(resolve => {
      markFenceReached = resolve;
    });
    const services = buildContract((eventBus) => {
      eventBus.on('capability.tier.changed', async () => await new Promise<void>((_resolve, reject) => {
        rejectFence = reject;
        markFenceReached();
      }));
    });

    let saveSettled = false;
    const save = services.settings.saveSubConfigJson('capabilities', JSON.stringify({
      tier: 'custom',
      customTokens: ['identity.read'],
    }));
    void save.finally(() => {
      saveSettled = true;
    });

    await fenceReached;
    expect(saveSettled).toBe(false);
    rejectFence(new Error('runtime availability clear rejected'));
    const result = await save;

    expect(result).toMatchObject({
      ok: true,
      status: {
        status: 'degraded',
        divergences: [{ key: 'capabilities', state: 'diverged' }],
      },
    });
    if (!result.ok || !result.status) {
      throw new Error('expected a degraded capability-withdrawal result');
    }
    expect(result.status.detail).toContain('runtime availability clear rejected');
  });

  // psfn-framework-n97hp: the kube-test composition shape — a fleet release
  // running ONE companion, so `config.multiCompanion === false` and the agent
  // never built an ICP runtime-availability lane. The required withdrawal fence
  // used to have no consumer at all in that shape; these two cases pin the
  // regression and the fix side by side.
  it('diverges the capability save when nothing consumes the required withdrawal fence', async () => {
    writeFileSync(
      join(companionDataDir, 'capability-tier.json'),
      `${JSON.stringify({ tier: 'autonomous', customTokens: [] }, null, 2)}\n`,
      'utf-8',
    );
    const services = buildContract();

    const result = await services.settings.saveSubConfigJson('capabilities', JSON.stringify({
      tier: 'custom',
      customTokens: ['identity.read'],
    }));

    expect(result).toMatchObject({
      ok: true,
      status: {
        status: 'degraded',
        divergences: [{ key: 'capabilities', state: 'diverged' }],
      },
    });
    if (!result.ok || !result.status) {
      throw new Error('expected a degraded capability-withdrawal result');
    }
    expect(result.status.detail).toContain(
      'Required event "capability.tier.changed" has no registered consumers',
    );
  });

  it('holds the required withdrawal fence with the single-companion ICP consumer registered', async () => {
    writeFileSync(
      join(companionDataDir, 'capability-tier.json'),
      `${JSON.stringify({ tier: 'autonomous', customTokens: [] }, null, 2)}\n`,
      'utf-8',
    );
    let capturedEventBus!: EventBus;
    const services = buildContract((eventBus) => {
      capturedEventBus = eventBus;
    });
    // Exactly what src/app/agent/main.ts composes when multiCompanion is false:
    // the consumer is started with a null lane, so it registers and no-ops
    // rather than reaching for a gateway that carries no ICP autonomy broker.
    const icpRuntimeAvailability = await startIcpRuntimeAvailability({
      eventBus: capturedEventBus,
      lane: null,
    });

    try {
      const result = await services.settings.saveSubConfigJson('capabilities', JSON.stringify({
        tier: 'apprentice',
        customTokens: [],
      }));

      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected the capability save to succeed');
      expect(result.status?.divergences ?? []).not.toContainEqual(
        expect.objectContaining({ key: 'capabilities', state: 'diverged' }),
      );
      expect(result.status?.detail ?? '').not.toContain('no registered consumers');
    } finally {
      icpRuntimeAvailability.stop();
    }
  });

  it('delivers a pre-conversation tier notice into the next conversation on any channel', async () => {
    const services = buildContract();

    const result = await services.settings.saveSubConfigJson('capabilities', JSON.stringify({
      tier: 'apprentice',
      customTokens: [],
    }));

    expect(result.ok).toBe(true);
    expect(readLastActiveSession(companionDataDir)).toBeNull();
    expect(sessionManager.listRecentSessions()).toHaveLength(0);

    const trackSessionActivity = createSessionActivityTracker(
      sessionManager,
      companionDataDir,
    );
    trackSessionActivity({
      channelId: 'discord:123456789012345',
      channelType: 'discord',
      authorId: 'person-1',
      authorName: 'Person',
      content: 'Hello',
      timestamp: new Date('2026-07-30T12:00:00Z'),
    });

    const notices = sessionStore.getRecent('discord:123456789012345', 10)
      .filter(entry => entry.role === 'system' && entry.authorId === 'system:capability-policy');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.content).toContain('from "nursery" to "apprentice"');
    expect(notices[0]?.content).toContain('Current granted capabilities:');
    expect(readLastActiveSession(companionDataDir)).toMatchObject({
      sessionId: 'discord:123456789012345',
      channelType: 'discord',
    });
  });
});
