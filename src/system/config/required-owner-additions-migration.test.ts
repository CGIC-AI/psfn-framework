import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseAutomataOwnerPolicy } from '../../faculties/automata/registry-contract.js';
import { validateIntakePolicy } from './intake-policy-config.js';
import { validatePartnerAffectShadowConfig } from './partner-affect-shadow-config.js';
import { migrateRequiredOwnerAdditions } from './required-owner-additions-migration.js';

let root: string | null = null;

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function prepareLegacyOwners(): {
  dataDir: string;
  companionDataDir: string;
  settingsPath: string;
  intakePath: string;
  automataPath: string;
  partnerAffectPath: string;
  modelsPath: string;
} {
  root = mkdtempSync(join(tmpdir(), 'required-owner-additions-'));
  const dataDir = join(root, 'system');
  const companionDataDir = join(root, 'companion');
  mkdirSync(dataDir);
  mkdirSync(companionDataDir);

  const settingsPath = join(dataDir, 'settings.json');
  const intakePath = join(dataDir, 'intake-policy.json');
  const automataPath = join(dataDir, 'automata-policy.json');
  const partnerAffectPath = join(companionDataDir, 'partner-affect-shadow.json');
  const modelsPath = join(dataDir, 'models.json');
  const intake = readJson('config/intake-policy.seed.json');
  const automata = readJson('config/automata-policy.seed.json');
  delete intake.surfacePostures;
  const bus = automata.bus as Record<string, unknown>;
  delete bus.reindex;
  delete bus.lagDrain;

  writeJson(settingsPath, { sessionHistoryBudgetPct: 9 });
  writeJson(intakePath, intake);
  writeJson(automataPath, automata);
  writeJson(modelsPath, { schemaVersion: 1, models: [] });
  chmodSync(settingsPath, 0o644);
  chmodSync(intakePath, 0o644);
  chmodSync(automataPath, 0o644);
  chmodSync(modelsPath, 0o600);
  return {
    dataDir,
    companionDataDir,
    settingsPath,
    intakePath,
    automataPath,
    partnerAffectPath,
    modelsPath,
  };
}

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = null;
});

