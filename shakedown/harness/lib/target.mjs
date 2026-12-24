// Deployment-target abstraction for the shakedown harness.
//
// The harness runs against either a locally bootstrapped split runtime
// (`PSFN_TARGET=local`, the 65rk.1 default) or the test companion's live kube deployment
// (`PSFN_TARGET=kube`). This module is the single place that resolves the
// transport contract — {chat base URL, admin/Garden API base URL, direct Garden
// health base URL, gateway API key, Garden credential, Postgres connection} — from the fail-closed env for both
// targets. There are no hardcoded cluster literals: the kube target reaches the
// canonical gateway HTTPS origin. Fleet admin APIs and the kube readiness proof
// use the gateway unified origin; nothing here ever names a namespace, service,
// or /mnt path.
//
// It also owns the kube tier-flip: on kube the capability tier must be changed
// LIVE through the Garden settings API, never by editing capability-tier.json on
// the PVC. `capabilityTier` is an owner-mapped field, so PATCH
// /api/admin/settings {capabilityTier} is rejected (HTTP 400 wrong_owner) by
// validateSettingsPayload before any mutation — that endpoint can NEVER change
// the tier. The canonical editor is the sub-config route:
//   read : GET  /api/admin/settings/capabilities
//          -> {"tier","customTokens":[…],"disabledTools":[…]}
//          (the raw capability-tier.json the runtime hot-reloads on mtime change)
//   write: POST /api/admin/settings/capabilities, Content-Type
//          application/x-www-form-urlencoded, body configJson=<full owner JSON>;
//          success is HTTP 200 text "capability-tier.json saved". The write
//          replaces the whole file, so a named flip GETs the current owner
//          object, swaps only .tier, and POSTs the whole thing back.
// The hot-reload is confirmed by re-reading the owner before the tier's cases run.
// The tier sweep script (run-live-shakedown-matrix.sh) drives these through the
// CLI at the bottom of this file so its signal-safe revert can call them.

import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import {
  InvalidEnvError,
  MissingEnvError,
  failClosedOnEnv,
  optionalEnv,
  optionalIntEnv,
  requireEnv,
  requireEnvOneOf,
} from './env.mjs';
import { probeGatewayReady } from './probe.mjs';
import { assertPostgresReachable, closePool } from './postgres.mjs';

export const TARGET_LOCAL = 'local';
export const TARGET_KUBE = 'kube';
const KNOWN_TARGETS = new Set([TARGET_LOCAL, TARGET_KUBE]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Resolve the deployment target from PSFN_TARGET. Defaults to `local` to keep
 * the 65rk.1 behavior byte-identical when the variable is unset; any value other
 * than `local`/`kube` is a named, fail-closed error.
 */
export function resolveTargetName(env = process.env) {
  const raw = optionalEnv('PSFN_TARGET', TARGET_LOCAL, env).toLowerCase();
  if (!KNOWN_TARGETS.has(raw)) {
    throw new InvalidEnvError('PSFN_TARGET', `expected 'local' or 'kube', got ${JSON.stringify(raw)}`);
  }
  return raw;
}

/**
 * Resolve the full transport contract for the active target. Every required
 * value is read fail-closed — a missing one throws a MissingEnvError naming it,
 * so an unset variable exits non-zero at the entrypoint that resolves it. The
 * kube hints spell out the port-forward the operator must stand up.
 */
export function resolveTarget(env = process.env) {
  const target = resolveTargetName(env);
  const isKube = target === TARGET_KUBE;
  const chatHint = isKube
    ? 'canonical kube Fleet SSO HTTPS origin'
    : 'gateway API base URL';
  const chatBaseUrl = requireEnv('PSFN_API_BASE', chatHint, env);
  const directAdminBaseUrl = isKube
    ? null
    : requireEnv('PSFN_ADMIN_BASE', 'Garden admin base URL', env);
  const apiKey = requireEnv(
    'TESTING_HARNESS_API_KEY',
    'dedicated testing-harness API key configured by channels.json.api.testingHarness',
    env,
  );
  const companionId = isKube
    ? requireRfc4122CompanionId(
      requireEnv('COMPANION_ID', 'fleet companion selected by the unified Garden route and the chat selector', env),
    )
    : null;
  const adminBaseUrl = isKube
    ? `${chatBaseUrl.replace(/\/$/u, '')}/companions/${encodeURIComponent(companionId)}/garden`
    : directAdminBaseUrl;
  return {
    target,
    isKube,
    companionId,
    chatBaseUrl,
    adminBaseUrl,
    adminReadinessUrl: isKube
      ? `${adminBaseUrl}/api/admin/tools/adaptive`
      : `${directAdminBaseUrl}/health`,
    apiKey,
    adminToken: isKube
      ? apiKey
      : requireEnvOneOf(['ADMIN_TOKEN', 'PSFN_ADMIN_TOKEN'], 'Garden admin token', env),
    postgresUrl: requireEnv('POSTGRES_DATABASE_URL', 'the round Postgres database', env),
    tierFlipConfirmTimeoutMs: optionalIntEnv(
      'PSFN_TIER_FLIP_CONFIRM_TIMEOUT_MS',
      30000,
      env,
    ),
    tierFlipPollMs: optionalIntEnv('PSFN_TIER_FLIP_POLL_MS', 1500, env),
  };
}

/**
 * The kube target's companion drives both the Garden route and the chat
 * selector, so it must be an exact fleet companion id (fail closed on anything
 * else; the gateway then refuses a companion outside the fleet).
 */
function requireRfc4122CompanionId(raw) {
  const value = raw.trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)) {
    throw new InvalidEnvError('COMPANION_ID', `expected an RFC 4122 fleet companion id, got ${JSON.stringify(raw)}`);
  }
  return value.toLowerCase();
}

