#!/usr/bin/env node
// A failing case stays local: the sweep still runs all four phases, keeps the
// named status in each run JSON, and leaves the operator's whole owner object as
// it found it. The custom phase replaces that object, so the restore must bring
// back customTokens and disabledTools too, not just the tier name.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CAPABILITY_MATRIX_CUSTOM_OWNER } from '../lib/capability-matrix.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const matrix = join(here, '..', 'run-live-shakedown-matrix.sh');
const stubTarget = join(here, 'support', 'stub-target-lib.mjs');
const stubHarness = join(here, 'support', 'stub-harness.mjs');

const original = { tier: 'apprentice', customTokens: ['git.read'], disabledTools: ['web'] };
const originalFile = `${JSON.stringify(original, null, 2)}\n`;

for (const scenario of [
  { status: 'coverage_hole', reason: 'missing_env:PSFN_SHAKEDOWN_PHYSICAL_SATELLITE_API_KEY' },
  { status: 'agent_busy', reason: 'agent_busy:busy_retry_window_exhausted' },
  { status: 'runtime_stale', reason: 'runtime_stale:turn_record_mismatch' },
  { status: 'harness_error', reason: 'harness_error:CaseFixtureError' },
  { status: 'ok', target: 'local' },
]) {
  const root = mkdtempSync(join(tmpdir(), `${scenario.status}-continuation-`));
  const matrixDir = join(root, 'matrix');
  const stateFile = join(root, 'capability-tier.json');
  const setTierLog = join(root, 'set-tier.log');
  const ranLog = join(root, 'ran.log');
  try {
    writeFileSync(stateFile, originalFile);
    writeFileSync(setTierLog, '');
    writeFileSync(ranLog, '');

    const result = spawnSync('bash', [matrix], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PSFN_TARGET: scenario.target ?? 'kube',
        PSFN_API_BASE: 'http://127.0.0.1:1',
        PSFN_ADMIN_BASE: 'http://127.0.0.1:1',
        COMPANION_ID: '11111111-1111-4111-8111-111111111111',
        API_KEY: 'stub-key',
        TESTING_HARNESS_API_KEY: 'stub-testing-harness-key',
        POSTGRES_DATABASE_URL: 'postgres://stub',
        PSFN_MATRIX_DIR: matrixDir,
        PSFN_TARGET_LIB: stubTarget,
        PSFN_HARNESS_PATH: stubHarness,
        PSFN_RESTART_SCRIPT: '/bin/true',
        PSFN_TIER_FILE: stateFile,
        STUB_STATE_FILE: stateFile,
        STUB_SETTIER_LOG: setTierLog,
        STUB_HARNESS_RANLOG: ranLog,
        STUB_HARNESS_CASE_STATUS: scenario.status,
        STUB_HARNESS_FAILURE_REASON: scenario.reason ?? '',
      },
    });

    assert.equal(result.status, 0, `matrix exited ${String(result.status)}: ${result.stderr}`);
    const ran = readFileSync(ranLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(
      ran.map(({ owner }) => owner),
      [
        { ...original, tier: 'nursery' },
        { ...original, tier: 'apprentice' },
        { ...original, tier: 'autonomous' },
        CAPABILITY_MATRIX_CUSTOM_OWNER,
      ],
      'named tiers keep the rest of the owner object; custom runs with the fixed narrow owner',
    );
    assert.ok(ran.every(({ caseIds }) => caseIds.split(',').includes('capability_refusal_matrix')));
    assert.equal(ran[3].caseIds, 'capability_refusal_matrix', 'the custom phase runs only the matrix');

    for (const tier of ['nursery', 'apprentice', 'autonomous', 'custom']) {
      const artifact = JSON.parse(readFileSync(
        join(matrixDir, `live-system-shakedown.${tier}.json`),
        'utf8',
      ));
      assert.notEqual(artifact.harnessStatus, 'matrix_aborted', `${tier} was matrix-aborted`);
      assert.equal(artifact.results[0]?.caseStatus, scenario.status, `${tier} lost case-local status`);
      assert.equal(artifact.results[0]?.failureReason, scenario.reason, `${tier} lost named reason`);
    }
    const restored = readFileSync(stateFile, 'utf8');
    assert.deepEqual(JSON.parse(restored), original, 'the operator\'s whole owner object was not restored');
    if (scenario.target === 'local') {
      assert.equal(restored, originalFile, 'the local owner file must come back byte for byte');
    }
    assert.ok(
      !existsSync(join(matrixDir, 'original-capability-tier.json')),
      'the pre-sweep record outlived a verified restore',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
console.log('case-local continuation test passed');
