#!/usr/bin/env node
// Test C — a failed/unconfirmed forward flip ABORTS the phase; cases NEVER run
// against the wrong tier.
//
// Runs run-live-shakedown-matrix.sh (kube target) with a stub CLI whose flip
// FAILS for one tier (models an unconfirmed flip). The sweep must abort before
// invoking the case harness for that tier, exit non-zero, mark the remaining
// tiers aborted, and still restore the original owner on exit.
//
// Decisive regression proof: this exercises the `set_tier "$tier" || return $?`
// guard in run_phase. Because run_phase runs under `|| status=$?`, `set -e` is
// suppressed inside it — revert the guard back to a bare `set_tier "$tier"` and
// the failed flip is swallowed, the stub harness RUNS at the wrong tier, and the
// "harness must not run" assertion FAILS.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MATRIX = join(HERE, '..', 'run-live-shakedown-matrix.sh');
const STUB_LIB = join(HERE, 'support', 'stub-target-lib.mjs');
const STUB_HARNESS = join(HERE, 'support', 'stub-harness.mjs');

const ORIGINAL = JSON.stringify({ tier: 'apprentice', customTokens: ['git.read'], disabledTools: ['web'] });

const failures = [];
function check(cond, message) {
  if (cond) console.log(`  ok  - ${message}`);
  else { failures.push(message); console.log(`  FAIL- ${message}`); }
}

function checkFailedFlip(failedTier, { ranBefore, abortedAfter }) {
  console.log(`\n[unconfirmed flip to ${failedTier}]`);
  const dir = mkdtempSync(join(tmpdir(), 'flip-abort-'));
  try {
    const stateFile = join(dir, 'owner.json');
    const setTierLog = join(dir, 'settier.log');
    const ranLog = join(dir, 'ran.log');
    const matrixDir = join(dir, 'matrix');
    writeFileSync(stateFile, ORIGINAL);
    writeFileSync(setTierLog, '');
    writeFileSync(ranLog, '');

    const { status, stderr } = spawnSync('bash', [MATRIX], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PSFN_TARGET: 'kube',
        PSFN_API_BASE: 'http://127.0.0.1:1',
        PSFN_ADMIN_BASE: 'http://127.0.0.1:1',
        COMPANION_ID: '11111111-1111-4111-8111-111111111111',
        API_KEY: 'stub-key',
        TESTING_HARNESS_API_KEY: 'stub-testing-harness-key',
        POSTGRES_DATABASE_URL: 'postgres://stub',
        PSFN_MATRIX_DIR: matrixDir,
        PSFN_TARGET_LIB: STUB_LIB,
        PSFN_HARNESS_PATH: STUB_HARNESS,
        STUB_STATE_FILE: stateFile,
        STUB_SETTIER_LOG: setTierLog,
        STUB_HARNESS_RANLOG: ranLog,
        STUB_FAIL_SET_TIER: failedTier,
      },
    });

    const ran = readFileSync(ranLog, 'utf8').trim().split('\n').filter(Boolean)
      .map((line) => JSON.parse(line).owner.tier);
    const flips = readFileSync(setTierLog, 'utf8');
    check(status !== 0, `sweep exited non-zero on the unconfirmed flip (exit ${status})`);
    check(ran.join() === ranBefore.join(), `case harness did NOT run for the unconfirmed tier (ran: ${JSON.stringify(ran)})`);
    check(flips.includes(` ${failedTier} FAIL\n`), `the flip was attempted and recorded as FAIL (log: ${JSON.stringify(flips)})`);
    check(!existsSync(join(matrixDir, `live-system-shakedown.${failedTier}.json`)), `no ${failedTier} run JSON was produced`);
    for (const tier of abortedAfter) {
      const artifact = JSON.parse(readFileSync(join(matrixDir, `live-system-shakedown.${tier}.json`), 'utf8'));
      check(artifact.harnessStatus === 'matrix_aborted' && artifact.completed === false, `downstream ${tier} phase marked matrix_aborted`);
    }
    check(readFileSync(stateFile, 'utf8') === ORIGINAL, 'the original owner object is restored on exit');
    if (failures.length > 0) console.error(`sweep stderr:\n${stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

checkFailedFlip('nursery', { ranBefore: [], abortedAfter: ['apprentice', 'autonomous', 'custom'] });
checkFailedFlip('custom', { ranBefore: ['nursery', 'apprentice', 'autonomous'], abortedAfter: [] });

if (failures.length > 0) {
  console.error(`\nTest C FAILED: ${failures.length} assertion(s) failed.`);
  process.exit(1);
}
console.log('\nTest C PASSED: an unconfirmed forward flip aborts the phase before any case runs.');
