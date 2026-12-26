import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_BACKGROUND_WORK_TUNING,
  DEFAULT_BACKGROUND_MAINTENANCE_CONFIG,
  loadSchedulerConfig,
  SCHEDULER_FILE_NAME,
} from './scheduler-config.js';
import { migrateLegacySchedulerOwner } from './scheduler-owner-migration.js';
import { DEFAULT_ICP_AUTONOMY_SCHEDULER_CONFIG } from './icp-autonomy-scheduler-config.js';
import { DEFAULT_INTENTION_FOLLOW_UP_SCHEDULER_CONFIG } from './scheduler-config/intention-follow-up.js';
import {
  createDefaultParticipationAppraiserSettings,
  createDefaultRoomParticipationLeaseSettings,
  createDefaultRoomSignalSettings,
} from './participation-config.js';
import { DEFAULT_HEALTH_DETECTORS_CONFIG } from './scheduler-config/health-detectors.js';
import { DEFAULT_HUMAN_ESCALATION_CONFIG } from './scheduler-config/human-escalation.js';
import { DEFAULT_FLEET_STAGGER_CONFIG } from './scheduler-config/fleet-stagger.js';
import { DEFAULT_BLIND_REVIEWER_CONFIG } from './scheduler-config/blind-review.js';
import { DEFAULT_INTROSPECTION_AUDIT_CONFIG } from './scheduler-config/introspection.js';
import { createDefaultFreeTimeChooserSettings } from './free-time-chooser-config.js';

const fixturePath = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'scheduler.pre-bundled-owner.json',
);
let tempDir: string | null = null;

function prepareOwner(mutator?: (owner: Record<string, unknown>) => void): {
  dataDir: string;
  filePath: string;
  original: Record<string, unknown>;
} {
  tempDir = mkdtempSync(join(tmpdir(), 'scheduler-owner-migration-'));
  const filePath = join(tempDir, SCHEDULER_FILE_NAME);
  const original = JSON.parse(readFileSync(fixturePath, 'utf8')) as Record<string, unknown>;
  mutator?.(original);
  writeFileSync(filePath, `${JSON.stringify(original, null, 2)}\n`, 'utf8');
  return { dataDir: tempDir, filePath, original };
}

function makePreCaretakerCanonical(owner: Record<string, unknown>): void {
  delete owner.salienceDecayIntervalMs;
  if (typeof owner.socialGraphBuilder === 'object' && owner.socialGraphBuilder !== null) {
    delete (owner.socialGraphBuilder as Record<string, unknown>).intervalMs;
  }
  owner.backgroundMaintenance = structuredClone(DEFAULT_BACKGROUND_MAINTENANCE_CONFIG);
  delete (owner.backgroundMaintenance as Record<string, unknown>).sharedWorldWikiCaretaker;
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
});

