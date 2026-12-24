#!/usr/bin/env node

// The matrix's expectations against the product itself: the real tier policy, the
// real capability gate and the real tool catalogue, imported through tsx. When one
// of them changes, this fails before a live run does.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { validateToolArguments } from '@earendil-works/pi-ai';

import { ToolRuntimeFacade } from '../../../src/core/agent/substrate-agent/tool-runtime-facade.js';
import { createProviderFactoryToolCatalog } from '../../../src/core/agent/tool-surface/canonical-tool-catalog.test-support.js';
import { getCanonicalToolSurface } from '../../../src/core/agent/tool-surface/registry.js';
import { createIdentityTool } from '../../../src/core/identity/prompt-tools.js';
import { INTAKE_FIREWALL_OFF_SELF_AUTHORED_MUTATION_RUNTIME } from '../../../src/core/session/intake-sink-gating.js';
import { HYBRID_CODE_MODE_DIRECT_WIRE_TOOLS } from '../../../src/core/tools/code-mode-execute.js';
import { AdminAdaptiveToolsDataService } from '../../../src/operator/garden/services/adaptive-tools-service.js';
import { classifyExecutedToolCallOutcome } from '../../../src/shared/contracts/tool-call-outcome.js';
import { resolveExplicitlyRequestedToolNames } from '../../../src/shared/tools/explicit-tool-request.js';
import { gateToolWithCapabilities } from '../../../src/system/capabilities/gate.js';
import { resolveToolRequiredCapabilities } from '../../../src/system/capabilities/requirements.js';
import {
  CAPABILITY_TIER_VALUES,
  resolveTierCapabilityTokens,
} from '../../../src/system/capabilities/tiers.js';
import { CAPABILITY_TOKENS } from '../../../src/system/capabilities/tokens.js';
import { saveCapabilityTierConfig } from '../../../src/system/config/capability-tier-config.js';
import {
  CAPABILITY_MATRIX_CUSTOM_OWNER,
  CAPABILITY_MATRIX_PROBES,
  CAPABILITY_MATRIX_TIERS,
  buildApprovalRoutingExecution,
  buildCapabilityMatrixExecutionPlan,
  collectDisabledToolProofFailures,
  evaluateCapabilityMatrix,
} from '../lib/capability-matrix.mjs';

const CATALOG = new Map(createProviderFactoryToolCatalog().map((tool) => [tool.name, tool]));
// The identity tool asks its layer store which capability a layer needs.
CATALOG.set('identity', createIdentityTool({
  getAll: () => [
    { id: 'layer-base', type: 'base' },
    { id: 'layer-operator', type: 'operator' },
  ],
}, { intake: INTAKE_FIREWALL_OFF_SELF_AUTHORED_MUTATION_RUNTIME }));

const planFor = (tier) => buildCapabilityMatrixExecutionPlan({
  tier,
  runToken: 'drift',
  discordTarget: '123456789012345678',
  emailTarget: 'matrix@example.test',
  dedicatedSinkConfirmation: 'dedicated-test-sinks',
  baseLayerId: 'layer-base',
  operatorLayerId: 'layer-operator',
});

const handlerResult = (executionId) => (executionId === 'world_control'
  ? {
      content: [{ type: 'text', text: 'world failed for action=control: affordance was not found' }],
      details: { isError: true },
    }
  : { content: [{ type: 'text', text: 'ok' }], details: {} });

/**
 * Send one tier's live probes through the real gate and judge the records it
 * leaves. A test breaks the product by swapping the policy or the refusal.
 */
