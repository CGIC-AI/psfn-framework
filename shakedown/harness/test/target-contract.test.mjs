#!/usr/bin/env node
// Test A — lib/target.mjs tier flip uses the CANONICAL owner-file editor.
//
// Drives the REAL setTierAndConfirm/fetchCurrentTier against the product's own
// settings routes: PATCH {capabilityTier} -> HTTP 400 wrong_owner, POST
// /capabilities configJson -> 200. The flip must:
//   1. succeed via POST (not the rejected PATCH),
//   2. preserve customTokens and disabledTools across the whole-file write,
//   3. never touch the PATCH /api/admin/settings route.
//
// Decisive regression proof: revert setTierAndConfirm to the old
// `PATCH /api/admin/settings {capabilityTier}` and the route returns 400 -> the
// flip throws -> this test FAILS. Drop customTokens from the POST body and the
// customTokens assertion FAILS.
//
// The get-owner / set-owner CLI verbs carry the custom phase and the restore, so
// they must move the WHOLE owner object, refuse to confirm a partial one, and
// confirm every owner the product itself accepts.

import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import {
  fetchCurrentTier,
  fetchCurrentTierWithRetry,
  setTierAndConfirm,
} from '../lib/target.mjs';
import { startStubSettingsServer } from './support/stub-settings-server.mjs';

const failures = [];
function check(cond, message) {
  if (cond) {
    console.log(`  ok  - ${message}`);
  } else {
    failures.push(message);
    console.log(`  FAIL- ${message}`);
  }
}

const adminToken = 'stub-admin-token';
const TARGET_CLI = fileURLToPath(new URL('../lib/target.mjs', import.meta.url));
const CUSTOM_OWNER_FILE = fileURLToPath(new URL('../lib/capability-matrix-custom-owner.json', import.meta.url));
const SEED_OWNER = JSON.parse(readFileSync(new URL('../../../config/capability-tier.seed.json', import.meta.url), 'utf8'));

