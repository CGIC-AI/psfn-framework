import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  DEFAULT_CONTINUOUS_RUNTIME_ROOT,
  DEFAULT_CONTINUOUS_COMPANION_DATA_DIR,
  DEFAULT_CONTINUOUS_SYSTEM_DATA_DIR,
  DEFAULT_PRODUCTION_RUNTIME_ROOT,
  RUNTIME_LAYOUT_MODE,
  ensurePersistenceLayout,
  migrateLegacyPersistenceLayout,
  resolveBackupsDir,
  resolveCharacterCardHistoryPath,
  resolveCoreMemoryPath,
  resolveConfiguredCompanionDataDir,
  resolveConfiguredSystemDataDir,
  resolveContactsDir,
  resolveContinuityDir,
  resolveGeneratedImagesDir,
  resolveReflectionPolicyPath,
  resolveIntrospectionConsentLedgerPath,
  resolveIntrospectionValuesFindingsPath,
  resolveIdentityAssetsDir,
  resolvePersonalDocsDir,
  resolvePersonalDownloadsDir,
  resolvePersonalExperimentsDir,
  resolvePersonalImagesDir,
  resolvePersonalJournalDir,
  resolvePersonalKnowledgeDir,
  resolvePersonalWikiDir,
  resolvePersonalModulesDir,
  resolvePersonalScratchpadDir,
  resolvePersonalSkillsDir,
  resolvePersonalTempDir,
  resolveInternalRoleEnvelopeLedgerPath,
  resolveInternalRoleEnvelopesDir,
  resolveLegacyValuesJournalPath,
  resolveLastActiveSessionPath,
  resolvePendingCapabilityNoticesPath,
  resolveNotesDir,
  resolvePersistenceRoots,
  resolvePromptHistoryPath,
  resolvePromptLayersPath,
  resolveNorthStarPath,
  resolveOutreachOutboxLedgerPath,
  resolvePostTurnActionQueuePath,
  resolvePromptRegistryHistoryPath,
  resolvePromptRegistryPath,
  resolveReflectionJournalPath,
  resolveConcernResolutionArcJournalPath,
  resolveReflectionMetacognitionDir,
  resolveReflectionMetacognitionJournalPath,
  resolveReflectionNotesDir,
  resolveRuntimeLayoutMode,
  resolveRuntimePathSnapshotFromConfig,
  resolveRuntimePathLayout,
  resolveSafeguardAuditTrailPath,
  resolveShardSessionMemorySyncAuditPath,
  resolveScratchpadMirrorPath,
  resolveSessionsDir,
  resolveValuesJournalPath,
  ensurePersonalFilesLayout,
} from './layout.js';
import { normalizeRuntimeLayoutMode } from '../shared/runtime-layout-mode.js';

function writeJournalEntry(filePath: string, channelId: string): void {
  writeFileSync(
    filePath,
    `${JSON.stringify({
      type: 'message',
      id: 1,
      channelId,
      timestamp: 1_706_000_000_000,
      role: 'assistant',
      content: 'test',
    })}\n`,
    'utf-8',
  );
}