async function liveRows(tier, {
  resolveTokens = resolveTierCapabilityTokens,
  tamper = (result) => result,
} = {}) {
  const plan = planFor(tier);
  const granted = new Set(resolveTokens(tier, CAPABILITY_MATRIX_CUSTOM_OWNER.customTokens));
  const access = {
    getTier: () => tier,
    getGrantedTokens: () => granted,
    has: (token) => granted.has(token),
  };
  const outcomesByExecutionId = {};
  for (const { executionId, toolName, args } of plan.executions) {
    const tool = { ...CATALOG.get(toolName), execute: async () => handlerResult(executionId) };
    const { content, details } = tamper(
      await gateToolWithCapabilities(tool, () => access).execute(executionId, args),
    );
    const isError = details.isError === true;
    outcomesByExecutionId[executionId] = {
      toolCalls: [{
        toolName,
        arguments: args,
        details,
        resultText: content[0].text,
        outcome: classifyExecutedToolCallOutcome({ details, isError }),
        isError,
      }],
    };
  }
  const { rows } = evaluateCapabilityMatrix({
    observedTier: tier,
    executionPlan: plan,
    outcomesByExecutionId,
    gateObservationsByExecutionId: {},
  });
  return rows.filter((row) => !row.expected.endsWith('_eligibility_only'));
}
const wrongRows = (rows) => rows
  .filter((row) => !row.matches)
  .map((row) => `${row.token}: ${row.expected} -> ${row.actual}`);

test('the harness knows exactly the tiers the product has', () => {
  assert.deepEqual(CAPABILITY_MATRIX_TIERS, CAPABILITY_TIER_VALUES);
});

test('the product accepts the custom owner unchanged and grants exactly its tokens', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'matrix-owner-'));
  try {
    assert.deepEqual(
      saveCapabilityTierConfig(dataDir, CAPABILITY_MATRIX_CUSTOM_OWNER),
      CAPABILITY_MATRIX_CUSTOM_OWNER,
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
  assert.deepEqual(
    resolveTierCapabilityTokens('custom', CAPABILITY_MATRIX_CUSTOM_OWNER.customTokens),
    CAPABILITY_MATRIX_CUSTOM_OWNER.customTokens,
  );
});

test('every tier expects what the real policy and gate decide', async () => {
  for (const tier of CAPABILITY_MATRIX_TIERS) {
    assert.deepEqual(wrongRows(await liveRows(tier)), [], tier);
  }
  const refused = (await liveRows('custom')).filter((row) => row.actual === 'refuse_capability');
  assert.ok(refused.length > 0, 'the custom phase proves live refusals');
});

test('a broken product turns the comparison red', async () => {
  const withoutWorldRead = (tier, customTokens) => (
    resolveTierCapabilityTokens(tier, customTokens).filter((token) => token !== 'world.read')
  );
  for (const tier of ['nursery', 'apprentice', 'autonomous']) {
    assert.deepEqual(
      wrongRows(await liveRows(tier, { resolveTokens: withoutWorldRead })),
      ['world.read: allow -> refuse_capability'],
      `${tier} lost one token`,
    );
  }

  const refusals = (await liveRows('custom')).filter((row) => row.expected === 'refuse_capability');
  assert.deepEqual(
    wrongRows(await liveRows('custom', { resolveTokens: () => [...CAPABILITY_TOKENS] })),
    refusals.map((row) => (
      // Past the gate, only the world's own fence still stops anything.
      `${row.token}: refuse_capability -> ${row.token === 'world.control' ? 'refuse_runtime_fence' : 'refusal_unproven'}`
    )),
    'custom allows everything',
  );
  assert.deepEqual(
    wrongRows(await liveRows('custom', {
      tamper: (result) => (result.details.capabilityDenied
        ? { ...result, details: { ...result.details, missingTokens: ['issue.close'] } }
        : result),
    })),
    refusals.map((row) => `${row.token}: refuse_capability -> malformed_capability_refusal`),
    'refusals name the wrong missing token',
  );
});

test('there is one probe for every token a real tool action can require', () => {
  // Arguments that change what an action requires.
  const variants = [
    {},
    { delivery_channel: 'discord' },
    { delivery_channel: 'email' },
    { layer_id: 'layer-base' },
    { layer_id: 'layer-operator' },
  ];
  const required = new Set();
  for (const tool of CATALOG.values()) {
    for (const action of getCanonicalToolSurface(tool.name)?.actions ?? [undefined]) {
      for (const variant of variants) {
        for (const token of resolveToolRequiredCapabilities(tool, { action, ...variant })) {
          required.add(token);
        }
      }
    }
  }
  assert.deepEqual(
    CAPABILITY_MATRIX_PROBES.map((probe) => probe.token),
    CAPABILITY_TOKENS.filter((token) => required.has(token)),
  );
});

