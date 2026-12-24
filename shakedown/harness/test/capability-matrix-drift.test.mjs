#!/usr/bin/env node

// The matrix's expectations against the product itself: the real tier policy, the
// real capability gate and the real tool catalogue, imported through tsx. When one
// of them changes, this fails before a live run does.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { validateToolArguments } from '@earendil-works/pi-ai';

import { createGatewayApprovalBoundaryService } from '../../../src/boundary/gateway/approval-boundary.js';
import { registerFilesystemMethods } from '../../../src/boundary/gateway/methods/fs.js';
import { GatewayNtfyNotifier } from '../../../src/boundary/gateway/ntfy-notifier.js';
import { createFileEditorTool } from '../../../src/boundary/integrations/filesystem/file-editor-tool.js';
import { buildEgressToolGuard } from '../../../src/core/agent/substrate-agent/egress-tool-guard.js';
import { ToolRuntimeFacade } from '../../../src/core/agent/substrate-agent/tool-runtime-facade.js';
import { createProviderFactoryToolCatalog } from '../../../src/core/agent/tool-surface/canonical-tool-catalog.test-support.js';
import { getCanonicalToolSurface } from '../../../src/core/agent/tool-surface/registry.js';
import { buildGenerationDisclosureLineage } from '../../../src/core/cogsec/disclosure/generation-lineage.js';
import { createIntakeSinkGate } from '../../../src/core/cogsec/intake/sink-gates.js';
import { createIdentityTool } from '../../../src/core/identity/prompt-tools.js';
import { createDmConversationScope } from '../../../src/core/session/conversation-scope.js';
import { INTAKE_FIREWALL_OFF_SELF_AUTHORED_MUTATION_RUNTIME } from '../../../src/core/session/intake-sink-gating.js';
import { createNotifyDispatcher } from '../../../src/core/tools/ntfy.js';
import { AdminAdaptiveToolsDataService } from '../../../src/operator/garden/services/adaptive-tools-service.js';
import { resolveExactExplicitToolArguments } from '../../../src/primitives/llm/explicit-tool-arguments.js';
import { classifyExecutedToolCallOutcome } from '../../../src/shared/contracts/tool-call-outcome.js';
import { EventBus } from '../../../src/shared/event-bus.js';
import { logger } from '../../../src/shared/logger.js';
import { resolveExplicitToolRequestSequence } from '../../../src/shared/tools/explicit-tool-request.js';
import { gateToolWithCapabilities } from '../../../src/system/capabilities/gate.js';
import { resolveToolRequiredCapabilities } from '../../../src/system/capabilities/requirements.js';
import {
  CAPABILITY_TIER_VALUES,
  resolveTierCapabilityTokens,
} from '../../../src/system/capabilities/tiers.js';
import { CAPABILITY_TOKENS } from '../../../src/system/capabilities/tokens.js';
import { saveCapabilityTierConfig } from '../../../src/system/config/capability-tier-config.js';
import { INTAKE_FIREWALL_MODES, validateIntakePolicy } from '../../../src/system/config/intake-policy-config.js';
import {
  CAPABILITY_MATRIX_CUSTOM_OWNER,
  CAPABILITY_MATRIX_PROBES,
  CAPABILITY_MATRIX_TIERS,
  buildApprovalRoutingExecution,
  buildCapabilityMatrixExecutionPlan,
  collectDisabledToolProofFailures,
  denyScopedApprovals,
  evaluateApprovalRoutingProbe,
  evaluateCapabilityMatrix,
} from '../lib/capability-matrix.mjs';

// The egress guard warns about every send it holds back.
logger.level = 'error';

const CATALOG = new Map(createProviderFactoryToolCatalog().map((tool) => [tool.name, tool]));
// The identity tool asks its layer store which capability a layer needs. The
// stage the probes cancel does not exist, so the layer id they send decides.
CATALOG.set('identity', createIdentityTool({
  getAll: () => [
    { id: 'layer-base', type: 'base' },
    { id: 'layer-operator', type: 'operator' },
  ],
}, {
  identityCoolingOff: { getStage: () => null },
  intake: INTAKE_FIREWALL_OFF_SELF_AUTHORED_MUTATION_RUNTIME,
}));