function adminAuthHeaders(adminToken, contentType = null) {
  const headers = { Authorization: `Bearer ${adminToken}` };
  if (contentType) headers['Content-Type'] = contentType;
  return headers;
}

/** URL to the canonical capability-tier owner-file editor sub-config route. */
function capabilitiesEditorUrl(adminBaseUrl) {
  return `${adminBaseUrl}/api/admin/settings/capabilities`;
}

/**
 * Read the live capability-tier owner object from the canonical editor route,
 * GET /api/admin/settings/capabilities. The body is the raw capability-tier.json
 * — the exact file the runtime hot-reloads on mtime change. Returns the full
 * parsed object so a flip can preserve every other field when it writes the whole
 * file back. Throws loudly on any transport/shape failure so an unconfirmable
 * read never drives a flip.
 */
export async function fetchCapabilityConfig({ adminBaseUrl, adminToken }, timeoutMs = 15000) {
  const url = capabilitiesEditorUrl(adminBaseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  let rawText;
  try {
    response = await fetch(url, { headers: adminAuthHeaders(adminToken), signal: controller.signal });
    rawText = await response.text();
  } catch (error) {
    throw new Error(`GET ${url} failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new Error(`GET ${url} returned HTTP ${response.status}: ${rawText.slice(0, 400)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`GET ${url} returned non-JSON body: ${rawText.slice(0, 400)}`);
  }
  const tier = parsed?.tier;
  if (typeof tier !== 'string' || tier.trim().length === 0) {
    throw new Error(`GET ${url} response is missing .tier`);
  }
  return parsed;
}

/**
 * Read the live capability tier string from the canonical editor route. Thin
 * wrapper over fetchCapabilityConfig — used by the confirm poll and the get-tier
 * CLI. Throws loudly on any transport/shape failure.
 */
export async function fetchCurrentTier({ adminBaseUrl, adminToken }, timeoutMs = 15000) {
  const config = await fetchCapabilityConfig({ adminBaseUrl, adminToken }, timeoutMs);
  return config.tier.trim();
}

/**
 * Read the capability tier with a bounded retry budget. The live refusal matrix
 * uses the same five-attempt posture as tier restoration so one transient
 * gateway 502 cannot void an otherwise valid capability-gate sweep.
 */
export async function fetchCurrentTierWithRetry(
  contract,
  {
    timeoutMs = 15000,
    maxAttempts = 5,
    retryDelayMs = 2000,
  } = {},
) {
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error('fetchCurrentTierWithRetry maxAttempts must be a positive integer');
  }
  if (!Number.isInteger(retryDelayMs) || retryDelayMs < 0) {
    throw new Error('fetchCurrentTierWithRetry retryDelayMs must be a non-negative integer');
  }
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fetchCurrentTier(contract, timeoutMs);
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts && retryDelayMs > 0) {
        await sleep(retryDelayMs);
      }
    }
  }
  throw new Error(
    `Capability tier read failed after ${maxAttempts} attempts: `
    + `${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

/**
 * Replace the whole capability-tier owner object through the canonical editor and
 * confirm the persisted hot-reload took effect.
 *
 * `capabilityTier` is an owner-mapped field, so the PATCH /api/admin/settings
 * route rejects it (HTTP 400 wrong_owner) before mutating anything. The owner is
 * only mutable through POST /api/admin/settings/capabilities, which rewrites the
 * whole capability-tier.json. A POST that returns non-2xx, or a write whose
 * read-back never equals the requested object within the timeout, is a hard
 * error: the sweep must never run a tier's cases against an unconfirmed flip, nor
 * call a restore done while part of the operator's owner object is missing.
 */
export async function setOwnerAndConfirm({
  adminBaseUrl,
  adminToken,
  owner,
  confirmTimeoutMs = 30000,
  pollMs = 1500,
}) {
  const url = capabilitiesEditorUrl(adminBaseUrl);
  const body = new URLSearchParams({ configJson: JSON.stringify(owner) }).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  let response;
  let rawText;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: adminAuthHeaders(adminToken, 'application/x-www-form-urlencoded'),
      body,
      signal: controller.signal,
    });
    rawText = await response.text();
  } catch (error) {
    throw new Error(`POST ${url} configJson{tier:${owner.tier}} failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new Error(`POST ${url} configJson{tier:${owner.tier}} returned HTTP ${response.status}: ${rawText.slice(0, 400)}`);
  }

  const deadline = Date.now() + confirmTimeoutMs;
  let observed = null;
  for (;;) {
    observed = await fetchCapabilityConfig({ adminBaseUrl, adminToken });
    if (isDeepStrictEqual(observed, owner)) return;
    if (Date.now() >= deadline) break;
    await sleep(pollMs);
  }
  throw new Error(
    `capability tier flip to '${owner.tier}' not confirmed within ${confirmTimeoutMs}ms; `
    + `settings API reports ${JSON.stringify(observed)}, expected ${JSON.stringify(owner)}`,
  );
}