describe('migrateLegacySchedulerOwner', () => {
  it('CLI requires an explicit companion owner root even when layout env is configured', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'scheduler-owner-cli-'));
    const dataDir = join(tempDir, 'data');
    const systemDataDir = join(tempDir, 'system-data');
    const companionDataDir = join(tempDir, 'companion-data');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(systemDataDir, { recursive: true });
    mkdirSync(companionDataDir, { recursive: true });
    const legacyBytes = readFileSync(fixturePath, 'utf8');
    writeFileSync(join(dataDir, SCHEDULER_FILE_NAME), legacyBytes, 'utf8');
    writeFileSync(join(systemDataDir, SCHEDULER_FILE_NAME), legacyBytes, 'utf8');
    writeFileSync(join(companionDataDir, SCHEDULER_FILE_NAME), legacyBytes, 'utf8');
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

    const result = spawnSync(
      resolve(repoRoot, 'node_modules/.bin/tsx'),
      [resolve(repoRoot, 'src/app/maintenance/migrate-scheduler-owner.ts'), '--apply'],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          PSFN_SKIP_DOTENV: 'true',
          DATA_DIR: dataDir,
          SYSTEM_DATA_DIR: systemDataDir,
          COMPANION_DATA_DIR: companionDataDir,
        },
      },
    );

    expect(result.status, `${result.stderr}${result.stdout}`).toBe(1);
    expect(`${result.stderr}${result.stdout}`).toContain('--data-dir is required');
    expect(readFileSync(join(dataDir, SCHEDULER_FILE_NAME), 'utf8')).toBe(legacyBytes);
    expect(readFileSync(join(systemDataDir, SCHEDULER_FILE_NAME), 'utf8')).toBe(legacyBytes);
    expect(readFileSync(join(companionDataDir, SCHEDULER_FILE_NAME), 'utf8')).toBe(legacyBytes);
  });

  it('CLI migrates only the explicitly selected companion owner root', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'scheduler-owner-cli-explicit-'));
    const systemDataDir = join(tempDir, 'system-data');
    const companionDataDir = join(tempDir, 'companion-data');
    mkdirSync(systemDataDir, { recursive: true });
    mkdirSync(companionDataDir, { recursive: true });
    const legacyBytes = readFileSync(fixturePath, 'utf8');
    writeFileSync(join(systemDataDir, SCHEDULER_FILE_NAME), legacyBytes, 'utf8');
    writeFileSync(join(companionDataDir, SCHEDULER_FILE_NAME), legacyBytes, 'utf8');
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

    const result = spawnSync(
      resolve(repoRoot, 'node_modules/.bin/tsx'),
      [
        resolve(repoRoot, 'src/app/maintenance/migrate-scheduler-owner.ts'),
        '--apply',
        '--data-dir',
        companionDataDir,
      ],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          PSFN_SKIP_DOTENV: 'true',
          SYSTEM_DATA_DIR: systemDataDir,
          COMPANION_DATA_DIR: companionDataDir,
        },
      },
    );

    expect(result.status, `${result.stderr}${result.stdout}`).toBe(0);
    expect(readFileSync(join(systemDataDir, SCHEDULER_FILE_NAME), 'utf8')).toBe(legacyBytes);
    expect(loadSchedulerConfig(companionDataDir).backgroundMaintenance.intervalMs).toBe(3_600_000);
  });

  it('dry-runs the deterministic pre-bundled owner without touching it', () => {
    const { dataDir, filePath } = prepareOwner();
    const before = readFileSync(filePath, 'utf8');

    expect(migrateLegacySchedulerOwner({ dataDir })).toMatchObject({
      mode: 'dry-run',
      status: 'planned',
      selectedIntervalMs: 3_600_000,
      selectedFrom: 'salienceDecayIntervalMs',
      legacyIntervals: {
        salienceDecayIntervalMs: 3_600_000,
        socialGraphBuilderIntervalMs: 1_800_000,
      },
      removedPaths: ['salienceDecayIntervalMs', 'socialGraphBuilder.intervalMs', 'temporalWakeup.wakeSummary', 'artifactLifecycle'],
    });
    expect(readFileSync(filePath, 'utf8')).toBe(before);
  });

  it('refuses a scheduler owner leaf symlink without importing or replacing its target', () => {
    const { dataDir, filePath } = prepareOwner();
    const otherCompanionDir = join(dataDir, 'other-companion');
    const otherCompanionOwner = join(otherCompanionDir, SCHEDULER_FILE_NAME);
    mkdirSync(otherCompanionDir);
    const targetBytes = readFileSync(filePath, 'utf8');
    writeFileSync(otherCompanionOwner, targetBytes, 'utf8');
    rmSync(filePath);
    symlinkSync(otherCompanionOwner, filePath);

    expect(() => migrateLegacySchedulerOwner({ dataDir, apply: true })).toThrow(
      /regular file without symlinks/,
    );
    expect(lstatSync(filePath).isSymbolicLink()).toBe(true);
    expect(readFileSync(otherCompanionOwner, 'utf8')).toBe(targetBytes);
  });

  it('refuses a symlinked data-directory ancestor without mutating its scheduler owner', () => {
    const { dataDir, filePath } = prepareOwner();
    const realCompanionDir = join(dataDir, 'real-companion');
    const linkedCompanionDir = join(dataDir, 'linked-companion');
    mkdirSync(realCompanionDir);
    const realOwnerPath = join(realCompanionDir, SCHEDULER_FILE_NAME);
    renameSync(filePath, realOwnerPath);
    symlinkSync(realCompanionDir, linkedCompanionDir);
    const before = readFileSync(realOwnerPath, 'utf8');

    expect(() => migrateLegacySchedulerOwner({
      dataDir: linkedCompanionDir,
      apply: true,
    })).toThrow(/directory without symlinks/);
    expect(readFileSync(realOwnerPath, 'utf8')).toBe(before);
  });

  it('fails closed and cleans its temporary when the pinned data directory path is swapped', () => {
    const { dataDir, filePath } = prepareOwner();
    const movedDataDir = `${dataDir}-moved`;
    const before = readFileSync(filePath, 'utf8');
    const replacementBytes = '{"replacement":true}\n';

    try {
      expect(() => migrateLegacySchedulerOwner({
        dataDir,
        apply: true,
        faultInjection: (stage) => {
          if (stage !== 'after_file_sync') return;
          renameSync(dataDir, movedDataDir);
          mkdirSync(dataDir);
          writeFileSync(filePath, replacementBytes, 'utf8');
        },
      })).toThrow(/changed identity/);

      expect(readFileSync(join(movedDataDir, SCHEDULER_FILE_NAME), 'utf8')).toBe(before);
      expect(readFileSync(filePath, 'utf8')).toBe(replacementBytes);
      expect(readdirSync(movedDataDir).filter(name => name.endsWith('.tmp'))).toEqual([]);
    } finally {
      rmSync(movedDataDir, { recursive: true, force: true });
    }
  });

  it('validates then atomically applies once while preserving unrelated owner data', () => {
    const { dataDir, filePath, original } = prepareOwner((owner) => {
      owner.operatorExtension = { note: 'preserve me', enabled: true };
    });

    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      mode: 'apply',
      status: 'applied',
      selectedIntervalMs: 3_600_000,
      selectedFrom: 'salienceDecayIntervalMs',
    });
    const migratedRaw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    expect(migratedRaw).not.toHaveProperty('salienceDecayIntervalMs');
    expect(migratedRaw.socialGraphBuilder).toEqual({
      coPresenceMinSessions: 3,
      coPresenceWindowMinutes: 1440,
      scanMemoryLimit: 500,
    });
    expect(migratedRaw.backgroundMaintenance).toEqual({
      intervalMs: 3_600_000,
      sharedWorldWikiCaretaker: {
        batchSize: 25,
      },
      doingMirrorLetters: {
        batchSize: 25,
        maxDeliveryFailures: 5,
      },
      ambientPresence: {
        minIdleMinutes: 180,
        minNoteIntervalMinutes: 360,
      },
      concernGrooming: {
        maxActiveConcerns: 7,
      },
    });
    // cziwg: the retired artifactLifecycle block is removed.
    expect(migratedRaw).not.toHaveProperty('artifactLifecycle');
    // c4twp: only the retired wakeSummary block leaves temporalWakeup.
    const { wakeSummary: retiredWakeSummary, ...keptTemporalWakeup } = original.temporalWakeup as Record<string, unknown>;
    expect(retiredWakeSummary).toBeDefined();
    expect(migratedRaw.temporalWakeup).toEqual(keptTemporalWakeup);
    expect(migratedRaw.operatorExtension).toEqual(original.operatorExtension);
    expect(loadSchedulerConfig(dataDir).backgroundMaintenance.intervalMs).toBe(3_600_000);
    expect(loadSchedulerConfig(dataDir).intentionFollowUp)
      .toEqual(DEFAULT_INTENTION_FOLLOW_UP_SCHEDULER_CONFIG);

    const inodeAfterApply = statSync(filePath).ino;
    const bytesAfterApply = readFileSync(filePath, 'utf8');
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      mode: 'apply',
      status: 'not_needed',
    });
    expect(readFileSync(filePath, 'utf8')).toBe(bytesAfterApply);
    expect(statSync(filePath).ino).toBe(inodeAfterApply);
  });

  it('seeds the missing room-signal admission policy into an existing socialAutonomy block', () => {
    const { dataDir, filePath } = prepareOwner((owner) => {
      makePreCaretakerCanonical(owner);
      owner.socialAutonomy = {
        passiveNameCandidate: { enabled: true },
        appraiser: { enabled: true },
      };
    });

    expect(migrateLegacySchedulerOwner({ dataDir })).toMatchObject({
      mode: 'dry-run',
      status: 'planned',
      addedPaths: expect.arrayContaining(['socialAutonomy.roomSignal']),
    });
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      mode: 'apply',
      status: 'applied',
      addedPaths: expect.arrayContaining(['socialAutonomy.roomSignal']),
    });

    // The seeded posture is the conservative public default: signal off and no
    // contextual room role admitted, so untrusted members stay direct-address-only.
    const seeded = loadSchedulerConfig(dataDir).socialAutonomy.roomSignal;
    expect(seeded).toEqual(createDefaultRoomSignalSettings());
    expect(seeded.enabled).toBe(true);
    expect(seeded.classifier.enabled).toBe(false);
    expect(seeded.contextualEligibleRoomRoles).toEqual([]);

    const bytes = readFileSync(filePath, 'utf8');
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true }))
      .toMatchObject({ status: 'not_needed' });
    expect(readFileSync(filePath, 'utf8')).toBe(bytes);
  });

  it('seeds the missing room-participation lease posture into an existing socialAutonomy block', () => {
    const { dataDir, filePath } = prepareOwner((owner) => {
      makePreCaretakerCanonical(owner);
      owner.socialAutonomy = {
        passiveNameCandidate: { enabled: true },
        appraiser: { enabled: true },
      };
    });
    const before = readFileSync(filePath, 'utf8');

    expect(migrateLegacySchedulerOwner({ dataDir })).toMatchObject({
      mode: 'dry-run',
      status: 'planned',
      addedPaths: expect.arrayContaining(['socialAutonomy.roomParticipationLease']),
    });
    expect(readFileSync(filePath, 'utf8')).toBe(before);

    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      mode: 'apply',
      status: 'applied',
      addedPaths: expect.arrayContaining(['socialAutonomy.roomParticipationLease']),
    });
    // The seeded posture is the conservative public default: continuation off.
    expect(loadSchedulerConfig(dataDir).socialAutonomy.roomParticipationLease)
      .toEqual(createDefaultRoomParticipationLeaseSettings());
    const migratedRaw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    expect((migratedRaw.socialAutonomy as Record<string, unknown>).passiveNameCandidate)
      .toEqual({ enabled: true });

    const bytesAfterApply = readFileSync(filePath, 'utf8');
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      mode: 'apply',
      status: 'not_needed',
    });
    expect(readFileSync(filePath, 'utf8')).toBe(bytesAfterApply);
  });

  it('dry-runs, applies, and idempotently preserves the missing-only ICP hold policy upgrade', () => {
    const { dataDir, filePath } = prepareOwner((owner) => {
      delete owner.salienceDecayIntervalMs;
      if (typeof owner.socialGraphBuilder === 'object' && owner.socialGraphBuilder !== null) {
        delete (owner.socialGraphBuilder as Record<string, unknown>).intervalMs;
      }
      owner.backgroundMaintenance = structuredClone(DEFAULT_BACKGROUND_MAINTENANCE_CONFIG);
      delete (owner.icpAutonomy as Record<string, unknown>).policyHolds;
    });
    const before = readFileSync(filePath, 'utf8');

    expect(migrateLegacySchedulerOwner({ dataDir })).toMatchObject({
      mode: 'dry-run',
      status: 'planned',
      addedPaths: [
        'backgroundWork.postTurn.maxAttempts',
        'icpAutonomy.policyHolds',
        'intentionFollowUp',
        'healthDetectors',
        'humanEscalation',
        'fleetStagger',
      ],
    });
    expect(readFileSync(filePath, 'utf8')).toBe(before);

    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      mode: 'apply',
      status: 'applied',
      addedPaths: [
        'backgroundWork.postTurn.maxAttempts',
        'icpAutonomy.policyHolds',
        'intentionFollowUp',
        'healthDetectors',
        'humanEscalation',
        'fleetStagger',
      ],
    });
    expect(loadSchedulerConfig(dataDir).icpAutonomy.policyHolds)
      .toEqual(DEFAULT_ICP_AUTONOMY_SCHEDULER_CONFIG.policyHolds);

    const inodeAfterApply = statSync(filePath).ino;
    const bytesAfterApply = readFileSync(filePath, 'utf8');
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      mode: 'apply',
      status: 'not_needed',
    });
    expect(readFileSync(filePath, 'utf8')).toBe(bytesAfterApply);
    expect(statSync(filePath).ino).toBe(inodeAfterApply);
  });

  it('plans then removes only the retired temporalWakeup.wakeSummary block, idempotently (c4twp)', () => {
    const { dataDir, filePath } = prepareOwner();
    migrateLegacySchedulerOwner({ dataDir, apply: true });
    const canonical = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    expect(canonical.temporalWakeup).not.toHaveProperty('wakeSummary');
    // An owner that is otherwise current still carries the retired block.
    const stale = structuredClone(canonical);
    (stale.temporalWakeup as Record<string, unknown>).wakeSummary = { sessionSummaryMaxTokens: 160 };
    writeFileSync(filePath, `${JSON.stringify(stale, null, 2)}\n`, 'utf8');
    expect(() => loadSchedulerConfig(dataDir)).toThrow(/wakeSummary was retired/u);
    const before = readFileSync(filePath, 'utf8');

    const planned = migrateLegacySchedulerOwner({ dataDir });
    expect(planned).toEqual({
      mode: 'dry-run',
      status: 'planned',
      filePath,
      removedPaths: ['temporalWakeup.wakeSummary'],
    });
    expect(readFileSync(filePath, 'utf8')).toBe(before);

    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      status: 'applied',
      removedPaths: ['temporalWakeup.wakeSummary'],
    });
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual(canonical);
    expect(() => loadSchedulerConfig(dataDir)).not.toThrow();
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({ status: 'not_needed' });
  });

  it('moves an inherited 8000 ms appraisal deadline to the current default, idempotently (0eq2x)', () => {
    const { dataDir, filePath } = prepareOwner();
    migrateLegacySchedulerOwner({ dataDir, apply: true });
    const canonical = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    const withAppraiser = (deadline: number, maxOutputTokens = 1_500) => {
      const owner = structuredClone(canonical);
      const socialAutonomy = (owner.socialAutonomy ?? {}) as Record<string, unknown>;
      owner.socialAutonomy = socialAutonomy;
      socialAutonomy.appraiser = {
        ...(socialAutonomy.appraiser as Record<string, unknown> | undefined),
        enabled: true,
        appraisalDeadlineMs: deadline,
        appraisalMaxOutputTokens: maxOutputTokens,
        transcriptMessageCap: 8,
        transcriptMessageChars: 500,
      };
      writeFileSync(filePath, `${JSON.stringify(owner, null, 2)}\n`, 'utf8');
    };
    const deadlineOnDisk = () => (((JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>)
      .socialAutonomy as Record<string, unknown>).appraiser as Record<string, unknown>).appraisalDeadlineMs;

    withAppraiser(8_000);
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      status: 'applied',
      upgradedPaths: ['socialAutonomy.appraiser.appraisalDeadlineMs'],
    });
    expect(deadlineOnDisk()).toBe(createDefaultParticipationAppraiserSettings().appraisalDeadlineMs);
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({ status: 'not_needed' });

    // A deadline the operator chose is never rewritten.
    withAppraiser(12_000);
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).not.toHaveProperty('upgradedPaths');
    expect(deadlineOnDisk()).toBe(12_000);

    // 9z2z9: the seeded 200-token output budget truncated reasoning-model
    // verdicts; an inherited 200 moves to the current default, others stay.
    const maxTokensOnDisk = () => (((JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>)
      .socialAutonomy as Record<string, unknown>).appraiser as Record<string, unknown>).appraisalMaxOutputTokens;
    withAppraiser(12_000, 200);
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      status: 'applied',
      upgradedPaths: ['socialAutonomy.appraiser.appraisalMaxOutputTokens'],
    });
    expect(maxTokensOnDisk()).toBe(createDefaultParticipationAppraiserSettings().appraisalMaxOutputTokens);
    expect(deadlineOnDisk()).toBe(12_000);
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({ status: 'not_needed' });
    withAppraiser(12_000, 600);
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).not.toHaveProperty('upgradedPaths');
    expect(maxTokensOnDisk()).toBe(600);
  });

  it('moves inherited small-model output budgets to the current defaults and keeps chosen ones', () => {
    // The pre-bundled fixture carries the old seeded 500/300/300 introspection
    // budgets and the 400-token blind-review budget.
    const { dataDir, filePath } = prepareOwner();
    const first = migrateLegacySchedulerOwner({ dataDir, apply: true });
    expect(first.upgradedPaths).toEqual(expect.arrayContaining([
      'introspectionAudit.estimatorMaxTokens',
      'introspectionAudit.comparisonMaxTokens',
      'introspectionAudit.reflectionMaxTokens',
      'blindReviewer.cost.maxOutputTokens',
    ]));
    const loaded = loadSchedulerConfig(dataDir);
    expect(loaded.introspectionAudit).toMatchObject({
      estimatorMaxTokens: DEFAULT_INTROSPECTION_AUDIT_CONFIG.estimatorMaxTokens,
      comparisonMaxTokens: DEFAULT_INTROSPECTION_AUDIT_CONFIG.comparisonMaxTokens,
      reflectionMaxTokens: DEFAULT_INTROSPECTION_AUDIT_CONFIG.reflectionMaxTokens,
    });
    expect(loaded.blindReviewer?.cost.maxOutputTokens)
      .toBe(DEFAULT_BLIND_REVIEWER_CONFIG.cost.maxOutputTokens);
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({ status: 'not_needed' });

    const writeChooser = (
      chooserMaxOutputTokens: number,
      estimatorMaxTokens: number,
      chooserDeadlineMs = createDefaultFreeTimeChooserSettings().chooserDeadlineMs,
    ) => {
      const owner = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
      const socialAutonomy = (owner.socialAutonomy ?? {}) as Record<string, unknown>;
      owner.socialAutonomy = {
        ...socialAutonomy,
        freeTimeChooser: {
          ...createDefaultFreeTimeChooserSettings(),
          chooserDeadlineMs,
          chooserMaxOutputTokens,
        },
      };
      owner.introspectionAudit = {
        ...(owner.introspectionAudit as Record<string, unknown>),
        estimatorMaxTokens,
      };
      writeFileSync(filePath, `${JSON.stringify(owner, null, 2)}\n`, 'utf8');
    };
    writeChooser(1_024, 777);
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true }).upgradedPaths)
      .toEqual(['socialAutonomy.freeTimeChooser.chooserMaxOutputTokens']);
    const after = loadSchedulerConfig(dataDir);
    expect(after.socialAutonomy.freeTimeChooser.chooserMaxOutputTokens)
      .toBe(createDefaultFreeTimeChooserSettings().chooserMaxOutputTokens);
    // An operator-chosen value is never rewritten.
    expect(after.introspectionAudit?.estimatorMaxTokens).toBe(777);

    // The first shipped seed: 200 tokens within 8 seconds.
    writeChooser(200, 777, 8_000);
    expect(new Set(migrateLegacySchedulerOwner({ dataDir, apply: true }).upgradedPaths)).toEqual(new Set([
      'socialAutonomy.freeTimeChooser.chooserDeadlineMs',
      'socialAutonomy.freeTimeChooser.chooserMaxOutputTokens',
    ]));
    expect(loadSchedulerConfig(dataDir).socialAutonomy.freeTimeChooser)
      .toEqual(createDefaultFreeTimeChooserSettings());
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({ status: 'not_needed' });
    writeChooser(300, 777, 9_000);
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({ status: 'not_needed' });
  });

  it('plans then removes only the retired artifactLifecycle block, idempotently (cziwg)', () => {
    const { dataDir, filePath } = prepareOwner();
    migrateLegacySchedulerOwner({ dataDir, apply: true });
    const canonical = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    expect(canonical).not.toHaveProperty('artifactLifecycle');
    // A deployed owner that is otherwise current still carries the retired block.
    const stale = {
      ...canonical,
      artifactLifecycle: {
        scratchpadRetentionDays: 14,
        generatedMediaRetentionDays: 30,
        workspaceTempRetentionDays: 14,
        cleanupBatchSize: 128,
      },
    };
    writeFileSync(filePath, `${JSON.stringify(stale, null, 2)}\n`, 'utf8');
    expect(() => loadSchedulerConfig(dataDir)).toThrow(/artifactLifecycle was retired/u);
    const before = readFileSync(filePath, 'utf8');

    expect(migrateLegacySchedulerOwner({ dataDir })).toEqual({
      mode: 'dry-run',
      status: 'planned',
      filePath,
      removedPaths: ['artifactLifecycle'],
    });
    expect(readFileSync(filePath, 'utf8')).toBe(before);

    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      status: 'applied',
      removedPaths: ['artifactLifecycle'],
    });
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual(canonical);
    expect(() => loadSchedulerConfig(dataDir)).not.toThrow();
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({ status: 'not_needed' });
  });

  it('backfills the doing-mirror Letter quarantine threshold on an existing drain block', () => {
    const { dataDir, filePath } = prepareOwner((owner) => {
      delete owner.salienceDecayIntervalMs;
      if (typeof owner.socialGraphBuilder === 'object' && owner.socialGraphBuilder !== null) {
        delete (owner.socialGraphBuilder as Record<string, unknown>).intervalMs;
      }
      owner.backgroundMaintenance = structuredClone(DEFAULT_BACKGROUND_MAINTENANCE_CONFIG);
      const maintenance = owner.backgroundMaintenance as Record<string, unknown>;
      maintenance.doingMirrorLetters = { batchSize: 11 };
    });

    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      mode: 'apply',
      status: 'applied',
      addedPaths: [
        'backgroundMaintenance.doingMirrorLetters.maxDeliveryFailures',
        'backgroundWork.postTurn.maxAttempts',
        'icpAutonomy.policyHolds',
        'intentionFollowUp',
        'healthDetectors',
        'humanEscalation',
        'fleetStagger',
      ],
    });
    // The operator's own batch size survives; only the unknown key is seeded.
    expect(loadSchedulerConfig(dataDir).backgroundMaintenance.doingMirrorLetters)
      .toEqual({ batchSize: 11, maxDeliveryFailures: 5 });
    const migratedRaw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    expect((migratedRaw.backgroundMaintenance as Record<string, unknown>).doingMirrorLetters)
      .toEqual({ batchSize: 11, maxDeliveryFailures: 5 });
  });

  it('explicitly plans and applies the doing-mirror Letter drain schema addition', () => {
    const { dataDir, filePath } = prepareOwner((owner) => {
      delete owner.salienceDecayIntervalMs;
      if (typeof owner.socialGraphBuilder === 'object' && owner.socialGraphBuilder !== null) {
        delete (owner.socialGraphBuilder as Record<string, unknown>).intervalMs;
      }
      owner.backgroundMaintenance = structuredClone(DEFAULT_BACKGROUND_MAINTENANCE_CONFIG);
      delete (owner.backgroundMaintenance as Record<string, unknown>).doingMirrorLetters;
    });

    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      mode: 'apply',
      status: 'applied',
      addedPaths: [
        'backgroundMaintenance.doingMirrorLetters',
        'backgroundWork.postTurn.maxAttempts',
        'icpAutonomy.policyHolds',
        'intentionFollowUp',
        'healthDetectors',
        'humanEscalation',
        'fleetStagger',
      ],
    });
    expect(loadSchedulerConfig(dataDir).backgroundMaintenance.doingMirrorLetters)
      .toEqual({ batchSize: 25, maxDeliveryFailures: 5 });
    const migratedRaw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    expect((migratedRaw.backgroundMaintenance as Record<string, unknown>).sharedWorldWikiCaretaker)
      .toEqual({ batchSize: 25 });
  });

  it('explicitly plans and applies the shared-world caretaker schema addition', () => {
    const { dataDir, filePath } = prepareOwner((owner) => {
      makePreCaretakerCanonical(owner);
      owner.operatorExtension = { note: 'preserve me', enabled: true };
    });
    const before = readFileSync(filePath, 'utf8');

    expect(migrateLegacySchedulerOwner({ dataDir })).toMatchObject({
      mode: 'dry-run',
      status: 'planned',
      addedPaths: [
        'backgroundMaintenance.sharedWorldWikiCaretaker',
        'backgroundWork.postTurn.maxAttempts',
        'icpAutonomy.policyHolds',
        'intentionFollowUp',
        'healthDetectors',
        'humanEscalation',
        'fleetStagger',
      ],
    });
    expect(readFileSync(filePath, 'utf8')).toBe(before);

    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      mode: 'apply',
      status: 'applied',
      addedPaths: [
        'backgroundMaintenance.sharedWorldWikiCaretaker',
        'backgroundWork.postTurn.maxAttempts',
        'icpAutonomy.policyHolds',
        'intentionFollowUp',
        'healthDetectors',
        'humanEscalation',
        'fleetStagger',
      ],
    });
    const migratedRaw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    expect(migratedRaw.operatorExtension).toEqual({ note: 'preserve me', enabled: true });
    expect(loadSchedulerConfig(dataDir).backgroundMaintenance.sharedWorldWikiCaretaker)
      .toEqual({ batchSize: 25 });
    expect(loadSchedulerConfig(dataDir).backgroundWork.postTurn.maxAttempts)
      .toBe(DEFAULT_BACKGROUND_WORK_TUNING.postTurn.maxAttempts);

    const inodeAfterApply = statSync(filePath).ino;
    const bytesAfterApply = readFileSync(filePath, 'utf8');
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      mode: 'apply',
      status: 'not_needed',
    });
    expect(readFileSync(filePath, 'utf8')).toBe(bytesAfterApply);
    expect(statSync(filePath).ino).toBe(inodeAfterApply);
  });

  it('seeds only the health-detector sub-blocks an owner file is missing', () => {
    const { dataDir, filePath } = prepareOwner((owner) => {
      delete owner.salienceDecayIntervalMs;
      if (typeof owner.socialGraphBuilder === 'object' && owner.socialGraphBuilder !== null) {
        delete (owner.socialGraphBuilder as Record<string, unknown>).intervalMs;
      }
      owner.backgroundMaintenance = structuredClone(DEFAULT_BACKGROUND_MAINTENANCE_CONFIG);
      owner.backgroundWork = structuredClone(DEFAULT_BACKGROUND_WORK_TUNING);
      (owner.icpAutonomy as Record<string, unknown>).policyHolds = structuredClone(
        DEFAULT_ICP_AUTONOMY_SCHEDULER_CONFIG.policyHolds,
      );
      owner.intentionFollowUp = structuredClone(DEFAULT_INTENTION_FOLLOW_UP_SCHEDULER_CONFIG);
      // An owner file written between two detector children: the block exists
      // and carries an operator's own cadence, but not the newer sub-block.
      owner.healthDetectors = {
        intervalMs: 120_000,
        incidentWindowMs: DEFAULT_HEALTH_DETECTORS_CONFIG.incidentWindowMs,
        cooldownMs: DEFAULT_HEALTH_DETECTORS_CONFIG.cooldownMs,
      };
    });

    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      mode: 'apply',
      status: 'applied',
      addedPaths: [
        'healthDetectors.incidentScanLimit',
        'healthDetectors.postgresPressure',
        'healthDetectors.backgroundFailures',
        'healthDetectors.stuckJobs',
        'healthDetectors.incidentAlerts',
        'humanEscalation',
        'fleetStagger',
      ],
    });
    const migrated = loadSchedulerConfig(dataDir).healthDetectors;
    // The operator's cadence survives; only the absent keys are seeded.
    expect(migrated.intervalMs).toBe(120_000);
    expect(migrated.postgresPressure).toEqual(DEFAULT_HEALTH_DETECTORS_CONFIG.postgresPressure);
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toMatchObject({
      healthDetectors: { intervalMs: 120_000 },
    });
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      status: 'not_needed',
    });
  });

  it('seeds only the human-escalation sub-blocks an owner file is missing', () => {
    // psfn-framework-yu03d added `retention` to a block operators already had,
    // so the sub-key branch of the human-escalation seeding is the one an
    // upgrading fleet actually takes. Its sibling (block entirely absent) is
    // covered by the neighbouring cases; this pins the partial one.
    const { dataDir, filePath } = prepareOwner((owner) => {
      makePreCaretakerCanonical(owner);
      (owner.backgroundMaintenance as Record<string, unknown>).sharedWorldWikiCaretaker =
        structuredClone(DEFAULT_BACKGROUND_MAINTENANCE_CONFIG.sharedWorldWikiCaretaker);
      owner.backgroundWork = structuredClone(DEFAULT_BACKGROUND_WORK_TUNING);
      (owner.icpAutonomy as Record<string, unknown>).policyHolds = structuredClone(
        DEFAULT_ICP_AUTONOMY_SCHEDULER_CONFIG.policyHolds,
      );
      owner.intentionFollowUp = structuredClone(DEFAULT_INTENTION_FOLLOW_UP_SCHEDULER_CONFIG);
      owner.healthDetectors = structuredClone(DEFAULT_HEALTH_DETECTORS_CONFIG);
      // The pre-retention shape: routes an operator tuned, and a list limit,
      // but no retention block because it did not exist when this was written.
      owner.humanEscalation = {
        routes: structuredClone(DEFAULT_HUMAN_ESCALATION_CONFIG.routes),
        listLimit: 25,
      };
      owner.fleetStagger = structuredClone(DEFAULT_FLEET_STAGGER_CONFIG);
    });

    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      mode: 'apply',
      status: 'applied',
      addedPaths: ['humanEscalation.retention'],
    });
    const migrated = loadSchedulerConfig(dataDir).humanEscalation;
    // The operator's own list limit survives; only the absent key is seeded.
    expect(migrated.listLimit).toBe(25);
    expect(migrated.retention).toEqual(DEFAULT_HUMAN_ESCALATION_CONFIG.retention);
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toMatchObject({
      humanEscalation: { listLimit: 25 },
    });
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      status: 'not_needed',
    });
  });

  it('seeds only the settlement lease into a retention block written before it existed', () => {
    const { dataDir, filePath } = prepareOwner((owner) => {
      makePreCaretakerCanonical(owner);
      (owner.backgroundMaintenance as Record<string, unknown>).sharedWorldWikiCaretaker =
        structuredClone(DEFAULT_BACKGROUND_MAINTENANCE_CONFIG.sharedWorldWikiCaretaker);
      owner.backgroundWork = structuredClone(DEFAULT_BACKGROUND_WORK_TUNING);
      (owner.icpAutonomy as Record<string, unknown>).policyHolds = structuredClone(
        DEFAULT_ICP_AUTONOMY_SCHEDULER_CONFIG.policyHolds,
      );
      owner.intentionFollowUp = structuredClone(DEFAULT_INTENTION_FOLLOW_UP_SCHEDULER_CONFIG);
      owner.healthDetectors = structuredClone(DEFAULT_HEALTH_DETECTORS_CONFIG);
      const { settlementLeaseMs: _absent, ...preLeaseRetention } = structuredClone(
        DEFAULT_HUMAN_ESCALATION_CONFIG.retention,
      );
      owner.humanEscalation = {
        ...structuredClone(DEFAULT_HUMAN_ESCALATION_CONFIG),
        retention: { ...preLeaseRetention, maxAttemptsPerEscalation: 16 },
      };
      owner.fleetStagger = structuredClone(DEFAULT_FLEET_STAGGER_CONFIG);
    });

    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      mode: 'apply',
      status: 'applied',
      addedPaths: ['humanEscalation.retention.settlementLeaseMs'],
    });
    const migrated = loadSchedulerConfig(dataDir).humanEscalation.retention;
    expect(migrated.maxAttemptsPerEscalation).toBe(16);
    expect(migrated.settlementLeaseMs)
      .toBe(DEFAULT_HUMAN_ESCALATION_CONFIG.retention.settlementLeaseMs);
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toMatchObject({
      humanEscalation: { retention: { maxAttemptsPerEscalation: 16 } },
    });
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      status: 'not_needed',
    });
  });

  it('explicitly adds background-work tuning to owners written before it existed', () => {
    const { dataDir, filePath } = prepareOwner((owner) => {
      delete owner.salienceDecayIntervalMs;
      if (typeof owner.socialGraphBuilder === 'object' && owner.socialGraphBuilder !== null) {
        delete (owner.socialGraphBuilder as Record<string, unknown>).intervalMs;
      }
      owner.backgroundMaintenance = structuredClone(DEFAULT_BACKGROUND_MAINTENANCE_CONFIG);
      delete owner.backgroundWork;
      owner.operatorExtension = { note: 'preserve me' };
    });

    expect(migrateLegacySchedulerOwner({ dataDir })).toMatchObject({
      mode: 'dry-run',
      status: 'planned',
      addedPaths: [
        'backgroundWork',
        'icpAutonomy.policyHolds',
        'intentionFollowUp',
        'healthDetectors',
        'humanEscalation',
        'fleetStagger',
      ],
    });
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      mode: 'apply',
      status: 'applied',
      addedPaths: [
        'backgroundWork',
        'icpAutonomy.policyHolds',
        'intentionFollowUp',
        'healthDetectors',
        'humanEscalation',
        'fleetStagger',
      ],
    });
    const migratedRaw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    expect(migratedRaw.backgroundWork).toEqual(DEFAULT_BACKGROUND_WORK_TUNING);
    expect(migratedRaw.operatorExtension).toEqual({ note: 'preserve me' });
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      status: 'not_needed',
    });
  });

  it('adds the scheduler-owned post-turn retry limit to existing background-work owners', () => {
    const { dataDir, filePath } = prepareOwner((owner) => {
      delete owner.salienceDecayIntervalMs;
      if (typeof owner.socialGraphBuilder === 'object' && owner.socialGraphBuilder !== null) {
        delete (owner.socialGraphBuilder as Record<string, unknown>).intervalMs;
      }
      owner.backgroundMaintenance = structuredClone(DEFAULT_BACKGROUND_MAINTENANCE_CONFIG);
      const backgroundWork = owner.backgroundWork as Record<string, unknown>;
      const postTurn = backgroundWork.postTurn as Record<string, unknown>;
      delete postTurn.maxAttempts;
    });

    expect(migrateLegacySchedulerOwner({ dataDir })).toMatchObject({
      mode: 'dry-run',
      status: 'planned',
      addedPaths: [
        'backgroundWork.postTurn.maxAttempts',
        'icpAutonomy.policyHolds',
        'intentionFollowUp',
        'healthDetectors',
        'humanEscalation',
        'fleetStagger',
      ],
    });
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      mode: 'apply',
      status: 'applied',
      addedPaths: [
        'backgroundWork.postTurn.maxAttempts',
        'icpAutonomy.policyHolds',
        'intentionFollowUp',
        'healthDetectors',
        'humanEscalation',
        'fleetStagger',
      ],
    });
    expect(loadSchedulerConfig(dataDir).backgroundWork.postTurn.maxAttempts).toBe(5);
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toMatchObject({
      backgroundWork: { postTurn: { maxAttempts: 5 } },
    });
  });

  it('refuses a malformed shared-world caretaker instead of replacing it', () => {
    const { dataDir, filePath } = prepareOwner((owner) => {
      makePreCaretakerCanonical(owner);
      (owner.backgroundMaintenance as Record<string, unknown>).sharedWorldWikiCaretaker = null;
    });
    const before = readFileSync(filePath, 'utf8');

    expect(() => migrateLegacySchedulerOwner({ dataDir, apply: true })).toThrow(
      'backgroundMaintenance.sharedWorldWikiCaretaker must be an object',
    );
    expect(readFileSync(filePath, 'utf8')).toBe(before);
  });

  it('refuses a present malformed ICP hold policy instead of replacing it', () => {
    const { dataDir, filePath } = prepareOwner((owner) => {
      delete owner.salienceDecayIntervalMs;
      if (typeof owner.socialGraphBuilder === 'object' && owner.socialGraphBuilder !== null) {
        delete (owner.socialGraphBuilder as Record<string, unknown>).intervalMs;
      }
      owner.backgroundMaintenance = structuredClone(DEFAULT_BACKGROUND_MAINTENANCE_CONFIG);
      (owner.icpAutonomy as Record<string, unknown>).policyHolds = null;
    });
    const before = readFileSync(filePath, 'utf8');

    expect(() => migrateLegacySchedulerOwner({ dataDir, apply: true })).toThrow(
      'icpAutonomy.policyHolds must be an object',
    );
    expect(readFileSync(filePath, 'utf8')).toBe(before);
  });

  it.each([
    ['after_file_sync', 'legacy'],
    ['after_publish', 'canonical'],
    ['after_directory_sync', 'canonical'],
  ] as const)('publishes through the durable atomic %s boundary', (stage, expectedState) => {
    const { dataDir, filePath } = prepareOwner();
    const before = readFileSync(filePath, 'utf8');

    expect(() => migrateLegacySchedulerOwner({
      dataDir,
      apply: true,
      faultInjection: (currentStage) => {
        if (currentStage === stage) throw new Error(`crash:${stage}`);
      },
    })).toThrow(`crash:${stage}`);

    if (expectedState === 'legacy') {
      expect(readFileSync(filePath, 'utf8')).toBe(before);
      expect(migrateLegacySchedulerOwner({ dataDir })).toMatchObject({ status: 'planned' });
    } else {
      expect(loadSchedulerConfig(dataDir).backgroundMaintenance.intervalMs).toBe(3_600_000);
      expect(migrateLegacySchedulerOwner({ dataDir })).toMatchObject({ status: 'not_needed' });
    }
  });

  it('refuses a mixed legacy/canonical owner without changing its bytes', () => {
    const { dataDir, filePath } = prepareOwner((owner) => {
      owner.backgroundMaintenance = structuredClone(DEFAULT_BACKGROUND_MAINTENANCE_CONFIG);
    });
    const before = readFileSync(filePath, 'utf8');

    expect(() => migrateLegacySchedulerOwner({ dataDir, apply: true })).toThrow(
      /refuses a mixed shape/,
    );
    expect(readFileSync(filePath, 'utf8')).toBe(before);
  });

  it('falls back to the legacy social-graph cadence when no salience cadence exists', () => {
    const { dataDir } = prepareOwner((owner) => {
      delete owner.salienceDecayIntervalMs;
    });

    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      status: 'applied',
      selectedIntervalMs: 1_800_000,
      selectedFrom: 'socialGraphBuilder.intervalMs',
    });
    expect(loadSchedulerConfig(dataDir).backgroundMaintenance.intervalMs).toBe(1_800_000);
  });

  it('adds the daytime episode-synthesis cadence required by legacy owner files', () => {
    const { dataDir, filePath } = prepareOwner((owner) => {
      const episodeSynthesis = owner.episodeSynthesis as Record<string, unknown>;
      delete episodeSynthesis.daytimeSlots;
      delete episodeSynthesis.timezone;
    });

    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      status: 'applied',
      addedPaths: expect.arrayContaining([
        'episodeSynthesis.daytimeSlots',
        'episodeSynthesis.timezone',
      ]),
    });
    const migrated = JSON.parse(readFileSync(filePath, 'utf8')) as {
      episodeSynthesis: Record<string, unknown>;
    };
    expect(migrated.episodeSynthesis).toMatchObject({
      daytimeSlots: ['09:00', '12:00', '15:00', '18:00'],
      timezone: 'local',
    });
    expect(loadSchedulerConfig(dataDir).episodeSynthesis).toMatchObject({
      daytimeSlots: ['09:00', '12:00', '15:00', '18:00'],
      timezone: 'local',
    });
    expect(migrateLegacySchedulerOwner({ dataDir, apply: true })).toMatchObject({
      status: 'not_needed',
    });
  });

  it('refuses an invalid candidate before replacing the legacy owner file', () => {
    const { dataDir, filePath } = prepareOwner((owner) => {
      owner.salienceDecayIntervalMs = 999;
    });
    const before = readFileSync(filePath, 'utf8');

    expect(() => migrateLegacySchedulerOwner({ dataDir, apply: true })).toThrow(
      'backgroundMaintenance.intervalMs must be an integer >= 1000',
    );
    expect(readFileSync(filePath, 'utf8')).toBe(before);
  });
});
