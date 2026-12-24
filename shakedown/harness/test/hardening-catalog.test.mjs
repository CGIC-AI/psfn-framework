import assert from 'node:assert/strict';
import test from 'node:test';

import {
  HARDENING_CASE_IDS,
  buildModelLaneExpectations,
  buildHardeningCases,
} from '../cases/hardening.mjs';
import { classifyCaseFailure } from '../lib/case-execution.mjs';
import { createChatHeaderBuilder } from '../lib/probe.mjs';

const fixtureChatHeaders = createChatHeaderBuilder({
  apiKey: 'fixture-api-key',
  runId: 'run-fixture',
  manifestId: 'shakedown:fixture:run-fixture',
});

const context = {
  runToken: '2026-07-18T12-00-00',
  primaryApiUserId: 'api-key-fixture',
};

const DAY_MS = 24 * 60 * 60_000;

// What the gateway answers on /health while its agent has been up this long.
function agentHealth(uptimeMs, agentConnected = true) {
  return {
    ok: true,
    status: 200,
    body: {
      checkedAt: new Date().toISOString(),
      uptimeSeconds: Math.floor(uptimeMs / 1000),
      continuity: { checks: { gatewayLink: { meta: { agentConnected } } } },
    },
  };
}

const services = {
  apiBase: 'http://127.0.0.1:10153',
  apiUrl: 'http://127.0.0.1:10153/v1/chat/completions',
  adminBase: 'http://127.0.0.1:10154',
  apiKey: 'fixture-api-key',
  chatHeaders: fixtureChatHeaders,
  companionDataDir: '/round/companion-data',
  systemDataDir: '/round/system-data',
  fetchJson: async () => agentHealth(2 * DAY_MS),
  pgAll: async () => [],
  pgScalar: async () => 0,
  gatewayPgAll: async () => [],
  readJsonIfExists: () => null,
  readJsonl: () => [],
  waitForTurnRecord: async () => null,
};

// A valid on-disk backup.json for the save-path tests: every required field plus
// the mandatory encryption block.
function backupOwnerFile() {
  return {
    intervalHours: 6,
    maxRotatingBackups: 5,
    maxWeeklyBackups: 4,
    maxMonthlyBackups: 12,
    mirrorDir: '',
    verifyRestore: true,
    encryption: { mode: 'required', keyRef: { kind: 'env', envName: 'PSFN_BACKUP_ENCRYPTION_KEY' } },
  };
}

// Services stub that models the real backup save route: it holds an in-memory
// backup.json on disk, serves it via readJsonIfExists, and mimics POST
// /api/admin/settings/backup (form-urlencoded configJson) including the
// fail-closed rejection of an encryption-stripped payload.
function backupServices(diskBackup) {
  const state = { disk: diskBackup ? { ...diskBackup } : null };
  const calls = [];
  return {
    calls,
    state,
    apiUrl: 'http://127.0.0.1:10153/v1/chat/completions',
    adminBase: 'http://127.0.0.1:10154',
    apiKey: 'fixture-api-key',
    chatHeaders: fixtureChatHeaders,
    systemDataDir: '/round/system-data',
    companionDataDir: '/round/companion-data',
    readJsonIfExists: () => (state.disk ? { ...state.disk } : null),
    fetchJson: async (url, init = {}) => {
      const method = init.method ?? 'GET';
      calls.push({ url, method, body: init.body ?? null });
      if (url.endsWith('/api/admin/settings/backup') && method === 'POST') {
        const configJson = new URLSearchParams(init.body).get('configJson');
        const parsed = JSON.parse(configJson);
        if (!parsed.encryption) {
          return { ok: false, status: 400, body: { error: 'Invalid backup config: encryption must be an object' } };
        }
        state.disk = parsed;
        return { ok: true, status: 200, body: { rawText: 'backup.json saved' } };
      }
      return { ok: true, status: 200, body: {} };
    },
    pgAll: async () => [],
    pgScalar: async () => 0,
    waitForTurnRecord: async () => ({ turnId: 'turn-x', status: 'completed', assistantMessage: { content: 'ok' } }),
  };
}