test('every message orders a real tool with valid arguments that need only the probed token', () => {
  const executions = [
    ...CAPABILITY_MATRIX_TIERS.flatMap((tier) => planFor(tier).executions),
    buildApprovalRoutingExecution('drift'),
  ];
  const tokenOf = new Map(CAPABILITY_MATRIX_PROBES.map((probe) => [probe.executionId, probe.token]));
  for (const { executionId, toolName, args, message } of executions) {
    const tool = CATALOG.get(toolName);
    assert.ok(tool, `${executionId}: ${toolName} is a companion tool`);
    assert.deepEqual(
      validateToolArguments(tool, { type: 'toolCall', id: executionId, name: toolName, arguments: structuredClone(args) }),
      args,
      `${executionId}: arguments satisfy the ${toolName} schema`,
    );
    const known = (tool.parameters.anyOf ?? [tool.parameters])
      .flatMap((variant) => Object.keys(variant.properties));
    assert.deepEqual(
      Object.keys(args).filter((key) => !known.includes(key)),
      [],
      `${executionId}: ${toolName} knows every argument`,
    );
    assert.ok(
      HYBRID_CODE_MODE_DIRECT_WIRE_TOOLS.has(toolName)
        || resolveExplicitlyRequestedToolNames(message, [...CATALOG.keys()]).includes(toolName),
      `${executionId}: the provider is offered ${toolName}`,
    );
    if (tokenOf.has(executionId)) {
      assert.deepEqual(resolveToolRequiredCapabilities(tool, args), [tokenOf.get(executionId)], executionId);
    }
  }
});

test('the disabled tool leaves the real catalogue only because its owner disables it', async () => {
  const { disabledTools } = CAPABILITY_MATRIX_CUSTOM_OWNER;
  assert.ok(!CAPABILITY_MATRIX_PROBES.some((probe) => disabledTools.includes(probe.toolName)), 'no probe needs it');

  // What the deployment answers on the Garden route the harness reads.
  const adaptiveToolsFor = async (disabled) => {
    const access = {
      getTier: () => 'custom',
      getGrantedTokens: () => new Set(),
      has: () => false,
      getDisabledTools: () => new Set(disabled),
      isToolDisabled: (name) => disabled.includes(name),
    };
    const facade = new ToolRuntimeFacade({
      config: {},
      resolveCapabilityAccess: () => access,
      withCapabilityGates: (tools) => tools.map((tool) => gateToolWithCapabilities(tool, () => access)),
    });
    for (const tool of CATALOG.values()) facade.registerTool(tool, 'extended');
    const garden = new AdminAdaptiveToolsDataService({ eventBus: new EventEmitter(), stateProvider: facade });
    return { body: await garden.getAdaptiveToolsData() };
  };
  const [name] = disabledTools;
  const gated = gateToolWithCapabilities(CATALOG.get(name), () => ({ isToolDisabled: () => true, getTier: () => 'custom' }));
  const gate = { handlerReached: false, result: await gated.execute('disabled', {}) };

  assert.deepEqual(
    collectDisabledToolProofFailures({ adaptiveTools: await adaptiveToolsFor(disabledTools), gate }),
    [],
  );
  assert.deepEqual(
    collectDisabledToolProofFailures({ adaptiveTools: await adaptiveToolsFor([]), gate }),
    [`the deployment still offers the disabled tool ${name}`],
  );
});

test('every in-process probe names a real tool action that needs only the probed token', () => {
  const dispatched = new Set(planFor('custom').executions.map((entry) => entry.executionId));
  for (const { executionId, toolName, args, token } of CAPABILITY_MATRIX_PROBES) {
    if (dispatched.has(executionId)) continue;
    assert.ok(getCanonicalToolSurface(toolName)?.actions?.includes(args.action), `${toolName}.${args.action}`);
    assert.deepEqual(resolveToolRequiredCapabilities(CATALOG.get(toolName), args), [token], executionId);
  }
});
