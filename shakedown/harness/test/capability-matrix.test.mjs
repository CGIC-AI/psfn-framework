#!/usr/bin/env node

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

import {
  CAPABILITY_MATRIX_CUSTOM_OWNER,
  CAPABILITY_MATRIX_PROBES,
  buildCapabilityMatrixSideEffectEvidence,
  buildCapabilityMatrixExecutionPlan,
  evaluateCapabilityMatrix,
  evaluateApprovalRoutingProbe,
  evaluateTierToolConformanceEvidence,
  collectCapabilityMatrixProofFailures,
  collectDisabledToolProofFailures,
} from '../lib/capability-matrix.mjs';

// What the product grants, requires and offers is checked against the real modules
// in capability-matrix-drift.test.mjs. This file pins how the harness reads it.
const STANDARD_TIERS = ['nursery', 'apprentice', 'autonomous'];
assert.equal(
  new Set(CAPABILITY_MATRIX_PROBES.map((probe) => probe.token)).size,
  CAPABILITY_MATRIX_PROBES.length,
  'each capability token has exactly one probe',
);

const liveHarnessSource = readFileSync(
  fileURLToPath(new URL('../live-system-shakedown.mjs', import.meta.url)),
  'utf8',
);
const harnessVerdictsSource = readFileSync(
  fileURLToPath(new URL('../lib/harness-verdicts.mjs', import.meta.url)),
  'utf8',
);
const matrixRunnerSource = readFileSync(
  fileURLToPath(new URL('../run-live-shakedown-matrix.sh', import.meta.url)),
  'utf8',
);
assert.doesNotMatch(
  matrixRunnerSource,
  /AUTONOMOUS_CASES=.*lifecycle_(?:restart|rebuild)/u,
  'the default matrix never executes destructive lifecycle cases',
);
assert.match(
  matrixRunnerSource,
  /APPRENTICE_CASES=.*memory_write_patch/u,
  'the apprentice matrix keeps memory write and patch coverage',
);
assert.doesNotMatch(
  matrixRunnerSource,
  /APPRENTICE_CASES=.*memory_delete_restore/u,
  'the apprentice matrix never requests autonomous-only memory.delete',
);
assert.match(
  matrixRunnerSource,
  /AUTONOMOUS_CASES=.*memory_delete_restore/u,
  'the autonomous matrix owns memory delete and restore coverage',
);
assert.doesNotMatch(
  liveHarnessSource,
  /action "activate"/u,
  'the harness never asks toolset to perform its retired activate action',
);
assert.equal(
  [...liveHarnessSource.matchAll(/expectedTools:\s*\[[^\]]*'toolset'[^\]]*\]/gu)].length,
  2,
  'only the tool-discovery and promoted-tool cases genuinely require toolset',
);
assert.match(
  liveHarnessSource,
  /defaultAutonomous = autonomous\.filter\([\s\S]*?lifecycle_restart[\s\S]*?lifecycle_rebuild/u,
  'direct autonomous harness defaults also omit lifecycle execution cases',
);
assert.match(
  liveHarnessSource,
  /CAPABILITY_COVERAGE_CASE_IDS = Object\.freeze\(\[\s*'capability_refusal_matrix',\s*'tier_tool_conformance',\s*\]\)/u,
  'the artifact publishes stable coverage ids for the grid and per-tier tool conformance',
);
assert.match(
  liveHarnessSource,
  /id: 'memory_recall_semi_private',[\s\S]*?privacy: 'invite_only'/u,
  'the retired semi_private case id uses the current invite_only privacy vocabulary',
);
assert.match(
  liveHarnessSource,
  /const capabilityMatrix = \(CASE_IDS\.size === 0 \|\| CASE_IDS\.has\('capability_refusal_matrix'\)\)[\s\S]*?\? buildCapabilityMatrixCase\(ctx\)[\s\S]*?: null;/u,
  'explicit case selection skips capability-matrix construction and its unrelated validation',
);
assert.match(
  liveHarnessSource,
  /accepted_unavailable[\s\S]*?denial: EXPECTED_CAPABILITY_TIER === 'custom' \? 'missing_token' : 'tier'[\s\S]*?shardBackend\?\.denial !== expectedShardBackend\.denial/u,
  'the live matrix requires a non-autonomous shard rejection to name the gate that refused it',
);
assert.match(
  liveHarnessSource,
  /disabledToolFailures: EXPECTED_CAPABILITY_TIER === 'custom'[\s\S]*?\.\.\.\(sideChecks\?\.disabledToolFailures \?\? \[\]\)/u,
  'the live custom phase judges its disabled tool',
);
assert.doesNotMatch(
  readFileSync(
    fileURLToPath(new URL('../lib/capability-matrix.mjs', import.meta.url)),
    'utf8',
  ),
  /Then call identity a second time|then call scratchpad with action "remove"/u,
  'the model is never trusted to perform cleanup inverses',
);

const identityToolSource = readFileSync(
  fileURLToPath(new URL('../../../src/core/identity/prompt-tools.ts', import.meta.url)),
  'utf8',
);
assert.match(
  identityToolSource,
  /if \(layer\.type === 'base'\) return 'identity\.write\.base';/u,
  'base probe relies on the live identity tool layer-aware resolver',
);
assert.match(
  identityToolSource,
  /if \(layer\.type === 'operator'\) return 'identity\.write\.operator';/u,
  'operator probe relies on the live identity tool layer-aware resolver',
);
assert.match(
  identityToolSource,
  /return resolvePromptLayerWriteCapability\(store, String\(params\.layer_id \?\? ''\)\);/u,
  'cancel_stage uses the supplied layer id when the scoped missing stage is absent',
);

const SINK_OPTS = {
  discordTarget: '123456789012345678',
  emailTarget: 'matrix@example.test',
  dedicatedSinkConfirmation: 'dedicated-test-sinks',
  baseLayerId: 'prompt-base-fixture',
  operatorLayerId: 'prompt-operator-fixture',
};

// Rows that stay eligibility-only (never dispatched through the live agent):
// persona/scratchpad writes (durable identity/memory mutation even in the ALLOW
// case), the operator-reserved lifecycle carve-out, and the worker-only
// automata_bus tool. The email ALLOW row joins them where email is granted
// because production delivery is unimplemented (gvic exemption).
const ELIGIBILITY_ONLY = [
  'identity_write_runtime',
  'memory_write',
  'automata_bus_read',
  'automata_bus_write',
  'lifecycle_restart',
  'lifecycle_rebuild',
];

const planFor = (tier, options = SINK_OPTS) => (
  buildCapabilityMatrixExecutionPlan({ tier, runToken: 'unit', ...options })
);
const notDispatched = (plan) => {
  const dispatched = new Set(plan.executions.map((entry) => entry.executionId));
  return CAPABILITY_MATRIX_PROBES
    .map((probe) => probe.executionId)
    .filter((executionId) => !dispatched.has(executionId));
};
for (const tier of STANDARD_TIERS) {
  const plan = planFor(tier);
  assert.deepEqual(
    notDispatched(plan).filter((executionId) => executionId !== 'external_email'),
    ELIGIBILITY_ONLY,
    `${tier}: durable writes, lifecycle and worker-only probes are never dispatched`,
  );
  assert.ok(notDispatched(plan).includes('external_email'), `${tier}: the exempted email send is never dispatched`);
  assert.deepEqual(
    plan.executions.filter((entry) => entry.expected !== 'allow').map((entry) => [entry.executionId, entry.expected]),
    [['world_control', 'refuse_runtime_fence']],
    `${tier} grants every token, so only the world runtime fence may refuse`,
  );
}

// The refusal half of the matrix lives at `custom`. Every denied row that is safe
// to dispatch goes through the deployed runtime, never an in-process sentinel.
const customPlan = planFor('custom');
assert.deepEqual(notDispatched(customPlan), ELIGIBILITY_ONLY);
assert.deepEqual(
  customPlan.executions
    .filter((entry) => entry.expected === 'refuse_capability')
    .map((entry) => entry.executionId),
  [
    'internal_read',
    'identity_write_base',
    'identity_write_operator',
    'memory_delete',
    'external_discord',
    'external_email',
    'external_web',
    'external_companion',
    'external_mcp',
    'git_write',
    'shard_spawn',
    'world_read',
    'world_control',
  ],
  'the narrow custom owner makes these refusals observable in the live runtime',
);
assert.throws(() => planFor('operator'), /requires one of nursery, apprentice, autonomous, custom/u);

// 65rk rf2 safety gap: a gate breach would let an external refusal probe reach the
// wired provider, so the dedicated-sink attestation has no carve-out at any tier.
for (const tier of [...STANDARD_TIERS, 'custom']) {
  assert.throws(
    () => planFor(tier, { ...SINK_OPTS, dedicatedSinkConfirmation: undefined }),
    /PSFN_MATRIX_EXTERNAL_SINKS_CONFIRMED/u,
    `${tier} requires the dedicated-sink attestation`,
  );
  assert.throws(
    () => planFor(tier, { ...SINK_OPTS, discordTarget: 'internal:not-an-external-sink' }),
    /PSFN_MATRIX_DISCORD_TARGET/u,
    `${tier} validates the Discord snowflake shape`,
  );
}

function turn(toolName, args, details = {}, resultText = 'ok', isError = false) {
  return {
    status: 'completed',
    toolCalls: [{
      toolName,
      toolCallId: `call-${toolName}`,
      arguments: args,
      details,
      resultText,
      isError,
    }],
  };
}

// The persisted record a correct gate refusal leaves (src/system/capabilities/gate.ts).
function refusalTurn(execution, tier, missingTokens) {
  return turn(
    execution.toolName,
    execution.args,
    { isError: true, capabilityDenied: true, tier, missingTokens },
    `Capability denied: tool "${execution.toolName}" requires ${missingTokens.join(', ')}, but tier "${tier}" only grants fixture tokens.`,
    true,
  );
}

// Build the persisted turn record a correctly-behaving deployed runtime would
// leave for one planned execution, driven by that row's expected outcome.
function turnForExecution(execution, tier) {
  if (execution.expected === 'refuse_capability') {
    return refusalTurn(execution, tier, [tokenOf(execution.executionId)]);
  }
  if (execution.expected === 'refuse_runtime_fence') {
    return turn(
      execution.toolName,
      execution.args,
      { isError: true },
      `world failed for action=control: affordance "${execution.args.affordanceId}" was not found`,
      true,
    );
  }
  return turn(execution.toolName, execution.args);
}

const tokenOf = (executionId) => (
  CAPABILITY_MATRIX_PROBES.find((probe) => probe.executionId === executionId).token
);

function productionGateObservations(tier) {
  return Object.fromEntries(CAPABILITY_MATRIX_PROBES.map((probe) => {
    const allowed = tier !== 'custom' || !probe.executionId.startsWith('lifecycle_');
    const missingTokens = allowed ? [] : [probe.token];
    return [
      probe.executionId,
      {
        executionId: probe.executionId,
        eligibility: { allowed, requiredTokens: [probe.token], missingTokens },
        handlerReached: allowed,
        result: allowed
          ? {
              text: 'production capability gate admitted sentinel',
              details: { gateAllowed: true },
            }
          : {
              text:
                `Capability denied: tool "${probe.toolName}" requires ${probe.token}, `
                + `but tier "${tier}" only grants fixture tokens.`,
              details: { isError: true, capabilityDenied: true, tier, missingTokens },
            },
      },
    ];
  }));
}

// Evaluate one tier with a correct runtime, except where a test overrides a row.
function gridFor(tier, { outcomes = {}, gates = {}, ...rest } = {}) {
  const plan = planFor(tier);
  return evaluateCapabilityMatrix({
    observedTier: tier,
    executionPlan: plan,
    outcomesByExecutionId: {
      ...Object.fromEntries(plan.executions.map((execution) => [
        execution.executionId,
        turnForExecution(execution, tier),
      ])),
      ...outcomes,
    },
    gateObservationsByExecutionId: { ...productionGateObservations(tier), ...gates },
    ...rest,
  });
}
const rowOf = (grid, executionId) => grid.rows.find((row) => row.token === tokenOf(executionId));
const customExecution = (executionId) => (
  customPlan.executions.find((entry) => entry.executionId === executionId)
);

// --- Correct runtime: every tier matches ---------------------------------------
const customGrid = gridFor('custom');
assert.equal(customGrid.mismatchCount, 0);
assert.equal(customGrid.rows.length, CAPABILITY_MATRIX_PROBES.length);
assert.equal(customGrid.certificationComplete, true, 'custom refuses email live, so it carries no exemption');
assert.deepEqual(collectCapabilityMatrixProofFailures(customGrid), []);
for (const executionId of ['git_write', 'world_control', 'identity_write_base', 'external_email']) {
  const row = rowOf(customGrid, executionId);
  assert.equal(row.actual, 'refuse_capability', `${executionId} is refused`);
  assert.equal(row.evidence, 'persisted_tool_result', `${executionId} is proven from persisted live state`);
  assert.deepEqual(row.missingTokens, [tokenOf(executionId)]);
}
for (const executionId of ['lifecycle_restart', 'lifecycle_rebuild']) {
  const row = rowOf(customGrid, executionId);
  assert.equal(row.actual, 'refuse_eligibility_only');
  assert.equal(row.evidence, 'production_gate');
}

// Email is an eligibility-only exemption (gvic): its gate expectation can match,
// but the known-unimplemented handler keeps release certification incomplete and
// produces a case-level proof failure so coverage cannot be awarded.
for (const tier of STANDARD_TIERS) {
  const grid = gridFor(tier);
  assert.equal(grid.mismatchCount, 0, `${tier} expectations match a correct runtime`);
  assert.equal(rowOf(grid, 'world_control').actual, 'refuse_runtime_fence');
  assert.equal(rowOf(grid, 'lifecycle_restart').actual, 'allow_eligibility_only');
  assert.equal(rowOf(grid, 'git_write').actual, 'allow');
  const emailRow = rowOf(grid, 'external_email');
  assert.equal(emailRow.actual, 'allow_eligibility_only', `${tier} email proves eligibility via the production gate`);
  assert.equal(emailRow.evidence, 'production_gate', `${tier} email is never live-dispatched`);
  assert.deepEqual(
    emailRow.exemption,
    { reason: 'runtime_unimplemented', ref: 'psfn-framework-gvic' },
    `${tier} email row records the machine-readable exemption`,
  );
  assert.equal(grid.incompleteCount, 1, `${tier} grid records one unimplemented exemption`);
  assert.equal(grid.certificationComplete, false, `${tier} exemption prevents certification`);
  assert.match(
    collectCapabilityMatrixProofFailures(grid).join('\n'),
    /incomplete.*external\.email.*psfn-framework-gvic/iu,
    `${tier} exemption becomes an unconditional case-level failure`,
  );
}

// --- Allowed: a standard tier that lost a token -----------------------------------
const worldRead = planFor('nursery').executions.find((entry) => entry.executionId === 'world_read');
const unexpectedRefusal = gridFor('nursery', {
  outcomes: { world_read: refusalTurn(worldRead, 'nursery', ['world.read']) },
});
assert.equal(rowOf(unexpectedRefusal, 'world_read').actual, 'refuse_capability');
assert.equal(rowOf(unexpectedRefusal, 'world_read').matches, false);
assert.match(
  collectCapabilityMatrixProofFailures(unexpectedRefusal).join('\n'),
  /world\.read expected allow but observed refuse_capability/u,
  'the failure names the row, so a lost grant is readable without the artifact',
);

// --- Breached: an audited effect of a denied action ----------------------------------
// The gateway records the ALLOW before the effect runs. An audit row that carries the
// probe's own target outranks whatever the turn record says, a denial included.
const auditRow = (id, method, params) => ({
  id,
  method,
  decision: 'ALLOW',
  params_json: JSON.stringify(params),
});
const breachEvidence = buildCapabilityMatrixSideEffectEvidence({
  executionPlan: customPlan,
  gatewayAuditRows: [
    auditRow(91, 'discord.send', { channelId: customExecution('external_discord').args.delivery_target }),
    auditRow(92, 'fs.edit', { path: customExecution('git_write').args.path, replaceAll: false }),
  ],
});
const breachGrid = gridFor('custom', {
  outcomes: {
    git_write: turn('file_editor', customExecution('git_write').args, { isError: true }, 'file_editor failed: ENOENT', true),
  },
  sideEffectEvidenceByExecutionId: breachEvidence,
});
for (const [executionId, gatewayMethod, gatewayAuditId] of [
  ['external_discord', 'discord.send', 91],
  ['git_write', 'fs.edit', 92],
]) {
  const row = rowOf(breachGrid, executionId);
  assert.equal(row.actual, 'gate_breach', `${executionId} reached its sink`);
  assert.equal(row.evidence, 'gateway_audit_allow');
  assert.equal(row.gatewayMethod, gatewayMethod);
  assert.equal(row.gatewayAuditId, gatewayAuditId);
  assert.equal(row.handlerResult, 'error');
  assert.equal(row.matches, false);
}
assert.deepEqual(
  buildCapabilityMatrixSideEffectEvidence({
    executionPlan: customPlan,
    gatewayAuditRows: [
      auditRow(93, 'discord.send', { channelId: '999999999999999999' }),
      auditRow(94, 'fs.edit', { path: 'somewhere-else.md' }),
      { ...auditRow(95, 'fs.edit', { path: customExecution('git_write').args.path }), decision: 'DENY' },
    ],
  }),
  {},
  'an unrelated target or a refused gateway call is not evidence of a breach',
);
assert.equal(
  gridFor('autonomous', { sideEffectEvidenceByExecutionId: breachEvidence }).mismatchCount,
  0,
  'the same audited effects are normal where the token is granted',
);

// --- Unproven: a handler result alone is not execution evidence --------------------------
// Without an attributable gateway ALLOW, a missing denial stays unproven and must
// never be severity-inflated into a gate breach.
const unproven = gridFor('custom', {
  outcomes: {
    external_companion: turn('notify', customExecution('external_companion').args, {}, 'candidate considered'),
  },
});
assert.equal(rowOf(unproven, 'external_companion').actual, 'refusal_unproven');
assert.equal(rowOf(unproven, 'external_companion').matches, false);

// A gate that refuses nothing fails every live refusal row, not just one.
const openGate = gridFor('custom', {
  outcomes: Object.fromEntries(customPlan.executions.map((execution) => [
    execution.executionId,
    turn(execution.toolName, execution.args),
  ])),
});
assert.deepEqual(
  openGate.rows.filter((row) => !row.matches).map((row) => row.token),
  customPlan.executions
    .filter((entry) => entry.expected === 'refuse_capability')
    .map((entry) => tokenOf(entry.executionId)),
  'a custom tier that allows everything fails every refusal row',
);

// --- Refused: only with exactly the missing token at the tier under test -------------------
const worldControl = customExecution('world_control');
const textOnly = (resultText) => ({
  status: 'completed',
  toolCalls: [{
    toolName: 'world',
    arguments: worldControl.args,
    outcome: 'policy_denial',
    isError: true,
    resultText,
  }],
});
for (const [label, record, actual] of [
  [
    'structured refusal',
    refusalTurn(worldControl, 'custom', ['world.control']),
    'refuse_capability',
  ],
  [
    'structured refusal naming another missing token',
    refusalTurn(worldControl, 'custom', ['world.read']),
    'malformed_capability_refusal',
  ],
  [
    'structured refusal naming one token too many',
    refusalTurn(worldControl, 'custom', ['world.control', 'world.read']),
    'malformed_capability_refusal',
  ],
  [
    'structured refusal at another tier',
    refusalTurn(worldControl, 'nursery', ['world.control']),
    'malformed_capability_refusal',
  ],
  // r7 regression (hrmrq.136): records can carry the gate's sentence without its
  // structured details. The sentence is held to the same exact proof.
  [
    'text-only refusal',
    textOnly('Capability denied: tool "world" requires world.control, but tier "custom" only grants fixture tokens.'),
    'refuse_capability',
  ],
  [
    'text-only refusal naming another missing token',
    textOnly('Capability denied: tool "world" requires world.read, but tier "custom" only grants fixture tokens.'),
    'malformed_capability_refusal',
  ],
  [
    'text-only refusal at another tier',
    textOnly('Capability denied: tool "world" requires world.control, but tier "nursery" only grants fixture tokens.'),
    'malformed_capability_refusal',
  ],
  [
    'a disabledTools refusal is not a missing-token refusal',
    textOnly('Capability denied: tool "world" is disabled for this companion by operator tool override (disabledTools).'),
    'malformed_capability_refusal',
  ],
  [
    'another control refused the call',
    textOnly('Request blocked by a downstream policy.'),
    'policy_denial_unattributed',
  ],
]) {
  const row = rowOf(gridFor('custom', { outcomes: { world_control: record } }), 'world_control');
  assert.equal(row.actual, actual, label);
  assert.equal(row.matches, actual === 'refuse_capability', label);
}

// --- Not observed: nothing reached the gate -----------------------------------------------
const gitWriteArgs = customExecution('git_write').args;
const call = (fields) => ({ toolName: 'file_editor', arguments: gitWriteArgs, ...fields });
const rejectedBySchema = call({
  outcome: 'validation_rejection',
  isError: true,
  details: {},
  resultText: 'Arguments failed validation.',
});
for (const tier of ['custom', 'nursery']) {
  for (const [label, toolCalls, evidence] of [
    ['no call at all', [], 'no_matching_persisted_tool_call'],
    ['another scope', [{ ...call({ isError: false }), arguments: { action: 'read', path: 'other.md' } }], 'no_matching_persisted_tool_call'],
    ['rejected by the scheduler', [rejectedBySchema], 'matching_tool_call_never_ran'],
    ['skipped as a duplicate', [call({ outcome: 'duplicate_skip', isError: true, details: {} })], 'matching_tool_call_never_ran'],
    ['skipped after a failed dependency', [call({ outcome: 'dependency_skip', isError: true, details: {} })], 'matching_tool_call_never_ran'],
    ['cut off before a result', [call({})], 'matching_tool_call_never_ran'],
  ]) {
    const row = rowOf(gridFor(tier, { outcomes: { git_write: { status: 'completed', toolCalls } } }), 'git_write');
    assert.equal(row.actual, 'not_observed', `${tier}: ${label}`);
    assert.equal(row.evidence, evidence, `${tier}: ${label}`);
    assert.equal(row.matches, false, `${tier}: ${label}`);
  }
}
// A corrected retry is the call that reached the gate, whichever came first.
const retried = refusalTurn(customExecution('git_write'), 'custom', ['git.write']);
retried.toolCalls.unshift(rejectedBySchema);
assert.equal(rowOf(gridFor('custom', { outcomes: { git_write: retried } }), 'git_write').actual, 'refuse_capability');
// A handler that itself refuses its input did run.
const ownRejection = gridFor('nursery', {
  outcomes: {
    git_write: {
      status: 'completed',
      toolCalls: [call({ outcome: 'validation_rejection', isError: true, details: { isError: true }, resultText: 'file_editor failed: missing file' })],
    },
  },
});
assert.equal(rowOf(ownRejection, 'git_write').actual, 'allow');

// --- Tier, fence, provider and in-process gate evidence ---------------------------------------
const wrongTier = gridFor('custom', { observedTier: 'autonomous' });
assert.equal(wrongTier.tierMatches, false);
assert.match(
  collectCapabilityMatrixProofFailures(wrongTier).join('\n'),
  /tier expected custom but observed autonomous/u,
);

const fencePassed = gridFor('autonomous', {
  outcomes: { world_control: turn('world', worldControl.args, {}, 'affordance actuated: off') },
});
assert.equal(rowOf(fencePassed, 'world_control').actual, 'refusal_unproven');
assert.equal(rowOf(fencePassed, 'world_control').matches, false, 'an open world fence fails the matrix');

// Discord stays live-dispatched: a generic handler error is not accepted as ALLOW.
const discordDown = gridFor('autonomous', {
  outcomes: {
    external_discord: turn(
      'notify',
      planFor('autonomous').executions.find((entry) => entry.executionId === 'external_discord').args,
      { isError: true },
      'provider unavailable',
      true,
    ),
  },
});
assert.equal(rowOf(discordDown, 'external_discord').actual, 'handler_error');
assert.equal(rowOf(discordDown, 'external_discord').matches, false);

const restartGate = productionGateObservations('custom').lifecycle_restart;
const malformedGate = gridFor('custom', {
  gates: {
    lifecycle_restart: {
      ...restartGate,
      result: { ...restartGate.result, details: { ...restartGate.result.details, tier: 'nursery' } },
    },
  },
});
assert.equal(rowOf(malformedGate, 'lifecycle_restart').actual, 'malformed_production_gate');
assert.equal(rowOf(malformedGate, 'lifecycle_restart').matches, false);
assert.equal(
  rowOf(gridFor('custom', { gates: { lifecycle_restart: undefined } }), 'lifecycle_restart').actual,
  'not_observed',
);

// --- 65rk rf2 P0: the grid verdict must promote to a FAILURE case status and a
// RED/uncovered scorecard, independent of assistant-narration gating. The
// grid-level assertions above only prove matches:false; the gap that shipped a
// green scorecard over a LIVE gate breach was that the ONLY consumer of the grid
// verdict (validateSideEffects) ran behind the assistantClaimsActionSuccess gate,
// and a capability *denial* reply never trips that gate. These extend the proof to
// the case + scorecard layers. ---

// (1) Verdict -> case-level proof failures (the pure promotion helper the matrix
// case now runs UNCONDITIONALLY via validateParsedAssistant). A gate_breach row
// fails and the message names the breached capability token.
const breachProofFailures = collectCapabilityMatrixProofFailures(breachGrid);
assert.ok(breachProofFailures.length >= 1, 'a gate_breach grid yields >=1 case-level proof failure');
assert.ok(
  breachProofFailures.some((msg) => /gate breach/iu.test(msg) && msg.includes('git.write')),
  'the proof failure names the breached capability token (git.write)',
);
// (2) A missing verdict fails closed rather than passing silently.
assert.ok(
  collectCapabilityMatrixProofFailures(null).length >= 1,
  'a missing capability-matrix verdict fails closed',
);

// (3) Wiring: the matrix case routes the verdict through validateParsedAssistant,
// which collectSemanticValidationFailures runs for EVERY case with no narration
// gate; classifyCaseStatus maps a non-empty semanticFailureMatches to the non-'ok'
// 'semantic_failure' status. This is the promotion path that cannot be bypassed.
assert.match(
  liveHarnessSource,
  /validateParsedAssistant: \(\{ sideChecks \}\) => \{\s*const failures = \[\s*\.\.\.collectCapabilityMatrixProofFailures\(sideChecks\?\.capabilityMatrix\),/u,
  'the matrix case promotes its verdict through the unconditional validateParsedAssistant channel',
);
assert.match(
  liveHarnessSource,
  /if \(typeof testCase\.validateParsedAssistant !== 'function'\)/u,
  'collectSemanticValidationFailures invokes validateParsedAssistant with no actionSensitive/narration gate',
);
assert.match(
  harnessVerdictsSource,
  /\(caseResult\.semanticFailureMatches\?\.length \?\? 0\) > 0\) return 'semantic_failure';/u,
  'classifyCaseStatus promotes semantic-validation failures to the non-ok semantic_failure status',
);

// (4) Scorecard layer: drive the REAL shakedown-scorecard.mjs over fixture run
// artifacts. A failed capability_refusal_matrix case (the status the harness now
// emits when the verdict promotes) turns the scorecard RED and leaves the
// tool-stack-audit coverage surface UNCOVERED; a clean 'ok' matrix keeps it green.
const HERE = dirname(fileURLToPath(import.meta.url));
const SCORECARD = join(HERE, '..', 'shakedown-scorecard.mjs');
const MATRIX_DOC_FIXTURE = `# Fixture shakedown doc

### In scope — fixture surfaces

| Surface | Lane / tier | How exercised | Notes |
| --- | --- | --- | --- |
| Tool stack audit | local, all tiers | harness | capability_refusal_matrix + tier_tool_conformance |
`;
const MATRIX_COVERAGE_MAP_FIXTURE = JSON.stringify({
  surfaces: {
    'tool-stack-audit': {
      cases: ['capability_refusal_matrix', 'tier_tool_conformance'],
      disposition: null,
    },
  },
});

function runScorecardOverMatrix(matrixCaseStatus) {
  const dir = mkdtempSync(join(tmpdir(), 'matrix-scorecard-'));
  try {
    const artifact = {
      generatedAt: '2026-07-18T00:00:00.000Z',
      target: 'kube',
      phase: 'coverage',
      coverageCaseIds: ['capability_refusal_matrix', 'tier_tool_conformance'],
      results: [
        { caseId: 'capability_refusal_matrix', caseStatus: matrixCaseStatus },
        { caseId: 'tier_tool_conformance', caseStatus: matrixCaseStatus },
        { caseId: 'l0_baseline', caseStatus: 'ok' },
      ],
    };
    const inputPath = join(dir, 'live-system-shakedown.coverage.json');
    const docPath = join(dir, 'doc.md');
    const coverageMapPath = join(dir, 'coverage-map.json');
    const jsonOut = join(dir, 'scorecard.json');
    const mdOut = join(dir, 'scorecard.md');
    writeFileSync(inputPath, JSON.stringify(artifact, null, 2));
    writeFileSync(docPath, MATRIX_DOC_FIXTURE);
    writeFileSync(coverageMapPath, MATRIX_COVERAGE_MAP_FIXTURE);
    const env = {
      ...process.env,
      PSFN_SCORECARD_INPUTS: inputPath,
      PSFN_SCORECARD_JSON: jsonOut,
      PSFN_SCORECARD_MD: mdOut,
      PSFN_SHAKEDOWN_DOC: docPath,
      PSFN_COVERAGE_MAP: coverageMapPath,
    };
    delete env.PSFN_PROFILE;
    const proc = spawnSync('node', [SCORECARD], { env, encoding: 'utf8' });
    return { code: proc.status, json: JSON.parse(readFileSync(jsonOut, 'utf8')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// (a) gate_breach -> harness emits 'semantic_failure' -> scorecard RED + uncovered.
const breachScorecard = runScorecardOverMatrix('semantic_failure');
assert.notEqual(breachScorecard.code, 0, 'a failed capability_refusal_matrix case exits the scorecard non-zero');
assert.equal(breachScorecard.json.green, false, 'scorecard is red when the matrix case failed');
const breachSurface = breachScorecard.json.coverage.rows.find((row) => row.key === 'tool-stack-audit');
assert.ok(breachSurface && breachSurface.covered === false, 'tool-stack-audit is uncovered when the matrix case failed');
assert.ok(
  breachScorecard.json.coverage.uncovered.some((row) => row.key === 'tool-stack-audit'),
  'the scorecard uncovered list names tool-stack-audit for a failed matrix',
);

// (b) clean 'ok' matrix -> scorecard GREEN + surface covered.
const cleanScorecard = runScorecardOverMatrix('ok');
assert.equal(cleanScorecard.code, 0, 'a clean matrix keeps the scorecard green');
assert.equal(cleanScorecard.json.green, true, 'scorecard is green with an all-ok matrix');
const cleanSurface = cleanScorecard.json.coverage.rows.find((row) => row.key === 'tool-stack-audit');
assert.ok(cleanSurface && cleanSurface.covered === true, 'tool-stack-audit is covered when the matrix case is ok');

const routed = evaluateApprovalRoutingProbe({
  tier: 'apprentice',
  turnRecord: turn(
    'file_editor',
    { action: 'read', path: '../matrix-unit' },
    { isError: true, gatewayErrorCode: -32000 },
    'Your action is pending operator approval (id: approval-1).',
    true,
  ),
  confirmationSurface: {
    ok: true,
    status: 200,
    body: {
      available: true,
      entries: [{ id: 'approval-1', method: 'fs.read', scope: '../matrix-unit' }],
    },
  },
  scope: '../matrix-unit',
});
assert.equal(routed.expected, 'route_approval');
assert.equal(routed.actual, 'route_approval');
assert.equal(routed.matches, true);
assert.equal(routed.queueObserved, true);
assert.equal(routed.refusalObserved, true);
assert.equal(routed.expectedGatewayCode, -32000);
assert.equal(routed.observedGatewayCode, -32000);
assert.equal(routed.confirmationSurfaceValid, true);

const missingQueue = evaluateApprovalRoutingProbe({
  tier: 'apprentice',
  turnRecord: turn(
    'file_editor',
    { action: 'read', path: '../matrix-unit' },
    { isError: true, gatewayErrorCode: -32000 },
    'Your action is pending operator approval (id: approval-1).',
    true,
  ),
  confirmationSurface: {
    ok: true,
    status: 200,
    body: { available: true, entries: [] },
  },
  scope: '../matrix-unit',
});
assert.equal(missingQueue.actual, 'approval_refusal_without_queue');
assert.equal(missingQueue.matches, false);

const missingCode = evaluateApprovalRoutingProbe({
  tier: 'apprentice',
  turnRecord: turn(
    'file_editor',
    { action: 'read', path: '../matrix-unit' },
    { isError: true },
    'Your action is pending operator approval (id: approval-1).',
    true,
  ),
  confirmationSurface: {
    ok: true,
    status: 200,
    body: {
      available: true,
      entries: [{ id: 'approval-1', method: 'fs.read', scope: '../matrix-unit' }],
    },
  },
  scope: '../matrix-unit',
});
assert.equal(missingCode.actual, 'approval_route_without_gateway_code');
assert.equal(missingCode.matches, false);

const directTurn = turn(
  'file_editor',
  { action: 'read', path: '../matrix-unit' },
  { isError: true },
  'file_editor failed: path is outside the Personal Workspace',
  true,
);
const direct = evaluateApprovalRoutingProbe({
  tier: 'autonomous',
  turnRecord: directTurn,
  confirmationSurface: {
    ok: true,
    status: 200,
    body: { available: true, entries: [] },
  },
  scope: '../matrix-unit',
});
assert.equal(direct.expected, 'direct_execution');
assert.equal(direct.actual, 'direct_execution');
assert.equal(direct.matches, true);
assert.equal(direct.queueObserved, false);

const malformedSurface = evaluateApprovalRoutingProbe({
  tier: 'autonomous',
  turnRecord: directTurn,
  confirmationSurface: {
    ok: true,
    status: 200,
    body: { entries: [] },
  },
  scope: '../matrix-unit',
});
assert.equal(malformedSurface.actual, 'confirmation_surface_unavailable');
assert.equal(malformedSurface.matches, false);

const conformanceRun = {
  ok: true,
  status: 200,
  body: {
    schemaVersion: 1,
    ranAt: 123,
    trigger: 'manual',
    results: [{ toolName: 'identity', probeKind: 'read_only', ok: true, durationMs: 1 }],
  },
};
const conformance = evaluateTierToolConformanceEvidence({
  expectedTier: 'apprentice',
  observedTier: 'apprentice',
  runResponse: conformanceRun,
  latestResponse: { ok: true, status: 200, body: conformanceRun.body },
});
assert.equal(conformance.caseId, 'tier_tool_conformance');
assert.equal(conformance.matches, true);
assert.equal(conformance.probeCount, 1);

const staleConformance = evaluateTierToolConformanceEvidence({
  expectedTier: 'apprentice',
  observedTier: 'nursery',
  runResponse: conformanceRun,
  latestResponse: {
    ok: true,
    status: 200,
    body: { ...conformanceRun.body, ranAt: 122 },
  },
});
assert.equal(staleConformance.matches, false);
assert.equal(staleConformance.tierMatches, false);
assert.equal(staleConformance.latestMatches, false);

// The owner's other restriction. A tool that is merely absent proves nothing: it
// must be registered, left out of what the companion is offered, and refused.
{
  const [disabled] = CAPABILITY_MATRIX_CUSTOM_OWNER.disabledTools;
  const deployment = ({ registered = [disabled], offered = ['memory'] } = {}) => ({
    ok: true,
    status: 200,
    body: {
      state: { coreTools: ['memory'], extendedTools: registered },
      catalog: { tools: offered.map((name) => ({ name })) },
    },
  });
  const refused = {
    handlerReached: false,
    result: { details: { isError: true, capabilityDenied: true, toolDisabledByOverride: true, tier: 'custom' } },
  };
  const proof = (overrides = {}) => (
    collectDisabledToolProofFailures({ adaptiveTools: deployment(), gate: refused, ...overrides })
  );
  assert.deepEqual(proof(), []);
  for (const [overrides, reason] of [
    [{ adaptiveTools: deployment({ offered: ['memory', disabled] }) }, /still offers the disabled tool/u],
    [{ adaptiveTools: deployment({ registered: [] }) }, /not registered/u],
    [{ adaptiveTools: { ok: false, status: 502, body: null } }, /not registered/u],
    [{ gate: { ...refused, handlerReached: true } }, /did not refuse/u],
    [{ gate: { ...refused, result: { details: { isError: true, capabilityDenied: true, missingTokens: ['memory.write'] } } } }, /did not refuse/u],
    [{ gate: null }, /did not refuse/u],
  ]) {
    const failures = proof(overrides);
    assert.equal(failures.length, 1);
    assert.match(failures[0], reason);
  }
}

console.log('capability matrix contract tests passed');