function backupCase(svc) {
  return buildHardeningCases(context, svc).find((entry) => entry.id === 'backup_encryption_roundtrip');
}

test('hardening catalog has stable unique IDs and complete execution metadata', () => {
  const cases = buildHardeningCases(context, services);
  assert.deepEqual(cases.map((entry) => entry.id), [...HARDENING_CASE_IDS]);
  assert.equal(new Set(HARDENING_CASE_IDS).size, HARDENING_CASE_IDS.length);

  for (const entry of cases) {
    assert.equal(typeof entry.id, 'string');
    assert.ok(['nursery', 'apprentice', 'autonomous', 'all'].includes(entry.tier));
    assert.ok(Array.isArray(entry.variants) && entry.variants.length > 0);
    assert.match(entry.feature, /^psfn-framework-/u);
    assert.equal(typeof entry.proof?.source, 'string');
    assert.equal(typeof entry.proof?.assertion, 'string');
    assert.equal(typeof entry.execute, 'function');
    assert.equal(typeof entry.validatePersistedProof, 'function');
  }
});

test('hardening catalog authors only the probe-supported hardening rows', () => {
  const ids = new Set(buildHardeningCases(context, services).map((entry) => entry.id));
  assert.ok(ids.has('model_lane_attribution'), 'boundary spend / model-lane attribution (mmo9.7.3)');
  assert.ok(ids.has('backup_encryption_roundtrip'), 'backup.json encryption round-trip (irzz.1)');
  // Voice, PWA, and the DNLL migration path stay operator-eyes / staged-session
  // dispositions, never authored cases. The passkey ceremony surface was deleted
  // outright by the Discord-SSO-only rebuild and must never be re-authored.
  assert.ok(!ids.has('voice_reply_streaming'), 'voice stays operator-eyes');
  assert.ok(!ids.has('fleet_passkey_ceremony'), 'passkey ceremony no longer exists');
  assert.ok(!ids.has('dnll_owner_migration'), 'DNLL migration is a staged session, not a case');
});

test('model attribution scopes chat, vision, and background to exact turns', () => {
  assert.deepEqual(
    buildModelLaneExpectations({
      interactiveTurnId: 'turn-chat',
      visionTurnId: 'turn-vision',
      backgroundTurnId: 'turn-background',
    }),
    [
      { turnId: 'turn-chat', purpose: 'chat' },
      { turnId: 'turn-vision', purpose: 'vision' },
      {
        lane: 'background',
        turnId: 'turn-background',
        originStage: 'emotion.appraisal',
        purpose: 'background',
      },
    ],
  );
});

