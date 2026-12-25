#!/usr/bin/env node
// Test B — the tier sweep restores the pre-sweep owner on SIGINT and SIGTERM.
//
// Runs run-live-shakedown-matrix.sh (kube target) with stub CLI + stub harness.
// The stub harness flips to `nursery`, writes its run JSON, then sleeps; the test
// signals the sweep's process group mid-phase. The signal-safe trap must put the
// captured owner object back exactly once and confirm it, even when a second
// signal arrives while it does.
//
// Decisive regression proof: remove the SIGINT/SIGTERM traps (65rk.1) or the
// EXIT trap and the restore line disappears -> this test FAILS. A double-restore
// (broken idempotency) also FAILS the "exactly once" check.

import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HARNESS_DIR = join(HERE, '..');
const MATRIX = join(HARNESS_DIR, 'run-live-shakedown-matrix.sh');
const STUB_LIB = join(HERE, 'support', 'stub-target-lib.mjs');
const STUB_HARNESS = join(HERE, 'support', 'stub-harness.mjs');

const ORIGINAL = JSON.stringify({ tier: 'autonomous', customTokens: ['git.read'], disabledTools: ['web'] });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(condition, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await sleep(20);
  return condition();
}

function createSweep(label, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), `revert-${label}-`));
  const paths = {
    dir,
    state: join(dir, 'owner.json'),
    log: join(dir, 'settier.log'),
    ran: join(dir, 'ran.log'),
    ready: join(dir, 'ready'),
    record: join(dir, 'original-capability-tier.json'),
  };
  writeFileSync(paths.state, ORIGINAL);
  writeFileSync(paths.log, '');
  writeFileSync(paths.ran, '');
  const env = {
    ...process.env,
    PSFN_TARGET: 'kube',
    PSFN_API_BASE: 'http://127.0.0.1:1',
    PSFN_ADMIN_BASE: 'http://127.0.0.1:1',
    COMPANION_ID: '11111111-1111-4111-8111-111111111111',
    API_KEY: 'stub-key',
    TESTING_HARNESS_API_KEY: 'stub-testing-harness-key',
    POSTGRES_DATABASE_URL: 'postgres://stub',
    PSFN_MATRIX_DIR: dir,
    PSFN_TARGET_LIB: STUB_LIB,
    PSFN_HARNESS_PATH: STUB_HARNESS,
    PSFN_TIER_RESTORE_RETRY_DELAY_S: '0',
    STUB_STATE_FILE: paths.state,
    STUB_SETTIER_LOG: paths.log,
    STUB_HARNESS_RANLOG: paths.ran,
    STUB_HARNESS_READY: paths.ready,
    STUB_HARNESS_SLEEP_MS: '60000',
    ...overrides,
  };
  return { paths, env };
}

