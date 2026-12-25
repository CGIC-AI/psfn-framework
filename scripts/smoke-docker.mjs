#!/usr/bin/env node
// ── Docker Compose smoke harness (psfn-framework-65rk.12) ──
// The Compose analogue of the k8s smoke:chat. Brings up the split runtime
// (postgres + gateway + agent + garden + provider-stub + satellite-hub +
// companion-ui) from docker/docker-compose.smoke.yml, proves the plumbing
// (gateway API edge up, gateway<->agent RPC connected, Garden healthy), verifies
// the Satellite Hub and companion-ui surfaces, then drives one OpenAI-compatible
// chat turn through the gateway /v1 edge while a hub websocket satellite
// session is open, and requires that turn's post_turn emotion.snapshot to
// arrive on that session through the gateway relay and the hub
// (psfn-framework-2ahwj).
//
// KEYLESS BY CONTRACT (psfn-framework-j3iol). The stack needs no provider
// account: docker/smoke-fixtures/{providers,models}.json route every model
// purpose at the in-stack `provider-stub` double, and the gateway resolves and
// presents a real bearer for it. So a complete turn is always expected, and
// there is no "stopped at the provider boundary" outcome to excuse. A turn that
// does not complete is a failure of this stack, not of an absent key.
//
// This harness does NOT prove a real provider account, model slug, or egress
// path works. That is `npm run compose:verify` against docker/compose.yml.
//
// Exit codes:
//   0  full turn: /v1/chat/completions returned a persisted assistant reply.
//   3  hub contract boundary reached: the whole stack is healthy and the hub
//      handshake works, but companion-ui's own protocol decoder rejects a live
//      hub frame. That is a source-contract divergence, not a deployment fault.
//   1  failure: the stack did not come up, the gateway API edge or Garden never
//      became healthy, the chat turn did not complete and persist, or its
//      emotion.snapshot never reached the hub websocket session.
//
// Usage:
//   npm run smoke:docker -- [--no-up] [--keep-up] [--message <text>]
//     --no-up     assume the stack is already running (skip compose up)
//     --keep-up   leave the stack running on exit (default: compose down -v)
//
// Runs under tsx: the hub verification imports companion-ui's own TypeScript
// protocol codec so the handshake is decoded by the real client, not a copy.

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  judgeRelayedEmotionSnapshot,
  openEmotionRelaySession,
  verifyComposeHub,
} from './compose-hub-verification.ts';
import { stageSmokeBuildContext } from './ops/psfn-compose-smoke-context.mjs';
import { runBrowserJourney } from './smoke-docker/browser-journey.mjs';
import { runApprovalJourney } from './smoke-docker/approval-journey.mjs';
import { runMemoryJourney } from './smoke-docker/memory-journey.mjs';
import { runFailureJourney } from './smoke-docker/failure-journey.mjs';
import { runStreamRestartJourney } from './smoke-docker/journeys.mjs';
import { fixtureFetch } from './smoke-docker/https.mjs';
import { runWithEvidence } from './smoke-docker/journey-evidence.mjs';
import { writeEvidence } from './smoke-docker/evidence.mjs';
import { SMOKE_HUB_DEVICE_ID } from './ops/psfn-compose-smoke-hub-device.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const COMPOSE_RELATIVE_PATH = 'docker/docker-compose.smoke.yml';
// Where `up` stages the mode-normalized build context (psfn-framework-1080c).
const CONTEXT_STAGE_ROOT = resolve(process.env.PSFN_SMOKE_CONTEXT_ROOT || tmpdir());
// The compose project root: the checkout for --no-up, the staged copy for up.
let composeRoot = REPO_ROOT;
// Every invocation owns its containers, images, networks and volumes. Reusing
// an existing stack requires its explicit project name; never discover one.
if (process.argv.includes('--no-up') && !process.env.COMPOSE_PROJECT_NAME) {
  throw new Error('--no-up requires COMPOSE_PROJECT_NAME for the disposable stack');
}
process.env.COMPOSE_PROJECT_NAME ||= `psfn-smoke-${Date.now()}-${randomBytes(4).toString('hex')}`;
for (const name of ['PSFN_SMOKE_API_PORT', 'PSFN_SMOKE_HUB_PORT', 'PSFN_SMOKE_COMPANION_UI_PORT', 'PSFN_SMOKE_FLEET_PORT']) {
  if (!process.env[name]) {
    if (process.argv.includes('--no-up')) throw new Error(`--no-up requires ${name} for the existing stack`);
    const server = createServer();
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    process.env[name] = String(server.address().port);
    await new Promise(resolve => server.close(resolve));
  }
}
// The runtime refuses weak, placeholder or reused credentials, so each run
// mints its own disposable smoke secrets. Reusing a stack with --no-up must
// hand over the values that stack was started with.
for (const name of [
  'PSFN_SMOKE_POSTGRES_PASSWORD', 'PSFN_SMOKE_SHARED_MIGRATION_PASSWORD', 'PSFN_SMOKE_COMPANION_DB_PASSWORD',
  'PSFN_SMOKE_API_KEY', 'PSFN_SMOKE_ADMIN_TOKEN', 'PSFN_SMOKE_SATELLITE_API_KEY',
  'PSFN_SMOKE_PROVIDER_STUB_API_KEY', 'PSFN_SMOKE_SESSION_HMAC_KEY', 'PSFN_SMOKE_BACKUP_KEY',
]) {
  if (process.env[name]) continue;
  if (process.argv.includes('--no-up')) throw new Error(`--no-up requires ${name} for the existing stack`);
  process.env[name] = randomBytes(32).toString('hex');
}
process.env.PSFN_SMOKE_FLEET_ORIGIN = `https://127.0.0.1:${process.env.PSFN_SMOKE_FLEET_PORT}`;
const ARTIFACT_PATH = resolve(process.env.PSFN_SMOKE_ARTIFACT_PATH || `${tmpdir()}/${process.env.COMPOSE_PROJECT_NAME}/evidence.json`);
const evidence = { schemaVersion: 1, project: process.env.COMPOSE_PROJECT_NAME, status: 'failed', journeys: [] };
const API_PORT = process.env.PSFN_SMOKE_API_PORT;
const API_BASE = `http://127.0.0.1:${API_PORT}`;
const API_KEY = process.env.PSFN_SMOKE_API_KEY;
const AUTH_HEADERS = { Authorization: `Bearer ${API_KEY}` };
const SMOKE_SESSION_ID = 'compose-persistence';
const API_PRINCIPAL_ID = `api-key-${createHash('sha256').update(API_KEY.trim()).digest('hex').slice(0, 24)}`;
const SMOKE_CHANNEL_ID = `api:${API_PRINCIPAL_ID}:${SMOKE_SESSION_ID}`;
const HUB_PORT = process.env.PSFN_SMOKE_HUB_PORT || '18787';
const COMPANION_UI_PORT = process.env.PSFN_SMOKE_COMPANION_UI_PORT || '18080';
const GARDEN_BASE = `${process.env.PSFN_SMOKE_FLEET_ORIGIN}/companions/${process.env.PSFN_SMOKE_COMPANION_ID || '11111111-1111-4111-8111-111111111111'}/garden`;
let gardenCa;
const SATELLITE_API_KEY = process.env.PSFN_SMOKE_SATELLITE_API_KEY;
const HUB_VERIFY_TIMEOUT_MS = 20_000;
const HUB_DEVICE_CREDENTIAL_BYTES = 32;