/** Run the CLI the sweep script drives; the local target points it at the stub. */
function targetCli(stub, ...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [TARGET_CLI, ...args], {
      env: {
        PATH: process.env.PATH,
        PSFN_TARGET: 'local',
        PSFN_API_BASE: stub.baseUrl,
        PSFN_ADMIN_BASE: stub.baseUrl,
        ADMIN_TOKEN: adminToken,
        TESTING_HARNESS_API_KEY: 'stub-testing-harness-key',
        POSTGRES_DATABASE_URL: 'postgres://stub',
        PSFN_TIER_FLIP_CONFIRM_TIMEOUT_MS: '100',
        PSFN_TIER_FLIP_POLL_MS: '10',
      },
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
}

async function checkWholeOwnerVerbs() {
  const original = { tier: 'apprentice', customTokens: ['git.read'], disabledTools: ['web'] };
  const narrow = { tier: 'custom', customTokens: ['memory.write'], disabledTools: [] };
  const dir = mkdtempSync(join(tmpdir(), 'target-owner-'));
  const file = (name, content) => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };
  const stub = await startStubSettingsServer({ owner: original, adminToken });
  const lossy = await startStubSettingsServer({ owner: original, adminToken, losesDisabledTools: true });
  try {
    const read = await targetCli(stub, 'get-owner');
    check(read.code === 0 && isDeepStrictEqual(JSON.parse(read.stdout), original),
      `get-owner prints the whole owner object (got ${read.stdout.trim() || read.stderr.trim()})`);
    const record = file('record.json', read.stdout);

    const narrowed = await targetCli(stub, 'set-owner', file('narrow.json', JSON.stringify(narrow)));
    check(narrowed.code === 0 && narrowed.stdout.trim() === 'custom', `set-owner confirms the tier it set (${narrowed.stderr.trim()})`);
    check(isDeepStrictEqual(stub.getState(), narrow), 'set-owner replaces the whole owner object');

    const restored = await targetCli(stub, 'set-owner', record);
    check(restored.code === 0 && isDeepStrictEqual(stub.getState(), original),
      `set-owner puts a get-owner record back whole (got ${JSON.stringify(stub.getState())})`);

    const partial = await targetCli(lossy, 'set-owner', record);
    check(partial.code === 1 && /not confirmed/u.test(partial.stderr),
      `an owner that comes back without disabledTools is not confirmed (exit ${partial.code})`);

    const writes = () => stub.log.filter((request) => request.method === 'POST').length;
    const before = writes();
    const malformed = await targetCli(stub, 'set-owner', file('broken.json', '{"tier":'));
    const missing = await targetCli(stub, 'set-owner');
    check(malformed.code === 1 && missing.code === 2 && writes() === before,
      'set-owner writes nothing without a readable owner file');
  } finally {
    await stub.close();
    await lossy.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A whole sweep: every flip and the restore must confirm, whatever owner it found. */
async function checkSweepRoundTrip(name, onDisk) {
  const dir = mkdtempSync(join(tmpdir(), 'target-sweep-'));
  const record = join(dir, 'record.json');
  const stub = await startStubSettingsServer({ owner: onDisk, adminToken });
  try {
    const before = await targetCli(stub, 'get-owner');
    writeFileSync(record, before.stdout);
    const steps = [];
    for (const tier of ['nursery', 'apprentice', 'autonomous']) steps.push(await targetCli(stub, 'set-tier', tier));
    steps.push(await targetCli(stub, 'set-owner', CUSTOM_OWNER_FILE));
    steps.push(await targetCli(stub, 'set-owner', record));
    const failed = steps.find((step) => step.code !== 0);
    check(before.code === 0 && !failed, `${name}: every flip and the restore confirm (${failed?.stderr.trim() ?? 'ok'})`);
    const after = await targetCli(stub, 'get-owner');
    check(after.stdout === before.stdout, `${name}: the product reports the owner it reported before the sweep`);
  } finally {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const stub = await startStubSettingsServer({
    owner: { tier: 'apprentice', customTokens: ['git.read', 'memory.write'], disabledTools: ['web'] },
    adminToken,
  });
  const ctx = { adminBaseUrl: stub.baseUrl, adminToken };

  try {
    const before = await fetchCurrentTier(ctx);
    check(before === 'apprentice', `read-back reports the initial tier (got '${before}')`);

    const confirmed = await setTierAndConfirm({
      ...ctx,
      tier: 'nursery',
      confirmTimeoutMs: 2000,
      pollMs: 10,
    });
    check(confirmed === 'nursery', `flip to 'nursery' confirmed (got '${confirmed}')`);

    const state = stub.getState();
    check(state.tier === 'nursery', `stub owner file now at 'nursery' (got '${state.tier}')`);
    check(
      JSON.stringify(state.customTokens) === JSON.stringify(['git.read', 'memory.write']),
      `customTokens preserved across the whole-file write (got ${JSON.stringify(state.customTokens)})`,
    );
    check(
      isDeepStrictEqual(state.disabledTools, ['web']),
      `disabledTools preserved across the whole-file write (got ${JSON.stringify(state.disabledTools)})`,
    );

    const after = await fetchCurrentTier(ctx);
    check(after === 'nursery', `read-back confirms the persisted flip (got '${after}')`);

    const usedPost = stub.log.some((r) => r.method === 'POST' && r.path === '/api/admin/settings/capabilities');
    const usedPatch = stub.log.some((r) => r.method === 'PATCH');
    check(usedPost, 'flip wrote via POST /api/admin/settings/capabilities');
    check(!usedPatch, 'flip never used the rejected PATCH /api/admin/settings path');
    const patch = await fetch(`${stub.baseUrl}/api/admin/settings`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capabilityTier: 'autonomous' }),
    });
    check(patch.status === 400 && /wrong_owner/u.test(await patch.text()) && stub.getState().tier === 'nursery',
      `the product refuses the tier on the general settings route (HTTP ${patch.status})`);
  } finally {
    await stub.close();
  }

  const retryStub = await startStubSettingsServer({
    owner: SEED_OWNER,
    adminToken,
    transientReadFailures: 1,
  });
  try {
    const tier = await fetchCurrentTierWithRetry(
      { adminBaseUrl: retryStub.baseUrl, adminToken },
      { maxAttempts: 5, retryDelayMs: 1 },
    );
    check(tier === 'autonomous', 'bounded tier read retries recover from a transient 502');
    const reads = retryStub.log.filter(
      request => request.method === 'GET'
        && request.path === '/api/admin/settings/capabilities',
    );
    check(reads.length === 2, `transient tier read retried once (got ${reads.length} reads)`);
  } finally {
    await retryStub.close();
  }

  await checkWholeOwnerVerbs();
  await checkSweepRoundTrip('the seed of a fresh cluster', SEED_OWNER);
  // The product accepts a missing list and repeated names, and tidies both.
  await checkSweepRoundTrip('an owner edited by hand', { disabledTools: ['web', 'north_star', 'web'], tier: 'apprentice' });

  if (failures.length > 0) {
    console.error(`\nTest A FAILED: ${failures.length} assertion(s) failed.`);
    process.exit(1);
  }
  console.log('\nTest A PASSED: target.mjs uses the canonical capabilities editor contract.');
}

main().catch((error) => {
  console.error(`Test A ERROR: ${error instanceof Error ? error.stack : String(error)}`);
  process.exit(1);
});