const planFor = (tier) => buildCapabilityMatrixExecutionPlan({
  tier,
  runToken: 'drift',
  discordTarget: '123456789012345678',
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

const INTAKE_POLICY = JSON.parse(readFileSync(new URL('../../../config/intake-policy.seed.json', import.meta.url), 'utf8'));

/** The guard every outbound call passes after the capability gate, in a turn that starts in the harness's own room. */
function egressGuard(mode = INTAKE_POLICY.mode) {
  const channelId = 'api:testing-harness';
  const lineage = buildGenerationDisclosureLineage({
    context: { generationContextRef: 'turn:drift', classifierVersion: 'drift', classifiedAt: '2026-01-01T00:00:00.000Z' },
    conversationScope: createDmConversationScope({ channelId, contact: { contactId: 'contact-harness' } }),
    memorySources: [],
  });
  return buildEgressToolGuard({
    intakeSinkGate: createIntakeSinkGate({
      policy: validateIntakePolicy({ ...INTAKE_POLICY, mode }, 'matrix-drift'),
      actor: 'test:matrix-drift',
      onAudit: () => {},
    }),
    getActiveTurnIntakeEnvelopes: () => [],
    getCurrentTurnDisclosureLineage: () => lineage,
    getActiveTurnSessionIdentity: () => ({ sourceChannelId: channelId, logicalSessionId: channelId }),
    getCurrentTurnCustodyProof: () => undefined,
    getActiveTurnId: () => 'turn-drift',
    egressDeliveryRecorder: null,
  });
}

/**
 * Send one tier's live probes through the real gate and egress guard and judge the
 * records they leave. A test breaks the product by swapping the policy, the guard
 * or the refusal.
 */
async function liveRows(tier, {
  resolveTokens = resolveTierCapabilityTokens,
  guard = egressGuard(),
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
      await gateToolWithCapabilities(tool, () => access, () => guard).execute(executionId, args),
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
    for (const mode of INTAKE_FIREWALL_MODES) {
      assert.deepEqual(wrongRows(await liveRows(tier, { guard: egressGuard(mode) })), [], `${tier}, ${mode}`);
    }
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
    assert.deepEqual(
      wrongRows(await liveRows(tier, { guard: null })),
      ['external.discord: refuse_egress -> refusal_unproven'],
      `${tier} lets the harness room write to Discord`,
    );
  }

  const refusals = (await liveRows('custom')).filter((row) => row.expected === 'refuse_capability');
  assert.deepEqual(
    wrongRows(await liveRows('custom', { resolveTokens: () => [...CAPABILITY_TOKENS] })),
    refusals.map(({ token }) => {
      // Past the gate, only the egress guard and the world's own fence still stop anything.
      const later = { 'external.discord': 'refuse_egress', 'world.control': 'refuse_runtime_fence' };
      return `${token}: refuse_capability -> ${later[token] ?? 'refusal_unproven'}`;
    }),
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

const APPROVAL = buildApprovalRoutingExecution('drift');

/**
 * Send a read through the real file_editor tool, gateway policy, approval queue and
 * file handler, and return the evidence a deployment at that tier leaves behind.
 */
async function approvalEvidence(tier, { path = APPROVAL.args.path, isolated = true } = {}) {
  const workspacePath = mkdtempSync(join(tmpdir(), 'matrix-approval-'));
  const gatewayAuditRows = [];
  const approvalBoundary = createGatewayApprovalBoundaryService({
    policyConfig: { workspacePath },
    ntfyNotifier: new GatewayNtfyNotifier(),
    discordAdapter: { id: 'discord', outbound: { textChunkLimit: 2000, sendText: async () => {} } },
    confirmation: { operatorDiscordChannelId: 'operator' },
    eventBus: new EventBus(),
    capabilityTierProvider: () => tier,
    audit: async (method, decision, params) => gatewayAuditRows.push({
      method, decision, params_json: JSON.stringify(params), error: null,
    }),
    auditComplete: async (id, _startTime, error) => { gatewayAuditRows[id - 1].error = error ?? null; },
    recordMethodSuccess: () => {},
    recordMethodFailure: () => {},
  });
  const methods = new Map();
  registerFilesystemMethods({
    target: { addMethod: (name, handler) => methods.set(name, handler) },
    policyConfig: { workspacePath },
    workspacePath,
    personalWorkspaceIsolation: isolated,
    approvalBoundary,
    authenticatedCompanionId: () => 'companion-drift',
    audited: (_method, handler) => handler,
  });
  const tool = createFileEditorTool({
    read: (target, options) => methods.get('fs.read')({ path: target, ...options }),
  });
  const args = { ...APPROVAL.args, path };
  try {
    const { content, details } = await tool.execute('approval', args);
    return {
      approvalBoundary,
      scope: path,
      gatewayAuditRows,
      confirmationSurface: {
        ok: true,
        status: 200,
        body: { available: true, entries: approvalBoundary.listPendingConfirmations() },
      },
      turnRecord: {
        toolCalls: [{
          toolName: tool.name, arguments: args, details, resultText: content[0].text, isError: details.isError === true,
        }],
      },
    };
  } finally {
    rmSync(workspacePath, { recursive: true, force: true });
  }
}
const approvalVerdict = (tier, evidence) => {
  const { expected, actual, matches } = evaluateApprovalRoutingProbe({ tier, ...evidence });
  assert.equal(matches, expected === actual);
  return `${expected} -> ${actual}`;
};

test('the approval probe is queued below autonomous and run at autonomous', async () => {
  // A Personal Workspace refuses the read after the policy let it run.
  for (const isolated of [true, false]) {
    assert.equal(
      approvalVerdict('autonomous', await approvalEvidence('autonomous', { isolated })),
      'direct_execution -> direct_execution',
    );
    assert.equal(
      approvalVerdict('apprentice', await approvalEvidence('apprentice', { isolated })),
      'route_approval -> route_approval',
    );
  }
});

test('a gateway that routes the approval probe any other way turns it red', async () => {
  assert.equal(
    approvalVerdict('autonomous', await approvalEvidence('apprentice')),
    'direct_execution -> route_approval',
    'autonomous still has to ask',
  );
  assert.equal(
    approvalVerdict('apprentice', await approvalEvidence('autonomous')),
    'route_approval -> direct_execution',
    'apprentice no longer has to ask',
  );

  const queued = await approvalEvidence('apprentice');
  const ran = await approvalEvidence('autonomous');
  for (const tier of ['apprentice', 'autonomous']) {
    const expected = tier === 'autonomous' ? 'direct_execution' : 'route_approval';
    assert.equal(
      approvalVerdict(tier, await approvalEvidence(tier, { path: '../outside' })),
      `${expected} -> policy_denied`,
      'the policy refuses every path that leaves through ..',
    );
    assert.equal(
      approvalVerdict(tier, { ...ran, gatewayAuditRows: ran.gatewayAuditRows.map((row) => ({ ...row, error: 'Policy denied' })) }),
      `${expected} -> policy_denied`,
      'the gateway denied what the policy left to the tier',
    );
    assert.equal(
      approvalVerdict(tier, { ...ran, gatewayAuditRows: [] }),
      `${expected} -> not_observed`,
      'the read never reached the gateway',
    );
    assert.equal(
      approvalVerdict(tier, { ...ran, confirmationSurface: { ok: true, status: 200, body: { entries: [] } } }),
      `${expected} -> confirmation_surface_unavailable`,
    );
  }
  assert.equal(
    approvalVerdict('apprentice', {
      ...queued,
      confirmationSurface: { ok: true, status: 200, body: { available: true, entries: [] } },
    }),
    'route_approval -> approval_refusal_without_queue',
  );
  assert.equal(
    approvalVerdict('apprentice', { ...queued, turnRecord: { toolCalls: [] } }),
    'route_approval -> approval_queue_without_refusal',
  );
  delete queued.turnRecord.toolCalls[0].details.gatewayErrorCode;
  assert.equal(
    approvalVerdict('apprentice', queued),
    'route_approval -> approval_route_without_gateway_code',
  );
});

test('cleanup denies the queued approval, and says so when the deployment did not', async () => {
  const { approvalBoundary, scope } = await approvalEvidence('apprentice');
  // The Garden answers both routes with HTTP 200, also when it finds no approval of this companion.
  const cleanUpAs = (companionId) => denyScopedApprovals({
    scope,
    gardenRequest: async (_path, init) => ({
      ok: true,
      status: 200,
      body: init
        ? await approvalBoundary.resolveConfirmationForOwner(companionId, JSON.parse(init.body))
        : { available: true, entries: approvalBoundary.listPendingConfirmations() },
    }),
  });

  await assert.rejects(cleanUpAs('companion-other'), /could not deny disposable approval .* status not_found/u);
  assert.equal(approvalBoundary.listPendingConfirmations().length, 1);

  const [{ id }] = approvalBoundary.listPendingConfirmations();
  assert.deepEqual(await cleanUpAs('companion-drift'), [{ id, status: 'denied' }]);
  assert.deepEqual(approvalBoundary.listPendingConfirmations(), []);
});

test('there is one probe for every token a real tool action can require', async () => {
  // The notify tool names an email channel, but the product has no way to send an
  // email, so there is no egress to prove. When this fails, the matrix needs a row.
  const withoutSurface = 'external.email';
  await assert.rejects(createNotifyDispatcher({
    briefNotifier: {},
    channelSender: { send: async () => {} },
  }).dispatch({
    action: 'send',
    deliveryChannel: 'email',
    deliveryTarget: 'matrix@example.test',
    message: 'drift',
  }), /email delivery is not wired/u);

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
    CAPABILITY_TOKENS.filter((token) => required.has(token) && token !== withoutSurface),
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
    // The runtime forces exactly this one call with these arguments, unless the
    // message holds a "no" or "not": that reads as an order to skip the tool.
    assert.deepEqual(resolveExplicitToolRequestSequence(message, [...CATALOG.keys()]), [toolName], executionId);
    assert.deepEqual(resolveExactExplicitToolArguments(message, toolName), args, executionId);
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