async function runOne(signal, { secondSignal = false } = {}) {
  const { paths, env } = createSweep(signal, secondSignal ? { STUB_SET_OWNER_MS: '1000' } : {});
  const child = spawn('bash', [MATRIX], { env, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  let result = null;
  child.on('exit', (code, sig) => { result = { code, sig }; });

  try {
    // Wait until the harness is running mid-phase (ready marker written).
    if (!await waitFor(() => existsSync(paths.ready))) {
      throw new Error(`[${signal}] harness never reached mid-phase; stderr:\n${stderr}`);
    }
    // Signal the whole process group — faithful Ctrl-C / kill semantics.
    process.kill(-child.pid, signal);
    if (secondSignal) {
      // The restore write takes a second here, so this lands inside it.
      await sleep(400);
      process.kill(-child.pid, signal);
    }
    if (!await waitFor(() => result !== null)) {
      throw new Error(`[${signal}] sweep did not exit after ${signal}; stderr:\n${stderr}`);
    }
    return {
      exit: result.code,
      log: readFileSync(paths.log, 'utf8').trim().split('\n').filter(Boolean),
      owner: readFileSync(paths.state, 'utf8'),
      recordLeft: existsSync(paths.record),
    };
  } finally {
    if (result === null) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    rmSync(paths.dir, { recursive: true, force: true });
  }
}

const failures = [];
function check(cond, message) {
  if (cond) console.log(`  ok  - ${message}`);
  else { failures.push(message); console.log(`  FAIL- ${message}`); }
}

async function main() {
  for (const [signal, exitCode] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    for (const secondSignal of [false, true]) {
      console.log(`\n[${signal}${secondSignal ? ' twice' : ''}]`);
      const { exit, log, owner, recordLeft } = await runOne(signal, { secondSignal });
      const restores = log.filter((l) => l === 'set-owner autonomous ok');
      check(log[0] === 'set-tier nursery ok', `forward flip to 'nursery' happened first (log: ${JSON.stringify(log)})`);
      check(restores.length === 1 && log.length === 2, 'the owner was restored exactly once, and last');
      check(owner === ORIGINAL, `the whole pre-sweep owner object is back (got ${owner})`);
      check(!recordLeft, 'the durable record is gone once the restore is verified');
      check(exit === exitCode, `the sweep exits ${exitCode} (got ${exit})`);
    }
  }

  // A SIGKILLed sweep leaves its record behind. The next sweep must not capture
  // the leftover test owner as if it were the operator's.
  console.log('\n[unrestored record]');
  const { paths, env } = createSweep('leftover');
  try {
    writeFileSync(paths.record, ORIGINAL);
    const narrowed = JSON.stringify({ tier: 'custom', customTokens: [], disabledTools: [] });
    writeFileSync(paths.state, narrowed);
    const { status, stderr } = spawnSync('bash', [MATRIX], { env, encoding: 'utf8', timeout: 20000 });
    check(status === 1, `a sweep refuses to start over an unrestored record (exit ${status})`);
    check(stderr.includes(`set-owner '${paths.record}'`), 'the refusal names the restore command');
    check(readFileSync(paths.record, 'utf8') === ORIGINAL, 'the operator\'s owner object is still on record');
    check(readFileSync(paths.log, 'utf8') === '' && readFileSync(paths.ran, 'utf8') === '', 'nothing was flipped and no case ran');
  } finally {
    rmSync(paths.dir, { recursive: true, force: true });
  }

  // The exit trap restores whatever the record holds, so a save that stops half way
  // must leave none. Here every file write fails, as on a full disk.
  for (const target of ['kube', 'local']) {
    console.log(`\n[save cut short, ${target}]`);
    const { paths, env } = createSweep(`cut-short-${target}`, { PSFN_TARGET: target, PSFN_RESTART_SCRIPT: '/bin/true' });
    try {
      const { status, stderr } = spawnSync(
        'bash',
        ['-c', 'trap "" XFSZ; ulimit -f 0; exec bash "$0"', MATRIX],
        { env: { ...env, PSFN_TIER_FILE: paths.state }, encoding: 'utf8', timeout: 20000 },
      );
      check(status !== 0, `the sweep stops (exit ${status})`);
      check(!existsSync(paths.record), 'it leaves no partial record');
      check(readFileSync(paths.state, 'utf8') === ORIGINAL, 'the operator\'s owner object is untouched');
      check(!/restore/iu.test(stderr), `it neither restores nor asks for a restore (stderr: ${JSON.stringify(stderr)})`);
      check(readFileSync(paths.ran, 'utf8') === '', 'no case ran');
    } finally {
      rmSync(paths.dir, { recursive: true, force: true });
    }
  }

  if (failures.length > 0) {
    console.error(`\nTest B FAILED: ${failures.length} assertion(s) failed.`);
    process.exit(1);
  }
  console.log('\nTest B PASSED: the sweep restores the pre-sweep owner exactly once on SIGINT and SIGTERM.');
}

main().catch((error) => {
  console.error(`Test B ERROR: ${error instanceof Error ? error.stack : String(error)}`);
  process.exit(1);
});
