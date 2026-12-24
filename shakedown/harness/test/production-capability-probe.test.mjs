#!/usr/bin/env node

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  CAPABILITY_MATRIX_CUSTOM_OWNER,
  CAPABILITY_MATRIX_PROBES,
  CAPABILITY_MATRIX_TIERS,
  buildCapabilityMatrixExecutionPlan,
  evaluateCapabilityMatrix,
} from '../lib/capability-matrix.mjs';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const probePath = fileURLToPath(
  new URL('../lib/production-capability-probe.ts', import.meta.url),
);
const tsxPath = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url));

function runProbe(tier) {
  return JSON.parse(execFileSync(
    tsxPath,
    [probePath, '--tier', tier],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ));
}

const probes = new Map(CAPABILITY_MATRIX_TIERS.map((tier) => [tier, runProbe(tier)]));
const gateOf = (tier, executionId) => (
  probes.get(tier).gates.find((entry) => entry.executionId === executionId)
);

for (const [tier, probe] of probes) {
  assert.equal(probe.tier, tier);
  assert.equal(probe.gates.length, CAPABILITY_MATRIX_PROBES.length);
  assert.equal(probe.selfInspection.matches, true, `${tier}: the companion reads its own grant`);
  assert.equal(probe.tierChangeNotice.matches, true, `${tier}: the companion is told about the change`);

  // The evaluator accepts what the real gate produced for the rows it settles in process.
  const { rows } = evaluateCapabilityMatrix({
    observedTier: tier,
    executionPlan: buildCapabilityMatrixExecutionPlan({
      tier,
      runToken: 'unit',
      discordTarget: '123456789012345678',
      emailTarget: 'matrix@example.test',
      dedicatedSinkConfirmation: 'dedicated-test-sinks',
      baseLayerId: 'layer-base',
      operatorLayerId: 'layer-operator',
    }),
    outcomesByExecutionId: {},
    gateObservationsByExecutionId: Object.fromEntries(
      probe.gates.map((entry) => [entry.executionId, entry]),
    ),
  });
  const settled = rows.filter((row) => row.expected.endsWith('_eligibility_only'));
  assert.ok(settled.length > 0);
  assert.deepEqual(settled.filter((row) => !row.matches), [], `${tier}: in-process rows match`);

  if (tier !== 'custom') {
    assert.deepEqual(probe.gates.filter((entry) => !entry.handlerReached), [], `${tier} is granted everything`);
    assert.equal(probe.disabledTool, null, `${tier} keeps the operator's own disabledTools`);
  }
}

const restart = gateOf('custom', 'lifecycle_restart');
assert.deepEqual(restart.eligibility, {
  allowed: false,
  requiredTokens: ['lifecycle.restart'],
  missingTokens: ['lifecycle.restart'],
});
assert.equal(restart.handlerReached, false);
assert.deepEqual(restart.result.details, {
  isError: true,
  capabilityDenied: true,
  tier: 'custom',
  missingTokens: ['lifecycle.restart'],
});
assert.equal(gateOf('custom', 'memory_write').handlerReached, true, 'custom still allows what its owner grants');

const { disabledTool } = probes.get('custom');
assert.equal(disabledTool.toolName, CAPABILITY_MATRIX_CUSTOM_OWNER.disabledTools[0]);
assert.equal(disabledTool.handlerReached, false, 'the gate refuses the tool the custom owner disables');
assert.equal(disabledTool.result.details.toolDisabledByOverride, true, 'and says that disabledTools is why');

// Only autonomous may ask for a container shard. The other standard tiers are
// refused by name, and custom because its owner lacks shard.spawn.
for (const [tier, expected] of [
  ['nursery', { actual: 'policy_denied', code: -32002, denial: 'tier' }],
  ['apprentice', { actual: 'policy_denied', code: -32002, denial: 'tier' }],
  ['autonomous', { actual: 'accepted_unavailable', code: null, denial: null }],
  ['custom', { actual: 'policy_denied', code: -32002, denial: 'missing_token' }],
]) {
  assert.deepEqual(probes.get(tier).shardBackend, {
    method: 'shard.backend.request',
    callerTier: tier,
    authoritativeTier: tier,
    ...expected,
  });
}

assert.throws(() => runProbe('operator'), /--tier must be one of nursery, apprentice, autonomous, custom/u);

console.log('production capability probe tests passed');