/**
 * Flip to a named tier: swap only `.tier` of the live owner object and keep the
 * rest, because the write replaces capability-tier.json in its entirety.
 */
export async function setTierAndConfirm({ tier, ...editor }) {
  const requested = typeof tier === 'string' ? tier.trim() : '';
  if (requested.length === 0) {
    throw new Error('setTierAndConfirm requires a non-empty tier');
  }
  const current = await fetchCapabilityConfig(editor);
  await setOwnerAndConfirm({ ...editor, owner: { ...current, tier: requested } });
  return requested;
}

// ---------------------------------------------------------------------------
// CLI: the tier sweep script drives the kube tier-flip and its signal-safe
// revert through these subcommands. Each is fail-closed and single-purpose so
// the shell trap can call `set-owner <pre-sweep record>` on EXIT/INT/TERM and
// treat a non-zero exit as a hard failed-revert error.
// ---------------------------------------------------------------------------

/** What both write verbs take from the resolved target. */
function resolveEditor() {
  const contract = resolveTarget();
  return {
    adminBaseUrl: contract.adminBaseUrl,
    adminToken: contract.adminToken,
    confirmTimeoutMs: contract.tierFlipConfirmTimeoutMs,
    pollMs: contract.tierFlipPollMs,
  };
}

async function cliMain(argv) {
  const [command, ...rest] = argv;
  switch (command) {
    case 'resolve': {
      const contract = resolveTarget();
      // Never print secrets — only the shape the operator needs to eyeball.
      process.stdout.write(`${JSON.stringify({
        target: contract.target,
        chatBaseUrl: contract.chatBaseUrl,
        adminBaseUrl: contract.adminBaseUrl,
        adminReadinessUrl: contract.adminReadinessUrl,
        apiKeyPresent: contract.apiKey.length > 0,
        adminTokenPresent: contract.adminToken.length > 0,
        postgresUrlPresent: contract.postgresUrl.length > 0,
      })}\n`);
      return;
    }
    case 'get-tier': {
      const contract = resolveTarget();
      const tier = await fetchCurrentTier(contract);
      process.stdout.write(`${tier}\n`);
      return;
    }
    case 'set-tier': {
      const tier = rest[0];
      if (typeof tier !== 'string' || tier.trim().length === 0) {
        process.stderr.write('set-tier requires a tier argument (e.g. set-tier nursery)\n');
        process.exit(2);
      }
      const confirmed = await setTierAndConfirm({ ...resolveEditor(), tier });
      process.stdout.write(`${confirmed}\n`);
      return;
    }
    case 'get-owner': {
      const owner = await fetchCapabilityConfig(resolveTarget());
      process.stdout.write(`${JSON.stringify(owner)}\n`);
      return;
    }
    case 'set-owner': {
      const file = rest[0];
      if (!file) {
        process.stderr.write('set-owner requires a file holding the whole capability-tier owner object\n');
        process.exit(2);
      }
      const owner = JSON.parse(readFileSync(file, 'utf8'));
      await setOwnerAndConfirm({ ...resolveEditor(), owner });
      process.stdout.write(`${owner.tier}\n`);
      return;
    }
    case 'check-gateway': {
      const contract = resolveTarget();
      const result = await probeGatewayReady({ base: contract.chatBaseUrl, apiKey: contract.apiKey });
      if (!result.ok) {
        throw new Error(
          `gateway not reachable at ${contract.chatBaseUrl} (${result.detail ?? `HTTP ${result.status}`}); `
          + 'is the :10053 port-forward up?',
        );
      }
      process.stdout.write('ok\n');
      return;
    }
    case 'check-postgres': {
      // Resolve the target first so a missing URL fails closed naming it.
      resolveTarget();
      try {
        await assertPostgresReachable();
      } finally {
        await closePool();
      }
      process.stdout.write('ok\n');
      return;
    }
    default:
      process.stderr.write(
        'usage: target.mjs <resolve|get-tier|set-tier <tier>|get-owner|set-owner <file>|check-gateway|check-postgres>\n',
      );
      process.exit(2);
  }
}

// Only run the CLI when executed directly, never when imported as a library.
if (import.meta.main) {
  cliMain(process.argv.slice(2)).catch((error) => {
    if (error instanceof MissingEnvError || error instanceof InvalidEnvError) {
      failClosedOnEnv(error);
      return;
    }
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