test('model attribution dispatch terminates with a named isolation failure when its proof query ignores cancellation', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: 'ok' } }],
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

  let turnIndex = 0;
  const stalledQuery = new Promise(() => {});
  const stalledServices = {
    ...services,
    waitForTurnRecord: async () => ({
      turnId: `turn-${++turnIndex}`,
      status: 'completed',
      assistantMessage: { content: 'ok' },
    }),
    pgAll: async () => stalledQuery,
    gatewayPgAll: async () => stalledQuery,
  };

  try {
    const attribution = buildHardeningCases(context, stalledServices, {
      modelLaneDispatchTimeoutMs: 20,
    }).find((entry) => entry.id === 'model_lane_attribution');
    const observed = await Promise.race([
      attribution.execute({
        ctx: context,
        sessionId: 'hardening-spend-stalled-query',
        apiUserId: context.primaryApiUserId,
      }).then(
        () => ({ settled: true, error: null }),
        (error) => ({ settled: true, error }),
      ),
      new Promise((resolve) => setTimeout(
        () => resolve({ settled: false, error: null }),
        100,
      )),
    ]);

    assert.equal(observed.settled, true, 'dispatch must settle inside its configured budget');
    assert.equal(observed.error?.name, 'CaseIsolationError');
    assert.match(
      observed.error?.message ?? '',
      /model_lane_attribution dispatch did not stop after cancellation/u,
    );
    assert.deepEqual(classifyCaseFailure(observed.error), {
      status: 'harness_error',
      reason: 'harness_error:CaseIsolationError',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('model attribution dispatch returns a named stage timeout when cancellation drains', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: 'ok' } }],
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  const cancellationAwareServices = {
    ...services,
    waitForTurnRecord: async ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  };

  try {
    const attribution = buildHardeningCases(context, cancellationAwareServices, {
      modelLaneDispatchTimeoutMs: 20,
    }).find((entry) => entry.id === 'model_lane_attribution');
    const observed = await Promise.race([
      attribution.execute({
        ctx: context,
        sessionId: 'hardening-spend-cancellation-aware',
        apiUserId: context.primaryApiUserId,
      }).then(
        () => ({ settled: true, error: null }),
        (error) => ({ settled: true, error }),
      ),
      new Promise((resolve) => setTimeout(
        () => resolve({ settled: false, error: null }),
        100,
      )),
    ]);

    assert.equal(observed.settled, true, 'dispatch must settle inside its configured budget');
    assert.equal(observed.error?.name, 'ModelLaneAttributionDispatchTimeoutError');
    assert.match(
      observed.error?.message ?? '',
      /model_lane_attribution interactive_turn timed out after 10ms/u,
    );
    assert.deepEqual(classifyCaseFailure(observed.error), {
      status: 'case_timeout',
      reason: 'case_timeout',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('model attribution turns a bounded proof-query rejection into a semantic verdict', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: 'ok' } }],
  }), { status: 200 });
  let turnIndex = 0;
  const rejectedServices = {
    ...services,
    waitForTurnRecord: async () => ({
      turnId: `turn-rejected-${++turnIndex}`,
      status: 'completed',
      assistantMessage: { content: 'ok' },
    }),
    pgAll: async () => {
      throw new Error('Query read timeout');
    },
    gatewayPgAll: async () => {
      throw new Error('Query read timeout');
    },
  };

  try {
    const attribution = buildHardeningCases(context, rejectedServices, {
      modelLaneDispatchTimeoutMs: 100,
    }).find((entry) => entry.id === 'model_lane_attribution');
    const outcome = await attribution.execute({
      ctx: context,
      sessionId: 'hardening-spend-rejected-query',
      apiUserId: context.primaryApiUserId,
    });
    const failures = attribution.validatePersistedProof({ outcome });

    assert.ok(failures.some((failure) => (
      failure === 'model-lane proof query failed at ordinary_appraisal_read: Error: Query read timeout'
    )));
    assert.ok(failures.some((failure) => (
      failure === 'model-lane proof query failed at ledger_read: Error: Query read timeout'
    )));
    assert.ok(failures.some((failure) => (
      failure === 'model-lane proof query failed at unknown_embedding_attribution_read: Error: Query read timeout'
    )));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const LANE_MODELS = {
  models: ['chat', 'vision', 'background'].map((purpose) => ({
    id: `${purpose}-slot`,
    identity: { provider: 'fixture-router', model: `${purpose}-model` },
    purposes: [{ purpose, primary: true }],
  })),
};

function laneRow(turnId, slot, lane, originStage = 'agent.turn.prompt') {
  return {
    slot_key: `${slot}-slot`,
    provider: 'fixture-router',
    model: `${slot}-model`,
    charge_lane: lane,
    charge_surface: 'unknown',
    purpose: slot,
    origin_stage: originStage,
    recorded_at_ms: 0,
    turn_id: turnId,
  };
}

const OWN_TURN_ROWS = [
  laneRow('turn-lane-1', 'chat', 'interactive'),
  laneRow('turn-lane-2', 'vision', 'interactive'),
];
const ORDINARY_APPRAISAL = {
  job_id: 'job-ordinary',
  source_turn_id: 'turn-ordinary',
  state: 'succeeded',
  reason_code: 'completed',
  completed_at_ms: Date.now() - 60 * 60_000,
};

// Run the case against a spend ledger and the appraisals that ordinary
// conversation left in the companion database.
async function runModelLaneCase({ ledger, appraisals, health = agentHealth(2 * DAY_MS) }) {
  const originalFetch = globalThis.fetch;
  const reads = { appraisals: [], ledger: [], ledgerSql: '' };
  let dispatches = 0;
  globalThis.fetch = async () => {
    dispatches += 1;
    return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
  };
  const attribution = buildHardeningCases(context, {
    ...services,
    readJsonIfExists: () => LANE_MODELS,
    fetchJson: async (url) => {
      assert.equal(url, `${services.apiBase}/health`);
      return health;
    },
    waitForTurnRecord: async () => ({
      turnId: `turn-lane-${dispatches}`, status: 'completed', assistantMessage: { content: 'ok' },
    }),
    pgAll: async (_sql, params) => {
      reads.appraisals.push(params);
      return appraisals.filter((job) => job.completed_at_ms >= params[0]);
    },
    gatewayPgAll: async (sql, params) => {
      if (/call_kind = 'embedding'/u.test(sql)) return [];
      reads.ledger.push(params);
      reads.ledgerSql = sql;
      const [ownTurnIds, appraisalTurnId] = params;
      return ledger.filter((row) => (
        (row.charge_lane === 'interactive' && ownTurnIds.includes(row.turn_id))
        || (row.charge_lane === 'background'
          && row.turn_id === appraisalTurnId
          && row.origin_stage === 'emotion.appraisal')
      ));
    },
  }, { modelLaneDispatchTimeoutMs: 20_000 }).find((entry) => entry.id === 'model_lane_attribution');
  try {
    const outcome = await attribution.execute({
      ctx: context,
      sessionId: 'hardening-spend-fixture',
      apiUserId: context.primaryApiUserId,
    });
    return { outcome, failures: attribution.validatePersistedProof({ outcome }), reads, dispatches };
  } catch (error) {
    return { error, reads, dispatches };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('model attribution proves its own turns and the newest ordinary appraisal by turn id (k53rj, qph02)', async () => {
  const startedAtMs = Date.now();
  const { outcome, failures, reads, dispatches } = await runModelLaneCase({
    ledger: [
      ...OWN_TURN_ROWS,
      laneRow('turn-ordinary', 'background', 'background', 'emotion.appraisal'),
      // Another case's turn, on a different slot. On kube the testing-harness
      // principal lands every turn in one persistent channel.
      laneRow('turn-other-case', 'background', 'interactive'),
    ],
    appraisals: [ORDINARY_APPRAISAL],
  });

  assert.deepEqual(failures, []);
  // The runtime queues no appraisal for a harness turn, so the case drives none.
  assert.equal(dispatches, 2);
  assert.deepEqual(reads.ledger, [[['turn-lane-1', 'turn-lane-2'], 'turn-ordinary']]);
  assert.deepEqual(
    outcome.sideChecks.modelLane.ledgerRows.map((entry) => entry.turn_id),
    ['turn-lane-1', 'turn-lane-2', 'turn-ordinary'],
  );
  // Whom the ordinary turn was with is none of the round's business.
  assert.doesNotMatch(reads.ledgerSql, /session_id|channel_id/u);
  const [[finishedAfterMs]] = reads.appraisals;
  assert.ok(Math.abs(startedAtMs - finishedAfterMs - DAY_MS) < 60_000);
  assert.equal(
    outcome.sideChecks.modelLane.ordinaryAppraisal.completed_at_ms,
    ORDINARY_APPRAISAL.completed_at_ms,
  );
});

test('an appraisal charged before the running agent started is no evidence about it (qph02)', async () => {
  const ledger = [
    ...OWN_TURN_ROWS,
    laneRow('turn-ordinary', 'background', 'background', 'emotion.appraisal'),
  ];
  // The appraisal is an hour old in every run.
  const younger = await runModelLaneCase({
    ledger, appraisals: [ORDINARY_APPRAISAL], health: agentHealth(60_000),
  });
  assert.deepEqual(classifyCaseFailure(younger.error), {
    status: 'coverage_hole',
    reason: 'unmet_precondition:ordinary_appraisal',
  });

  const older = await runModelLaneCase({
    ledger, appraisals: [ORDINARY_APPRAISAL], health: agentHealth(2 * 60 * 60_000),
  });
  assert.deepEqual(older.failures, []);
});

test('model attribution never passes while the start of the agent is unknown (qph02)', async () => {
  const ledger = [
    ...OWN_TURN_ROWS,
    laneRow('turn-ordinary', 'background', 'background', 'emotion.appraisal'),
  ];
  for (const health of [
    // Without its agent the gateway answers with its own uptime.
    agentHealth(2 * DAY_MS, false),
    { ok: false, status: 503, body: null },
    { ok: true, status: 200, body: {} },
  ]) {
    const { error } = await runModelLaneCase({ ledger, appraisals: [ORDINARY_APPRAISAL], health });
    assert.deepEqual(classifyCaseFailure(error), {
      status: 'coverage_hole',
      reason: 'unmet_precondition:ordinary_appraisal',
    });
    assert.match(error.message, /when the running agent started/u);
  }
});

test('model attribution is a named coverage hole while no ordinary turn left an appraisal (qph02)', async () => {
  const { error, dispatches } = await runModelLaneCase({ ledger: OWN_TURN_ROWS, appraisals: [] });

  assert.deepEqual(classifyCaseFailure(error), {
    status: 'coverage_hole',
    reason: 'unmet_precondition:ordinary_appraisal',
  });
  assert.match(error.message, /interactive and vision charges are right/u);
  assert.equal(dispatches, 2, 'the case checks its own turns before it reports the hole');
});

test('a wrong charge for an own turn fails the case even when no ordinary appraisal exists (qph02)', async () => {
  const { failures } = await runModelLaneCase({
    ledger: [laneRow('turn-lane-1', 'background', 'interactive'), OWN_TURN_ROWS[1]],
    appraisals: [],
  });

  assert.match(failures.join('\n'), /turn turn-lane-1 routed to model background-model but the chat owner slot/u);
  assert.match(failures.join('\n'), /no ordinary emotion appraisal/u);
});

test('an ordinary appraisal that failed, or left no charge, fails the case (qph02)', async () => {
  const failed = await runModelLaneCase({
    ledger: OWN_TURN_ROWS,
    appraisals: [{ ...ORDINARY_APPRAISAL, state: 'failed', reason_code: 'retry_exhausted' }],
  });
  assert.match(
    failed.failures.join('\n'),
    /emotion appraisal job-ordinary of turn turn-ordinary ended failed \(retry_exhausted\)/u,
  );

  const unbooked = await runModelLaneCase({ ledger: OWN_TURN_ROWS, appraisals: [ORDINARY_APPRAISAL] });
  assert.match(
    unbooked.failures.join('\n'),
    /no turn turn-ordinary on background lane at origin stage emotion\.appraisal row/u,
  );
});

test('the backup round-trip case self-derives a benign scalar flip and full payloads from backup.json', async () => {
  const svc = backupServices(backupOwnerFile());
  const beforeChecks = await backupCase(svc).before({ ctx: context });
  // The route/method are pinned; only the harmless payload is self-derived — a
  // pure retention-count +1, with every other field (and the encryption block)
  // preserved.
  assert.equal(beforeChecks.field, 'maxMonthlyBackups');
  assert.equal(beforeChecks.flipFrom, 12);
  assert.equal(beforeChecks.flipTo, 13);
  assert.equal(beforeChecks.flippedPayload.maxMonthlyBackups, 13);
  assert.deepEqual(beforeChecks.flippedPayload.encryption, backupOwnerFile().encryption);
  // The negative-probe payload strips only the encryption block.
  assert.ok(!('encryption' in beforeChecks.strippedPayload));
  assert.equal(beforeChecks.strippedPayload.maxMonthlyBackups, 12);
  // before() derives purely from disk — no route call needed.
  assert.equal(svc.calls.length, 0);
});

test('the backup round-trip case fails closed when backup.json is absent or has no encryption block', async () => {
  await assert.rejects(
    () => backupCase(backupServices(null)).before({ ctx: context }),
    /could not read a backup\.json/u,
  );
  const noBlock = backupOwnerFile();
  delete noBlock.encryption;
  await assert.rejects(
    () => backupCase(backupServices(noBlock)).before({ ctx: context }),
    /no encryption block to protect/u,
  );
});

test('the backup round-trip case fails closed when backup.json exposes no benign retention scalar', async () => {
  const noScalar = backupOwnerFile();
  delete noScalar.maxMonthlyBackups;
  delete noScalar.maxWeeklyBackups;
  delete noScalar.maxRotatingBackups;
  await assert.rejects(
    () => backupCase(backupServices(noScalar)).before({ ctx: context }),
    /no benign numeric retention field to flip/u,
  );
});

test('the backup case execute drives the real save path, restores, and probes the fail-closed guard', async () => {
  const svc = backupServices(backupOwnerFile());
  const backup = backupCase(svc);
  const beforeChecks = await backup.before({ ctx: context });
  // The case dispatches a real chat turn; stub the transport so the fixture
  // exercises an accepted dispatch instead of an unreachable local port.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: 'ok' } }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  let outcome;
  try {
    outcome = await backup.execute({
      ctx: context,
      sessionId: 'hardening-backup-fixture',
      apiUserId: context.primaryApiUserId,
      beforeChecks,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  const sc = outcome.sideChecks.backup;
  // Positive round-trip landed the flip with the encryption block intact.
  assert.equal(sc.save.ok, true);
  assert.equal(sc.afterWrite.maxMonthlyBackups, 13);
  assert.deepEqual(sc.afterWrite.encryption, backupOwnerFile().encryption);
  // Restore returned the original scalar.
  assert.equal(sc.restore.ok, true);
  assert.equal(sc.afterRestore.maxMonthlyBackups, 12);
  assert.equal(sc.restored, true);
  // Negative probe was rejected fail-closed and left disk unchanged.
  assert.equal(sc.reject.ok, false);
  assert.equal(sc.reject.status, 400);
  assert.deepEqual(sc.afterReject, sc.afterRestore);
  // The persisted-proof validator passes on this clean outcome.
  assert.deepEqual(backup.validatePersistedProof({ outcome }), []);
  // The route was actually driven three times (save, restore, reject).
  const posts = svc.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/api/admin/settings/backup'));
  assert.equal(posts.length, 3);
});

test('the backup case exposes an idempotent top-level cleanup that restores via the backup route', async () => {
  const svc = backupServices(backupOwnerFile());
  const backup = backupCase(svc);
  // Cleanup before before(): nothing derived, so it is a no-op.
  const clean = await backup.cleanup();
  assert.deepEqual(clean.cleanupErrors, []);
  assert.equal(clean.cleanup.backup.alreadyClean, true);
  // After before() seeds the original payload, simulate a mutated disk (a flip
  // that was never restored) and confirm cleanup POSTs the original back.
  await backup.before({ ctx: context });
  svc.state.disk = { ...backupOwnerFile(), maxMonthlyBackups: 13 };
  const restored = await backup.cleanup();
  assert.deepEqual(restored.cleanupErrors, []);
  assert.equal(restored.cleanup.backup.restored, true);
  assert.equal(svc.state.disk.maxMonthlyBackups, 12);
  assert.ok(
    svc.calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/admin/settings/backup')),
    'cleanup POSTs the pinned backup save route to restore the original',
  );
});