describe('persistence layout', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'psfn-layout-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('resolves canonical companion-state paths under a companion data directory', () => {
    const dataDir = join(tempDir, 'companion');

    expect(resolveSessionsDir(dataDir)).toBe(join(dataDir, 'state', 'sessions'));
    expect(resolveNotesDir(dataDir)).toBe(join(dataDir, 'state', 'notes'));
    expect(resolveContactsDir(dataDir)).toBe(join(dataDir, 'state', 'contacts'));
    expect(resolveContinuityDir(dataDir)).toBe(join(dataDir, 'state', 'contacts', 'continuity'));
    expect(resolveValuesJournalPath(dataDir)).toBe(join(dataDir, 'state', 'notes', 'values.jsonl'));
    expect(resolveLegacyValuesJournalPath(dataDir)).toBe(join(dataDir, 'values.jsonl'));
    expect(resolveReflectionNotesDir(dataDir)).toBe(join(dataDir, 'state', 'notes', 'reflections'));
    expect(resolveReflectionJournalPath(dataDir)).toBe(join(dataDir, 'state', 'notes', 'reflections', 'journal.jsonl'));
    expect(resolveConcernResolutionArcJournalPath(dataDir)).toBe(join(dataDir, 'state', 'notes', 'reflections', 'concern-arcs.jsonl'));
    expect(resolveReflectionMetacognitionDir(dataDir)).toBe(join(dataDir, 'state', 'notes', 'reflections', 'metacognition'));
    expect(resolveReflectionMetacognitionJournalPath(dataDir)).toBe(join(dataDir, 'state', 'notes', 'reflections', 'metacognition', 'journal.jsonl'));
    expect(resolveScratchpadMirrorPath(dataDir)).toBe(join(dataDir, 'state', 'notes', 'scratchpad.json'));
    expect(resolveCoreMemoryPath(dataDir)).toBe(join(dataDir, 'state', 'core_memory.json'));
    expect(resolveInternalRoleEnvelopesDir(dataDir)).toBe(join(dataDir, 'state', 'internal-role-envelopes'));
    expect(resolveInternalRoleEnvelopeLedgerPath(dataDir, 'discord:dm/primary')).toBe(
      join(dataDir, 'state', 'internal-role-envelopes', 'discord%3Adm%2Fprimary.jsonl'),
    );
    expect(resolveCharacterCardHistoryPath(dataDir)).toBe(join(dataDir, 'state', 'character-card-history.jsonl'));
    expect(resolvePromptLayersPath(dataDir)).toBe(join(dataDir, 'state', 'prompt-layers.json'));
    expect(resolvePromptHistoryPath(dataDir)).toBe(join(dataDir, 'state', 'prompt-history.jsonl'));
    expect(resolvePromptRegistryPath(dataDir)).toBe(join(dataDir, 'state', 'prompt-registry.json'));
    expect(resolvePromptRegistryHistoryPath(dataDir)).toBe(join(dataDir, 'state', 'prompt-registry-history.jsonl'));
    expect(resolveNorthStarPath(dataDir)).toBe(join(dataDir, 'state', 'north-star.json'));
    expect(resolveReflectionPolicyPath(dataDir)).toBe(join(dataDir, 'state', 'heartbeat-policy.json'));
    expect(resolveIntrospectionConsentLedgerPath(dataDir)).toBe(join(dataDir, 'state', 'introspection-consent.jsonl'));
    expect(resolveIntrospectionValuesFindingsPath(dataDir)).toBe(join(dataDir, 'state', 'introspection-values-findings.jsonl'));
    expect(resolvePostTurnActionQueuePath(dataDir)).toBe(join(dataDir, 'state', 'post-turn-actions.queue.json'));
    expect(resolveOutreachOutboxLedgerPath(dataDir)).toBe(join(dataDir, 'state', 'outreach-outbox.jsonl'));
    expect(resolveSafeguardAuditTrailPath(dataDir)).toBe(join(dataDir, 'state', 'safeguards-audit.jsonl'));
    expect(resolveShardSessionMemorySyncAuditPath(dataDir)).toBe(
      join(dataDir, 'state', 'shard-session-memory-sync-audit.jsonl'),
    );
    expect(resolveIdentityAssetsDir(dataDir)).toBe(join(dataDir, 'state', 'identity-assets'));
    expect(resolveGeneratedImagesDir(dataDir)).toBe(join(dataDir, 'images'));
    expect(resolveBackupsDir(dataDir)).toBe(join(dataDir, 'backups'));
    expect(resolveLastActiveSessionPath(dataDir)).toBe(join(dataDir, 'state', 'last_active_channel.json'));
    expect(resolvePendingCapabilityNoticesPath(dataDir)).toBe(
      join(dataDir, 'state', 'pending-capability-notices.jsonl'),
    );
  });

  it('uses split continuous defaults when no explicit roots are configured', () => {
    expect(resolvePersistenceRoots()).toEqual({
      systemDataDir: './data',
      companionDataDir: './companion',
      usesLegacySharedDataDir: false,
    });
    expect(resolvePersistenceRoots({ legacyDataDir: '/tmp/shared-root' })).toEqual({
      systemDataDir: '/tmp/shared-root',
      companionDataDir: '/tmp/shared-root',
      usesLegacySharedDataDir: true,
    });
  });

  it('resolves explicit system/companion split roots', () => {
    expect(resolvePersistenceRoots({
      systemDataDir: '/tmp/system-data',
      companionDataDir: '/tmp/companion-data',
    })).toEqual({
      systemDataDir: '/tmp/system-data',
      companionDataDir: '/tmp/companion-data',
      usesLegacySharedDataDir: false,
    });
  });

  it('rejects ambiguous or invalid split-root configuration', () => {
    expect(() => resolvePersistenceRoots({
      systemDataDir: '/tmp/system-data',
    })).toThrow('SYSTEM_DATA_DIR and COMPANION_DATA_DIR must both be set together');
    expect(() => resolvePersistenceRoots({
      companionDataDir: '/tmp/companion-data',
    })).toThrow('SYSTEM_DATA_DIR and COMPANION_DATA_DIR must both be set together');
    expect(() => resolvePersistenceRoots({
      systemDataDir: '/tmp/shared',
      companionDataDir: '/tmp/shared',
    })).toThrow('SYSTEM_DATA_DIR and COMPANION_DATA_DIR must point to different roots');
  });

  it('normalizes runtime layout mode aliases and defaults from NODE_ENV', () => {
    expect(normalizeRuntimeLayoutMode('prod')).toBe(RUNTIME_LAYOUT_MODE.PRODUCTION);
    expect(normalizeRuntimeLayoutMode('DEV')).toBe(RUNTIME_LAYOUT_MODE.CONTINUOUS);
    expect(resolveRuntimeLayoutMode({ nodeEnv: 'production' })).toBe(RUNTIME_LAYOUT_MODE.PRODUCTION);
    expect(resolveRuntimeLayoutMode({ nodeEnv: 'development' })).toBe(RUNTIME_LAYOUT_MODE.CONTINUOUS);
    expect(() => resolveRuntimeLayoutMode({ mode: 'staging' })).toThrow(
      'Unsupported PSFN_RUNTIME_LAYOUT_MODE "staging"',
    );
  });

  it('resolves continuous-mode defaults with split companion root', () => {
    expect(resolveRuntimePathLayout()).toEqual({
      mode: RUNTIME_LAYOUT_MODE.CONTINUOUS,
      runtimeRootDir: DEFAULT_CONTINUOUS_RUNTIME_ROOT,
      systemDataDir: DEFAULT_CONTINUOUS_SYSTEM_DATA_DIR,
      companionDataDir: DEFAULT_CONTINUOUS_COMPANION_DATA_DIR,
      workspacePath: './workspace',
      logsDir: './logs',
      tempDir: './tmp',
      backupsDir: resolveBackupsDir('./companion'),
      usesLegacySharedDataDir: false,
    });
  });

  it('resolves a runtime path snapshot once from config-owned roots', () => {
    const snapshot = resolveRuntimePathSnapshotFromConfig(
      {
        systemDataDir: '/srv/psfn/system-data',
        companionDataDir: '/srv/psfn/companion-data',
      },
      {
        mode: RUNTIME_LAYOUT_MODE.PRODUCTION,
        runtimeRootDir: '/srv/psfn/runtime',
        workspacePath: '/srv/psfn/runtime/workspace',
      },
    );

    expect(snapshot.systemDataDir).toBe('/srv/psfn/system-data');
    expect(snapshot.companionDataDir).toBe('/srv/psfn/companion-data');
    expect(snapshot.runtimePathLayout.systemDataDir).toBe('/srv/psfn/system-data');
    expect(snapshot.runtimePathLayout.companionDataDir).toBe('/srv/psfn/companion-data');
    expect(snapshot.workspacePath).toBe('/srv/psfn/runtime/workspace');
    expect(snapshot.workspaceRoot).toBe('/srv/psfn/runtime/workspace');
  });

  it('resolves production-mode defaults with isolated roots', () => {
    expect(resolveRuntimePathLayout({
      mode: RUNTIME_LAYOUT_MODE.PRODUCTION,
    })).toEqual({
      mode: RUNTIME_LAYOUT_MODE.PRODUCTION,
      runtimeRootDir: DEFAULT_PRODUCTION_RUNTIME_ROOT,
      systemDataDir: `${DEFAULT_PRODUCTION_RUNTIME_ROOT}/system-data`,
      companionDataDir: `${DEFAULT_PRODUCTION_RUNTIME_ROOT}/companion-data`,
      workspacePath: `${DEFAULT_PRODUCTION_RUNTIME_ROOT}/workspace`,
      logsDir: `${DEFAULT_PRODUCTION_RUNTIME_ROOT}/logs`,
      tempDir: `${DEFAULT_PRODUCTION_RUNTIME_ROOT}/tmp`,
      backupsDir: `${DEFAULT_PRODUCTION_RUNTIME_ROOT}/backups`,
      usesLegacySharedDataDir: false,
    });
  });

  it('rejects production mode when DATA_DIR shared-root fallback would be used', () => {
    expect(() => resolveRuntimePathLayout({
      mode: RUNTIME_LAYOUT_MODE.PRODUCTION,
      legacyDataDir: '/srv/shared-data',
    })).toThrow('DATA_DIR shared-root mode is forbidden');
  });

  it('rejects duplicate and overlapping mutable roots in production mode', () => {
    expect(() => resolveRuntimePathLayout({
      mode: RUNTIME_LAYOUT_MODE.PRODUCTION,
      systemDataDir: '/srv/psfn/system-data',
      companionDataDir: '/srv/psfn/companion-data',
      workspacePath: '/srv/psfn/companion-data',
    })).toThrow('Personal workspace path');

    expect(() => resolveRuntimePathLayout({
      mode: RUNTIME_LAYOUT_MODE.PRODUCTION,
      systemDataDir: '/srv/psfn/system-data',
      companionDataDir: '/srv/psfn/companion-data',
      backupsDir: '/srv/psfn/companion-data/backups',
    })).toThrow('must not overlap');
  });

  it('derives continuous split-root defaults from explicit runtime root', () => {
    const layout = resolveRuntimePathLayout({
      mode: RUNTIME_LAYOUT_MODE.CONTINUOUS,
      runtimeRootDir: '/srv/psfn/continuous',
    });
    expect(layout.systemDataDir).toBe('/srv/psfn/continuous/data');
    expect(layout.companionDataDir).toBe('/srv/psfn/continuous/companion');
    expect(layout.workspacePath).toBe('/srv/psfn/continuous/workspace');
    expect(layout.logsDir).toBe('/srv/psfn/continuous/logs');
    expect(layout.tempDir).toBe('/srv/psfn/continuous/tmp');
  });

  it('rejects personal workspace roots that overlap runtime state in continuous mode', () => {
    expect(() => resolveRuntimePathLayout({
      mode: RUNTIME_LAYOUT_MODE.CONTINUOUS,
      systemDataDir: '/srv/psfn/system-data',
      companionDataDir: '/srv/psfn/companion-data',
      workspacePath: '/srv/psfn/companion-data',
    })).toThrow('Personal workspace path');

    expect(() => resolveRuntimePathLayout({
      mode: RUNTIME_LAYOUT_MODE.CONTINUOUS,
      legacyDataDir: '/srv/psfn/data',
      workspacePath: '/srv/psfn/data/personal',
    })).toThrow('must not overlap runtime state root');
  });

  it('resolves configured system and companion dirs from config-style objects', () => {
    expect(resolveConfiguredSystemDataDir({
      dataDir: '/tmp/legacy',
    })).toBe('/tmp/legacy');
    expect(resolveConfiguredCompanionDataDir({
      dataDir: '/tmp/legacy',
    })).toBe('/tmp/legacy');
    expect(resolveConfiguredSystemDataDir({
      dataDir: '/tmp/legacy',
      systemDataDir: '/tmp/system',
      companionDataDir: '/tmp/companion',
    })).toBe('/tmp/system');
    expect(resolveConfiguredCompanionDataDir({
      dataDir: '/tmp/legacy',
      systemDataDir: '/tmp/system',
      companionDataDir: '/tmp/companion',
    })).toBe('/tmp/companion');
  });

  it('creates all expected persistence directories', () => {
    const dataDir = join(tempDir, 'data');

    ensurePersistenceLayout(dataDir);

    const dirs = [
      dataDir,
      resolveSessionsDir(dataDir),
      resolveNotesDir(dataDir),
      resolveReflectionNotesDir(dataDir),
      resolveReflectionMetacognitionDir(dataDir),
      resolveContactsDir(dataDir),
      resolveContinuityDir(dataDir),
      resolveInternalRoleEnvelopesDir(dataDir),
      resolveGeneratedImagesDir(dataDir),
      resolveBackupsDir(dataDir),
    ];
    for (const dir of dirs) {
      expect(existsSync(dir)).toBe(true);
      expect(statSync(dir).isDirectory()).toBe(true);
    }
  });

  it('creates the personal files skeleton separately from runtime state', () => {
    const personalFilesDir = join(tempDir, 'companion');

    ensurePersonalFilesLayout(personalFilesDir);

    const dirs = [
      personalFilesDir,
      resolvePersonalDocsDir(personalFilesDir),
      resolvePersonalDownloadsDir(personalFilesDir),
      resolvePersonalImagesDir(personalFilesDir),
      resolvePersonalJournalDir(personalFilesDir),
      resolvePersonalKnowledgeDir(personalFilesDir),
      resolvePersonalWikiDir(personalFilesDir),
      resolvePersonalScratchpadDir(personalFilesDir),
      resolvePersonalSkillsDir(personalFilesDir),
      resolvePersonalModulesDir(personalFilesDir),
      resolvePersonalExperimentsDir(personalFilesDir),
      resolvePersonalTempDir(personalFilesDir),
    ];

    for (const dir of dirs) {
      expect(existsSync(dir)).toBe(true);
      expect(statSync(dir).isDirectory()).toBe(true);
    }
  });

  it('migrates legacy continuity files from sessions to contacts/continuity', () => {
    const dataDir = join(tempDir, 'data');
    const sessionsDir = resolveSessionsDir(dataDir);
    mkdirSync(sessionsDir, { recursive: true });

    const continuityContent = '{"id":"legacy"}\n';
    const continuitySource = join(sessionsDir, 'user_alpha.jsonl');
    writeFileSync(continuitySource, continuityContent, 'utf-8');

    const chatSource = join(sessionsDir, '20260302_general_010101.jsonl');
    writeJournalEntry(chatSource, 'discord:general');

    migrateLegacyPersistenceLayout(dataDir);

    const continuityTarget = join(resolveContinuityDir(dataDir), 'user_alpha.jsonl');
    expect(existsSync(continuitySource)).toBe(false);
    expect(existsSync(continuityTarget)).toBe(true);
    expect(readFileSync(continuityTarget, 'utf-8')).toBe(continuityContent);
    expect(existsSync(chatSource)).toBe(true);
  });

  it('keeps legacy continuity source when target file already exists', () => {
    const dataDir = join(tempDir, 'data');
    const sessionsDir = resolveSessionsDir(dataDir);
    const continuityDir = resolveContinuityDir(dataDir);
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(continuityDir, { recursive: true });

    const sourcePath = join(sessionsDir, 'user_beta.jsonl');
    const targetPath = join(continuityDir, 'user_beta.jsonl');
    writeFileSync(sourcePath, 'source\n', 'utf-8');
    writeFileSync(targetPath, 'target\n', 'utf-8');

    migrateLegacyPersistenceLayout(dataDir);

    expect(existsSync(sourcePath)).toBe(true);
    expect(readFileSync(sourcePath, 'utf-8')).toBe('source\n');
    expect(readFileSync(targetPath, 'utf-8')).toBe('target\n');
  });

  it('moves reflection sessions into notes/reflections and prunes channel index entries', () => {
    const dataDir = join(tempDir, 'data');
    const sessionsDir = resolveSessionsDir(dataDir);
    mkdirSync(sessionsDir, { recursive: true });

    const reflectionFile = '20260302_reflection_010102.jsonl';
    const regularFile = '20260302_general_010103.jsonl';
    writeJournalEntry(join(sessionsDir, reflectionFile), 'internal:reflection:daily');
    writeJournalEntry(join(sessionsDir, regularFile), 'discord:general');
    writeFileSync(join(sessionsDir, '_channel_index.json'), JSON.stringify({
      version: 1,
      channels: {
        'internal:reflection:daily': { filename: reflectionFile },
        'discord:general': { filename: regularFile },
      },
    }), 'utf-8');

    migrateLegacyPersistenceLayout(dataDir);

    const reflectionTarget = join(resolveReflectionNotesDir(dataDir), reflectionFile);
    expect(existsSync(join(sessionsDir, reflectionFile))).toBe(false);
    expect(existsSync(reflectionTarget)).toBe(true);
    expect(existsSync(join(sessionsDir, regularFile))).toBe(true);

    const indexPayload = JSON.parse(readFileSync(join(sessionsDir, '_channel_index.json'), 'utf-8')) as {
      channels: Record<string, unknown>;
    };
    expect(indexPayload.channels['internal:reflection:daily']).toBeUndefined();
    expect(indexPayload.channels['discord:general']).toBeDefined();
  });

  it('moves a reflection session whose file name already carries the channel', () => {
    const dataDir = join(tempDir, 'data');
    const sessionsDir = resolveSessionsDir(dataDir);
    mkdirSync(sessionsDir, { recursive: true });
    // As makeReadableFilePath named them while reflections were still saved as sessions.
    const reflectionFile = '20260302_internal-reflection-daily_unknown_010102.jsonl';
    const regularFile = '20260302_internal-heartbeat_unknown_010103.jsonl';
    writeJournalEntry(join(sessionsDir, reflectionFile), 'internal:reflection:daily');
    writeJournalEntry(join(sessionsDir, regularFile), 'internal:heartbeat');

    migrateLegacyPersistenceLayout(dataDir);

    expect(existsSync(join(resolveReflectionNotesDir(dataDir), reflectionFile))).toBe(true);
    expect(existsSync(join(sessionsDir, reflectionFile))).toBe(false);
    expect(existsSync(join(sessionsDir, regularFile))).toBe(true);
  });

  it('adds a timestamp suffix when reflection destination filename already exists', () => {
    const dataDir = join(tempDir, 'data');
    const sessionsDir = resolveSessionsDir(dataDir);
    const reflectionsDir = resolveReflectionNotesDir(dataDir);
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(reflectionsDir, { recursive: true });

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(424242);
    const filename = '20260302_reflection_010104.jsonl';
    const sourcePath = join(sessionsDir, filename);
    const existingTargetPath = join(reflectionsDir, filename);
    const uniqueTargetPath = join(reflectionsDir, '20260302_reflection_010104-424242.jsonl');

    writeJournalEntry(sourcePath, 'internal:reflection:collision');
    writeFileSync(existingTargetPath, 'existing\n', 'utf-8');

    migrateLegacyPersistenceLayout(dataDir);

    expect(nowSpy).toBeDefined();
    expect(existsSync(sourcePath)).toBe(false);
    expect(readFileSync(existingTargetPath, 'utf-8')).toBe('existing\n');
    expect(existsSync(uniqueTargetPath)).toBe(true);
  });
});