describe('migrateRequiredOwnerAdditions', () => {
  it('preflights, applies, and idempotently validates every owner addition required by startup', () => {
    const fixture = prepareLegacyOwners();
    const channelsPath = join(fixture.dataDir, 'channels.json');
    writeJson(channelsPath, {
      api: {},
      multica: { enabled: true },
      buzz: { enabled: true },
    });
    chmodSync(channelsPath, 0o644);
    const options = {
      dataDir: fixture.dataDir,
      companionDataDir: fixture.companionDataDir,
      seedDir: resolve('config'),
    };
    const before = {
      settings: readFileSync(fixture.settingsPath, 'utf8'),
      intake: readFileSync(fixture.intakePath, 'utf8'),
      automata: readFileSync(fixture.automataPath, 'utf8'),
      channels: readFileSync(channelsPath, 'utf8'),
    };

    expect(migrateRequiredOwnerAdditions(options)).toMatchObject({
      mode: 'dry-run',
      channels: { status: 'planned', removedPaths: ['buzz', 'multica'] },
      settings: { status: 'planned' },
      intakePolicy: { status: 'planned', addedPaths: ['surfacePostures'] },
      automataPolicy: { status: 'planned', addedPaths: ['bus.reindex', 'bus.lagDrain'] },
      companionOwnerAdditions: {
        status: 'planned',
        addedPaths: ['partner-affect-shadow.json'],
      },
      ownerModes: { status: 'planned' },
    });
    expect(readFileSync(fixture.settingsPath, 'utf8')).toBe(before.settings);
    expect(readFileSync(fixture.intakePath, 'utf8')).toBe(before.intake);
    expect(readFileSync(fixture.automataPath, 'utf8')).toBe(before.automata);
    expect(readFileSync(channelsPath, 'utf8')).toBe(before.channels);
    expect(() => statSync(fixture.partnerAffectPath)).toThrow();

    expect(migrateRequiredOwnerAdditions({ ...options, apply: true })).toMatchObject({
      mode: 'apply',
      channels: { status: 'applied', removedPaths: ['buzz', 'multica'] },
      settings: { status: 'applied' },
      intakePolicy: { status: 'applied' },
      automataPolicy: { status: 'applied' },
      companionOwnerAdditions: { status: 'applied' },
      ownerModes: { status: 'applied' },
    });
    expect(readJson(channelsPath)).toEqual({ api: {} });
    const settings = readJson(fixture.settingsPath);
    expect(settings.sessionHistoryBudgetPct).toBe(9);
    expect(settings.lifecycleKubernetes).toBeDefined();
    validateIntakePolicy(readJson(fixture.intakePath), fixture.intakePath);
    parseAutomataOwnerPolicy(readJson(fixture.automataPath), fixture.automataPath);
    validatePartnerAffectShadowConfig(readJson(fixture.partnerAffectPath), fixture.partnerAffectPath);
    expect(statSync(fixture.settingsPath).mode & 0o777).toBe(0o644);
    expect(statSync(fixture.intakePath).mode & 0o777).toBe(0o644);
    expect(statSync(fixture.automataPath).mode & 0o777).toBe(0o644);
    expect(statSync(fixture.partnerAffectPath).mode & 0o777).toBe(0o640);
    expect(statSync(fixture.modelsPath).mode & 0o777).toBe(0o644);

    const settledBytes = {
      settings: readFileSync(fixture.settingsPath, 'utf8'),
      intake: readFileSync(fixture.intakePath, 'utf8'),
      automata: readFileSync(fixture.automataPath, 'utf8'),
      partnerAffect: readFileSync(fixture.partnerAffectPath, 'utf8'),
      models: readFileSync(fixture.modelsPath, 'utf8'),
      channels: readFileSync(channelsPath, 'utf8'),
    };
    expect(migrateRequiredOwnerAdditions({ ...options, apply: true })).toMatchObject({
      mode: 'apply',
      channels: { status: 'not_needed' },
      settings: { status: 'not_needed' },
      intakePolicy: { status: 'not_needed' },
      automataPolicy: { status: 'not_needed' },
      companionOwnerAdditions: { status: 'not_needed' },
      ownerModes: { status: 'not_needed' },
    });
    expect(readFileSync(fixture.settingsPath, 'utf8')).toBe(settledBytes.settings);
    expect(readFileSync(fixture.intakePath, 'utf8')).toBe(settledBytes.intake);
    expect(readFileSync(fixture.automataPath, 'utf8')).toBe(settledBytes.automata);
    expect(readFileSync(fixture.partnerAffectPath, 'utf8')).toBe(settledBytes.partnerAffect);
    expect(readFileSync(fixture.modelsPath, 'utf8')).toBe(settledBytes.models);
    expect(readFileSync(channelsPath, 'utf8')).toBe(settledBytes.channels);
  });

  it('repairs mode-only drift on already current owners', () => {
    const fixture = prepareLegacyOwners();
    const options = {
      dataDir: fixture.dataDir,
      companionDataDir: fixture.companionDataDir,
      seedDir: resolve('config'),
      apply: true,
    };
    migrateRequiredOwnerAdditions(options);
    for (const path of [
      fixture.settingsPath,
      fixture.intakePath,
      fixture.automataPath,
      fixture.partnerAffectPath,
      fixture.modelsPath,
    ]) chmodSync(path, 0o600);

    expect(migrateRequiredOwnerAdditions({ ...options, apply: false })).toMatchObject({
      settings: { status: 'planned', updatedPaths: ['mode'] },
      intakePolicy: { status: 'planned', updatedPaths: ['mode'] },
      automataPolicy: { status: 'planned', updatedPaths: ['mode'] },
      companionOwnerAdditions: { status: 'planned' },
      ownerModes: { status: 'planned' },
    });
    expect(migrateRequiredOwnerAdditions(options)).toMatchObject({
      settings: { status: 'applied', updatedPaths: ['mode'] },
      intakePolicy: { status: 'applied', updatedPaths: ['mode'] },
      automataPolicy: { status: 'applied', updatedPaths: ['mode'] },
      companionOwnerAdditions: { status: 'applied' },
      ownerModes: { status: 'applied' },
    });
    expect(statSync(fixture.settingsPath).mode & 0o777).toBe(0o644);
    expect(statSync(fixture.intakePath).mode & 0o777).toBe(0o644);
    expect(statSync(fixture.automataPath).mode & 0o777).toBe(0o644);
    expect(statSync(fixture.partnerAffectPath).mode & 0o777).toBe(0o640);
    expect(statSync(fixture.modelsPath).mode & 0o777).toBe(0o644);
  });

  it('fails preflight without mutating any owner when a present addition is malformed', () => {
    const fixture = prepareLegacyOwners();
    const malformed = readJson(fixture.automataPath);
    (malformed.bus as Record<string, unknown>).reindex = null;
    writeJson(fixture.automataPath, malformed);
    const before = readFileSync(fixture.settingsPath, 'utf8');

    expect(() => migrateRequiredOwnerAdditions({
      dataDir: fixture.dataDir,
      companionDataDir: fixture.companionDataDir,
      seedDir: resolve('config'),
      apply: true,
    })).toThrow(/bus\.reindex/);
    expect(readFileSync(fixture.settingsPath, 'utf8')).toBe(before);
    expect(() => statSync(fixture.partnerAffectPath)).toThrow();
  });

  it('backfills bus policy for automata classes registered after the owner was written', () => {
    const fixture = prepareLegacyOwners();
    // The exact owner file an existing deployment carries: written from the
    // seed as it stood before o61vb.16 registered the two biography classes,
    // which the seed init container then failed the registry contract on.
    copyFileSync(
      resolve('src/system/config/fixtures/automata-policy.pre-biography-owner.json'),
      fixture.automataPath,
    );
    chmodSync(fixture.automataPath, 0o644);
    const options = {
      dataDir: fixture.dataDir,
      companionDataDir: fixture.companionDataDir,
      seedDir: resolve('config'),
    };
    const before = readFileSync(fixture.automataPath, 'utf8');
    expect(() => parseAutomataOwnerPolicy(readJson(fixture.automataPath), fixture.automataPath))
      .toThrow(/does not assign bus policy for/);

    expect(migrateRequiredOwnerAdditions(options)).toMatchObject({
      automataPolicy: {
        status: 'planned',
        addedPaths: [
          'bus.lagDrain',
          'bus.health',
          'bus.eligibleClasses[memory.biography_synthesis]',
          'bus.eligibleClasses[memory.biography_review]',
        ],
      },
    });
    expect(readFileSync(fixture.automataPath, 'utf8')).toBe(before);

    expect(migrateRequiredOwnerAdditions({ ...options, apply: true })).toMatchObject({
      automataPolicy: { status: 'applied' },
    });
    parseAutomataOwnerPolicy(readJson(fixture.automataPath), fixture.automataPath);

    const settled = readFileSync(fixture.automataPath, 'utf8');
    expect(migrateRequiredOwnerAdditions({ ...options, apply: true })).toMatchObject({
      automataPolicy: { status: 'not_needed' },
    });
    expect(readFileSync(fixture.automataPath, 'utf8')).toBe(settled);
  });

  it('seeds newly required system owners only when they are absent', () => {
    const fixture = prepareLegacyOwners();
    rmSync(fixture.intakePath);
    rmSync(fixture.automataPath);
    const options = {
      dataDir: fixture.dataDir,
      companionDataDir: fixture.companionDataDir,
      seedDir: resolve('config'),
    };

    expect(migrateRequiredOwnerAdditions(options)).toMatchObject({
      intakePolicy: { status: 'planned', addedPaths: ['intake-policy.json'] },
      automataPolicy: { status: 'planned', addedPaths: ['automata-policy.json'] },
    });
    expect(() => statSync(fixture.intakePath)).toThrow();
    expect(() => statSync(fixture.automataPath)).toThrow();

    expect(migrateRequiredOwnerAdditions({ ...options, apply: true })).toMatchObject({
      intakePolicy: { status: 'applied', addedPaths: ['intake-policy.json'] },
      automataPolicy: { status: 'applied', addedPaths: ['automata-policy.json'] },
    });
    validateIntakePolicy(readJson(fixture.intakePath), fixture.intakePath);
    parseAutomataOwnerPolicy(readJson(fixture.automataPath), fixture.automataPath);
  });

  it('adds the r5 charge-policy keys for each fleet companion its workload migrates (2 companions)', () => {
    const fixture = prepareLegacyOwners();
    const second = join(root!, 'companion-two');
    mkdirSync(second);
    const seedCharge = readJson('config/charge-policy.seed.json');
    const legacyCharge = structuredClone(seedCharge) as {
      fatigue: { socialRegulation: Record<string, unknown> };
      runChargeQuotaByLane: Record<string, number>;
    };
    delete legacyCharge.fatigue.socialRegulation.mutualReplyAllowancePerSide;
    delete legacyCharge.fatigue.socialRegulation.mutualReplyPressureUnits;
    legacyCharge.runChargeQuotaByLane.companion_social = 12;
    for (const companionDataDir of [fixture.companionDataDir, second]) {
      writeJson(join(companionDataDir, 'charge-policy.json'), legacyCharge);
      chmodSync(join(companionDataDir, 'charge-policy.json'), 0o600);
    }

    // The chart runs the migration once per workload with that workload's
    // own companion root (the only one mounted there).
    for (const companionDataDir of [fixture.companionDataDir, second]) {
      expect(migrateRequiredOwnerAdditions({
        dataDir: fixture.dataDir,
        companionDataDir,
        seedDir: resolve('config'),
        apply: true,
      }).chargePolicy).toMatchObject({
        status: 'applied',
        addedPaths: [
          'fatigue.socialRegulation.mutualReplyAllowancePerSide',
          'fatigue.socialRegulation.mutualReplyPressureUnits',
        ],
      });
    }
    for (const companionDataDir of [fixture.companionDataDir, second]) {
      const migrated = readJson(join(companionDataDir, 'charge-policy.json')) as typeof legacyCharge;
      expect(migrated.fatigue.socialRegulation).toMatchObject({
        mutualReplyAllowancePerSide: 8,
        mutualReplyPressureUnits: 0.2,
      });
      expect(migrated.runChargeQuotaByLane.companion_social).toBe(12);
      expect(migrateRequiredOwnerAdditions({
        dataDir: fixture.dataDir,
        companionDataDir,
        seedDir: resolve('config'),
        apply: true,
      }).chargePolicy).toMatchObject({ status: 'not_needed' });
    }
  });

  it('fails closed when the named companion root does not exist', () => {
    const fixture = prepareLegacyOwners();
    expect(() => migrateRequiredOwnerAdditions({
      dataDir: fixture.dataDir,
      companionDataDir: join(root!, 'missing-companion'),
      seedDir: resolve('config'),
      apply: true,
    })).toThrow();
  });
});