/**
 * The enrolled Hub device credential (psfn-framework-gdv64). `up` generates a
 * fresh one per run and hands it to the seed through the compose environment;
 * the seed enrolls only its SHA-256. `--no-up` must be given the credential the
 * running stack was seeded with.
 */
function resolveHubDevice(up) {
  if (up) {
    process.env.PSFN_SMOKE_HUB_DEVICE_CREDENTIAL = randomBytes(HUB_DEVICE_CREDENTIAL_BYTES).toString('hex');
  } else if (!process.env.PSFN_SMOKE_HUB_DEVICE_CREDENTIAL) {
    throw new Error('--no-up requires PSFN_SMOKE_HUB_DEVICE_CREDENTIAL (the credential the running stack was seeded with)');
  }
  return { deviceId: SMOKE_HUB_DEVICE_ID, credential: process.env.PSFN_SMOKE_HUB_DEVICE_CREDENTIAL };
}

function log(msg) {
  console.log(`[smoke:docker] ${msg}`);
}
function pass(msg) {
  console.log(`[smoke:docker] PASS  ${msg}`);
}
function fail(msg) {
  console.error(`[smoke:docker] FAIL  ${msg}`);
}

function parseArgs(argv) {
  const opts = { up: true, keepUp: false, message: 'Smoke ping from the docker compose stack.' };
  for (let i = 0; i < argv.length; i += 1) {
    switch (argv[i]) {
      case '--no-up': opts.up = false; break;
      case '--keep-up': opts.keepUp = true; break;
      case '--message': opts.message = argv[++i]; break;
      case '--help': case '-h':
        console.log('Usage: node scripts/smoke-docker.mjs [--no-up] [--keep-up] [--message <text>]');
        process.exit(0);
        break;
      default: throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return opts;
}

function compose(args, { capture = false } = {}) {
  const result = spawnSync('docker', ['compose', '-f', resolve(composeRoot, COMPOSE_RELATIVE_PATH), ...args], {
    cwd: composeRoot,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    env: process.env,
  });
  if (result.error) throw result.error;
  return result;
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fixtureFetch({ gardenCa }, url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Plumbing subsystems that MUST be healthy for the stack to be considered wired:
// memory (agent RPC connected + Postgres persistence), embeddings (in-process
// model warmed), scheduler (agent runtime lanes up), and llm — the provider
// double is part of this stack, so a degraded `llm` subsystem is a real defect
// here, not an expected keyless state. `discord` is benign (transport runs
// outside the agent container).
const PLUMBING_SUBSYSTEMS = ['memory', 'embeddings', 'scheduler', 'llm'];

async function waitForHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = 'no attempt';
  while (Date.now() < deadline) {
    try {
      // /health is authenticated and returns 503 while any subsystem is
      // degraded, so read the body regardless of status code and inspect the
      // plumbing subsystems directly.
      const res = await fetchWithTimeout(`${API_BASE}/health`, { method: 'GET', headers: AUTH_HEADERS }, 5000);
      const text = await res.text();
      let payload;
      try { payload = JSON.parse(text); } catch { payload = null; }
      const subsystems = payload?.subsystems;
      if (subsystems && typeof subsystems === 'object') {
        const unhealthy = PLUMBING_SUBSYSTEMS.filter((name) => subsystems[name]?.status !== 'healthy');
        if (unhealthy.length === 0) {
          return { httpStatus: res.status, payload, subsystems };
        }
        lastErr = `plumbing not ready: ${unhealthy.map((n) => `${n}=${subsystems[n]?.status ?? 'absent'}`).join(', ')}`;
      } else {
        lastErr = `status ${res.status}, unparseable body`;
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await sleep(2000);
  }
  throw new Error(`gateway /health plumbing never became ready (${lastErr})`);
}

// Migration signal. The fleet topology puts every runtime table in this
// companion's own schema plus the shared one — `public` is empty by design, so
// counting it proved nothing. Conversation persistence is still asserted
// against the agent's canonical L0 session journal after the successful turn.
async function queryRuntimeTableCount() {
  const res = compose(
    ['exec', '-T', 'postgres', 'psql', '-U', 'psfn', '-d', 'psfn_smoke', '-tAc',
      "SELECT count(*) FROM information_schema.tables "
      + "WHERE table_schema IN ('companion_smoke', 'shared');"],
    { capture: true },
  );
  if (res.status !== 0) return null;
  const count = Number((res.stdout || '').trim());
  return Number.isInteger(count) ? count : null;
}

function verifyPersistedTurn(userContent, assistantContent) {
  const verifier = String.raw`
    const fs = require('node:fs');
    const path = require('node:path');
    const [channelId, userContent, assistantContent] = process.argv.slice(1);
    const sessionsDir = '/app/runtime-root/companions/smoke/state/sessions';
    const index = JSON.parse(fs.readFileSync(path.join(sessionsDir, '_channel_index.json'), 'utf8'));
    const entry = index.channels?.[channelId];
    if (!entry || !Array.isArray(entry.filenames) || entry.filenames.length === 0) process.exit(2);
    const rows = entry.filenames.flatMap(filename =>
      fs.readFileSync(path.join(sessionsDir, filename), 'utf8')
        .split('\n').filter(Boolean).map(line => JSON.parse(line)));
    const hasUser = rows.some(row => row.type === 'message'
      && row.role === 'user' && row.content === userContent);
    const hasAssistant = rows.some(row => row.type === 'message'
      && row.role === 'assistant' && row.content === assistantContent);
    if (!hasUser || !hasAssistant) process.exit(3);
  `;
  const result = compose([
    'exec', '-T', 'agent', 'node', '-e', verifier,
    SMOKE_CHANNEL_ID, userContent, assistantContent,
  ], { capture: true });
  return result.status === 0;
}

// A contract divergence between two source trees is neither a deployment fault
// nor a provider fault, so it gets its own exit code instead of masking either.
function contractExit(code, contractBoundary) {
  if (!contractBoundary) return code;
  fail(`HUB CONTRACT BOUNDARY: ${contractBoundary}`);
  log('Everything else in the stack is healthy; this is a source-contract divergence.');
  return 3;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  log(`isolated project: ${process.env.COMPOSE_PROJECT_NAME}`);
  log(`portable evidence: ${ARTIFACT_PATH}`);
  // Refuse before writing artifacts or entering the cleanup boundary. Include
  // stopped containers so an inherited name cannot adopt another stack.
  if (opts.up) {
    for (const kind of ['container', 'volume', 'network']) {
      const listed = spawnSync('docker', [kind, 'ls', '-q', ...(kind === 'container' ? ['-a'] : []),
        '--filter', `label=com.docker.compose.project=${process.env.COMPOSE_PROJECT_NAME}`], { encoding: 'utf8' });
      if (listed.error || listed.status !== 0) throw new Error('Could not prove disposable project ownership');
      if (listed.stdout.trim()) throw new Error('Refusing to reuse an existing Compose project; select a fresh name or explicit --no-up');
    }
  }
  let ownsStack = false;
  try {
    const hubDevice = resolveHubDevice(opts.up);
    const connectionPath = resolve(ARTIFACT_PATH, '../connection.json');
    mkdirSync(dirname(connectionPath), { recursive: true, mode: 0o700 });
    writeFileSync(connectionPath, JSON.stringify({
      project: process.env.COMPOSE_PROJECT_NAME, apiBase: API_BASE, fleetOrigin: process.env.PSFN_SMOKE_FLEET_ORIGIN,
      gardenBase: GARDEN_BASE,
      companionUiBase: `http://127.0.0.1:${COMPANION_UI_PORT}`,
      hubBase: `http://127.0.0.1:${HUB_PORT}`, hubDevice,
    }), { mode: 0o600 });
    if (opts.up) {
      // Build and bind-mount from a mode-normalized copy of the working tree so
      // a checkout written under a restrictive umask (e.g. 0027) still yields
      // files the non-root (uid 999) containers can read.
      const staged = stageSmokeBuildContext({ repoRoot: REPO_ROOT, stageRoot: CONTEXT_STAGE_ROOT });
      composeRoot = staged.root;
      // models/ is gitignored, so the default ../models/transformers cache
      // input must keep pointing at the checkout.
      process.env.PSFN_SMOKE_MODEL_CACHE_SOURCE ||= resolve(REPO_ROOT, 'models/transformers');
      log(`staged ${staged.files} working-tree files with normalized modes at ${staged.root}`);
      log('Bringing up postgres + provider-stub + gateway + agent + garden + satellite-hub '
        + '+ companion-ui (docker compose up -d --build --wait)...');
      ownsStack = true;
      const up = compose(['up', '-d', '--build', '--wait', '--wait-timeout', '240']);
      if (up.status !== 0) {
        fail('docker compose up did not reach a healthy state');
        compose(['ps']);
        return 1;
      }
      pass('all services reported healthy (postgres, provider-stub, gateway, agent, '
        + 'garden, satellite-hub, companion-ui)');
    }

    log(`Waiting for gateway API edge at ${API_BASE}/health ...`);
    const health = await waitForHealth(120_000);
    const subStatus = Object.entries(health.subsystems)
      .map(([k, v]) => `${k}=${v.status}`)
      .join(', ');
    pass('gateway<->agent RPC connected and plumbing healthy '
      + '(memory/embeddings/scheduler/llm); Postgres migrations applied.');
    log(`/health subsystems: ${subStatus}`);

    // Agent RPC connectivity: the agent container is healthy only once its
    // gateway socket peer is connectable, and the health payload reflects the
    // agent-backed scheduler. Report the table count as a migration signal.
    const tableCount = await queryRuntimeTableCount();
    if (tableCount === null) {
      fail('could not read the runtime schema table count from Postgres');
      return 1;
    }
    if (tableCount === 0) {
      fail('Postgres is reachable but the companion_smoke/shared schemas are empty: '
        + 'runtime migrations did not run');
      return 1;
    }
    pass(`Postgres reachable; companion_smoke + shared schemas hold ${tableCount} tables `
      + '(runtime migrations ran)');

    const ca = compose(['exec', '-T', 'fleet-proxy', 'cat', '/run/psfn-fleet-tls/localhost.crt'], { capture: true });
    if (ca.status !== 0) throw new Error('Could not read the disposable HTTPS public certificate');
    gardenCa = ca.stdout;
    const garden = await fetchWithTimeout(`${GARDEN_BASE}/api/admin/confirmations`, { method: 'GET', headers: { Authorization: `Bearer ${process.env.PSFN_SMOKE_ADMIN_TOKEN}` } }, 10_000)
      .catch((err) => err);
    if (!(garden instanceof Response) || !garden.ok) {
      fail(`Garden /health is not ready: ${garden instanceof Response ? `HTTP ${garden.status}` : String(garden)}`);
      return 1;
    }
    pass(`Garden operator route answered HTTP ${garden.status} through the authenticated HTTPS broker`);

    log('Verifying the Satellite Hub and companion-ui surfaces ...');
    let hubContractBoundary = null;
    try {
      const hubResult = await verifyComposeHub({
        hubBase: `http://127.0.0.1:${HUB_PORT}`,
        hubDevice,
        hubWsUrl: `ws://127.0.0.1:${HUB_PORT}/`,
        companionUiBase: `http://127.0.0.1:${COMPANION_UI_PORT}`,
        gatewayApiBase: `${API_BASE}/v1`,
        satelliteApiKey: SATELLITE_API_KEY,
        satelliteId: 'smoke-hub',
        endpointId: 'smoke-hub-endpoint',
        claimType: 'satellite.endpoint',
        timeoutMs: HUB_VERIFY_TIMEOUT_MS,
      });
      for (const entry of hubResult.checks) {
        if (entry.ok) pass(`${entry.name} (${entry.detail})`);
        else fail(`${entry.name}: ${entry.detail}`);
      }
      hubContractBoundary = hubResult.contractBoundary;
      const blocking = hubResult.checks.filter((entry) => !entry.ok
        && entry.name !== 'companion-ui decoder accepts the hub session.ready');
      if (blocking.length > 0) {
        fail(`hub/companion-ui verification failed: ${blocking.map((entry) => entry.name).join(', ')}`);
        return 1;
      }
    } catch (err) {
      fail(`hub/companion-ui verification could not run: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }

    // Held open across the turn: the relay proof is that turn's own
    // emotion.snapshot arriving on a hub satellite session that advertised the
    // emotion output, decoded with companion-ui's codec.
    let relaySession;
    try {
      relaySession = await openEmotionRelaySession(`ws://127.0.0.1:${HUB_PORT}/`, HUB_VERIFY_TIMEOUT_MS, hubDevice);
    } catch (err) {
      fail(`could not open a hub websocket session for the relay proof: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    try {
      const initial = await driveTurnAndRelay(opts, relaySession, hubContractBoundary);
      if (initial !== 0) return initial;
      const journeyOptions = {
        apiBase: API_BASE, apiKey: API_KEY, gardenBase: GARDEN_BASE, gardenCa,
        adminToken: process.env.PSFN_SMOKE_ADMIN_TOKEN,
        channelId: SMOKE_CHANNEL_ID, sessionId: SMOKE_SESSION_ID,
        message: `Stream restart proof ${randomBytes(8).toString('hex')}.`,
        restartAgent: async () => {
          const result = compose(['restart', 'agent'], { capture: true });
          if (result.status !== 0) throw new Error('Smoke agent restart failed');
        }, waitForHealth, report: pass,
        companionId: process.env.PSFN_SMOKE_COMPANION_ID || '11111111-1111-4111-8111-111111111111',
        channelForSession: sessionId => `api:${API_PRINCIPAL_ID}:${sessionId}`,
        readDeletionEffect: async memoryId => {
          if (!/^[a-f0-9-]+$/u.test(memoryId)) throw new Error('Invalid case memory identity');
          const result = compose(['exec', '-T', 'postgres', 'psql', '-U', 'psfn', '-d', 'psfn_smoke', '-tAc',
            `SELECT json_build_object('deleted', deleted_at IS NOT NULL, 'checkpointCount', (SELECT count(*) FROM companion_smoke.l2_memory_delete_versions WHERE memory_id = '${memoryId}')) FROM companion_smoke.l2_memories WHERE id = '${memoryId}'`], { capture: true });
          if (result.status !== 0) throw new Error('Could not read durable deletion effect');
          return JSON.parse(result.stdout.trim());
        },
        readCaseMemory: async project => {
          if (!/^orchard[a-f0-9]+$/u.test(project)) throw new Error('Invalid case project');
          const result = compose(['exec', '-T', 'postgres', 'psql', '-U', 'psfn', '-d', 'psfn_smoke', '-tAc',
            `SELECT coalesce(json_agg(row_to_json(memory)), '[]'::json) FROM (SELECT id, text FROM companion_smoke.l2_memories WHERE text LIKE '%${project}%') memory`], { capture: true });
          if (result.status !== 0) throw new Error('Could not read case memory persistence');
          return JSON.parse(result.stdout.trim());
        },
        readBackgroundJobs: async turnId => {
          if (!/^[a-f0-9-]+$/u.test(turnId)) throw new Error('Invalid case turn identity');
          const result = compose(['exec', '-T', 'postgres', 'psql', '-U', 'psfn', '-d', 'psfn_smoke', '-tAc',
            `SELECT coalesce(json_agg(row_to_json(job)), '[]'::json) FROM (SELECT job_id, kind, state FROM companion_smoke.agent_background_work_jobs WHERE source_turn_id = '${turnId}') job`], { capture: true });
          if (result.status !== 0) throw new Error('Could not read source-bound background jobs');
          return JSON.parse(result.stdout.trim());
        },
        providerEvidence: async () => {
          const result = compose(['exec', '-T', 'provider-stub', 'node', '--input-type=module', '-e',
            `const response = await fetch('http://127.0.0.1:3000/__smoke/evidence', { headers: { Authorization: 'Bearer ' + process.env.PSFN_SMOKE_PROVIDER_STUB_API_KEY } }); if (!response.ok) process.exit(1); console.log(JSON.stringify(await response.json()));`], { capture: true });
          if (result.status !== 0) throw new Error('Provider scenario evidence unavailable');
          return JSON.parse(result.stdout.trim());
        },
      };
      await runWithEvidence(evidence, 'stream-persist-restart', runStreamRestartJourney, journeyOptions);
      await runWithEvidence(evidence, 'provider-failure-cancel-recovery', runFailureJourney, journeyOptions);
      const memory = await runWithEvidence(evidence, 'automatic-memory-restart-retrieval', runMemoryJourney, journeyOptions);
      await runWithEvidence(evidence, 'tool-approval-once', runApprovalJourney, { ...journeyOptions, memoryId: memory.memoryId, sourceSession: memory.sourceSession });
      await runWithEvidence(evidence, 'real-browser', runBrowserJourney, { ...journeyOptions,
        repoRoot: REPO_ROOT, fleetOrigin: process.env.PSFN_SMOKE_FLEET_ORIGIN, evidenceDir: dirname(ARTIFACT_PATH) });
      evidence.status = 'passed';
      return 0;
    } finally {
      relaySession.close();
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
    return 1;
  } finally {
    if (ownsStack && !opts.keepUp) {
      log('Tearing down (docker compose down -v)...');
      const cleanup = compose(['down', '-v']);
      evidence.cleanup = { status: cleanup.status === 0 ? 'passed' : 'failed' };
      if (cleanup.status !== 0) {
        evidence.status = 'failed';
        writeEvidence(ARTIFACT_PATH, evidence);
        throw new Error('Disposable stack cleanup failed; staged context retained for retry');
      }
      if (composeRoot !== REPO_ROOT) rmSync(composeRoot, { recursive: true, force: true });
    }
    writeEvidence(ARTIFACT_PATH, evidence);
  }
}

async function driveTurnAndRelay(opts, relaySession, hubContractBoundary) {
  log('Driving one chat turn: POST /v1/chat/completions ...');
  let res;
  try {
    res = await fetchWithTimeout(`${API_BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Session-Id': SMOKE_SESSION_ID,
        ...AUTH_HEADERS,
      },
      body: JSON.stringify({
        model: 'companion',
        messages: [{ role: 'user', content: opts.message }],
        stream: false,
      }),
    }, 90_000);
  } catch (err) {
    fail(`chat request transport failed before reaching the provider: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const bodyText = await res.text();
  if (res.ok) {
    let payload;
    try { payload = JSON.parse(bodyText); } catch { payload = null; }
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content === 'string' && content.trim().length > 0) {
      if (!verifyPersistedTurn(opts.message, content)) {
        fail(`chat reply returned but the exact user/assistant turn was not found in ${SMOKE_CHANNEL_ID}`);
        return 1;
      }
      pass(`full Autonomous turn persisted and returned: ${content.slice(0, 160)}`);
      pass(`canonical L0 session journal contains the exact user/assistant pair (${SMOKE_CHANNEL_ID})`);
      let relayed;
      try {
        relayed = await relaySession.waitForFrame('emotion.snapshot', HUB_VERIFY_TIMEOUT_MS);
      } catch (err) {
        fail(`hub relay payload: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
      const relayCheck = judgeRelayedEmotionSnapshot(relayed);
      if (!relayCheck.ok) {
        fail(`${relayCheck.name}: ${relayCheck.detail}`);
        return 1;
      }
      pass(`${relayCheck.name} (${relayCheck.detail})`);
      return contractExit(0, hubContractBoundary);
    }
    fail(`chat returned ${res.status} but no assistant content: ${bodyText.slice(0, 240)}`);
    return 1;
  }

  // The provider double is part of this stack, so there is no external
  // boundary left to excuse a non-2xx: every one of them is a real failure.
  fail(`chat turn failed (status ${res.status}): ${bodyText.slice(0, 280)}`);
  log('The provider double runs inside this stack; inspect the gateway, agent, '
    + 'and provider-stub logs (docker compose -f docker/docker-compose.smoke.yml logs).');
  return 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    fail(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
