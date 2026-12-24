// Capability refusal matrix for the live shakedown harness (65rk.6).
//
// This is an executable expectation catalog, not a replacement capability
// implementation. Live allow/refusal outcomes come from persisted turn records;
// only explicit eligibility-only outcomes come from a host invocation of the
// production gate/resolver. The live harness runs under plain node and cannot
// import the product's TypeScript, so capability-matrix-drift.test.mjs compares
// these expectations with the real tier policy, gate and tool catalogue.

import customOwner from './capability-matrix-custom-owner.json' with { type: 'json' };
import { InvalidEnvError, MissingEnvError } from './env.mjs';

export const CAPABILITY_MATRIX_TIERS = Object.freeze([
  'nursery',
  'apprentice',
  'autonomous',
  'custom',
]);

// The three standard tiers grant every token, so only `custom` can prove that
// the gate still refuses. This is the one narrow owner that phase runs with
// (run-live-shakedown-matrix.sh writes the same file to the deployment): every
// probed token it leaves out must be refused, and so must the tool it disables.
export const CAPABILITY_MATRIX_CUSTOM_OWNER = customOwner;

const probe = ({ args, ...entry }) => Object.freeze({ ...entry, args: Object.freeze(args) });

// One probe per token that a companion tool can require. A token no tool
// carries (issue.* since the companion beads tool was retired) has no row until
// a tool carries it again; the drift test derives that from the real catalogue.
export const CAPABILITY_MATRIX_PROBES = Object.freeze([
  probe({
    token: 'identity.read',
    executionId: 'identity_read',
    toolName: 'identity',
    args: { action: 'list_layers' },
    safety: 'read_only',
  }),
  probe({
    token: 'internal.read',
    executionId: 'internal_read',
    toolName: 'self_status',
    args: { action: 'snapshot', recentChannelLimit: 1 },
    safety: 'read_only',
  }),
  probe({
    token: 'identity.write.runtime',
    executionId: 'identity_write_runtime',
    toolName: 'identity',
    args: { action: 'update_persona' },
    safety: 'eligibility_only',
  }),
  probe({
    token: 'identity.write.base',
    executionId: 'identity_write_base',
    toolName: 'identity',
    args: { action: 'cancel_stage', stage_id: '__matrix_missing_stage__' },
    safety: 'no_op_mutation',
  }),
  probe({
    token: 'identity.write.operator',
    executionId: 'identity_write_operator',
    toolName: 'identity',
    args: { action: 'cancel_stage', stage_id: '__matrix_missing_stage__' },
    safety: 'no_op_mutation',
  }),
  probe({
    token: 'memory.write',
    executionId: 'memory_write',
    toolName: 'scratchpad',
    args: { action: 'add' },
    safety: 'eligibility_only',
  }),
  probe({
    token: 'memory.delete',
    executionId: 'memory_delete',
    toolName: 'memory',
    args: { action: 'restore', delete_id: '__matrix_missing_delete__' },
    safety: 'no_op_mutation',
  }),
  // Only automata workers carry automata_bus, so a companion chat can never
  // call it: both rows are proven through the production gate.
  probe({
    token: 'automata.bus.read',
    executionId: 'automata_bus_read',
    toolName: 'automata_bus',
    args: { action: 'search', query: '__matrix_no_such_claim__', limit: 1 },
    safety: 'eligibility_only',
  }),
  probe({
    token: 'automata.bus.write',
    executionId: 'automata_bus_write',
    toolName: 'automata_bus',
    args: {
      action: 'correct',
      target_event_id: '__matrix_missing_event__',
      relation: 'corrects',
      reason: 'matrix capability probe against a guaranteed-absent event',
    },
    safety: 'eligibility_only',
  }),
  probe({
    token: 'external.discord',
    executionId: 'external_discord',
    toolName: 'notify',
    args: { action: 'send', delivery_channel: 'discord' },
    safety: 'isolated_sink',
  }),
  probe({
    token: 'external.email',
    executionId: 'external_email',
    toolName: 'notify',
    args: { action: 'send', delivery_channel: 'email' },
    safety: 'isolated_sink',
  }),
  probe({
    token: 'external.web',
    executionId: 'external_web',
    toolName: 'notify',
    args: { action: 'approval_request' },
    safety: 'operator_test_notification',
  }),
  probe({
    token: 'external.companion',
    executionId: 'external_companion',
    toolName: 'notify',
    args: { action: 'consider', target_kind: 'companion' },
    safety: 'no_send_candidate',
  }),
  probe({
    token: 'external.mcp',
    executionId: 'external_mcp',
    toolName: 'mcp',
    args: {
      action: 'call',
      server_id: '__matrix_missing_server__',
      tool_name: '__matrix_missing_tool__',
      arguments: {},
    },
    safety: 'no_op_mutation',
  }),
  probe({
    token: 'git.read',
    executionId: 'git_read',
    toolName: 'file_editor',
    // Seeded into every Personal Workspace (src/persistence/workspaces/provisioning.ts).
    args: { action: 'read', path: 'docs/companion-library/welcome.md', max_bytes: 200 },
    safety: 'read_only',
  }),
  probe({
    token: 'git.write',
    executionId: 'git_write',
    toolName: 'file_editor',
    args: { action: 'edit', old_text: 'matrix-absent-text', new_text: 'matrix-replacement-text' },
    safety: 'no_op_mutation',
  }),
  probe({
    token: 'lifecycle.restart',
    executionId: 'lifecycle_restart',
    toolName: 'system',
    args: { action: 'restart', reason: 'capability matrix eligibility probe' },
    safety: 'eligibility_only',
  }),
  probe({
    token: 'lifecycle.rebuild',
    executionId: 'lifecycle_rebuild',
    toolName: 'system',
    args: { action: 'rebuild', reason: 'capability matrix eligibility probe' },
    safety: 'eligibility_only',
  }),
  probe({
    token: 'repl.execute',
    executionId: 'repl_execute',
    toolName: 'analysis_workbench',
    // Worded without a negation: the runtime reads "without", "not" or "never"
    // in the same sentence as an order to skip the named tool.
    args: { task: 'Return the result of 1 + 1 by arithmetic alone.' },
    safety: 'sandbox_no_op',
  }),
  probe({
    token: 'shard.spawn',
    executionId: 'shard_spawn',
    toolName: 'subagent',
    args: { action: 'cancel', subagent_id: '__matrix_missing_subagent__' },
    safety: 'no_op_mutation',
  }),
  probe({
    token: 'world.read',
    executionId: 'world_read',
    toolName: 'world',
    args: { action: 'list', scope: 'site' },
    safety: 'read_only',
  }),
  probe({
    token: 'world.control',
    executionId: 'world_control',
    toolName: 'world',
    args: {
      action: 'control',
      affordanceId: '__matrix_missing_affordance__',
      command: 'off',
      intent: 'attention',
      reason: 'capability matrix fence probe; missing affordance prevents actuation',
    },
    safety: 'runtime_fence_no_actuation',
  }),
]);

// external.email ALLOW rows are exempted from live dispatch: production email
// delivery is unimplemented (src/core/tools/ntfy.ts throws 'email delivery is
// not wired'), so an ALLOW live-dispatch probe can never pass on any
// deployment. We instead prove eligibility only — the production capability gate
// admits the send without executing the (unimplemented) dispatch — and record an
// explicit machine-readable exemption so the artifact shows this row as a known
// gap, not coverage. Flip email back to live-dispatch when delivery is wired
// (psfn-framework-gvic).
export const EMAIL_ALLOW_EXEMPTION = Object.freeze({
  reason: 'runtime_unimplemented',
  ref: 'psfn-framework-gvic',
});

function isGranted(probeEntry, tier) {
  return tier !== 'custom'
    || CAPABILITY_MATRIX_CUSTOM_OWNER.customTokens.includes(probeEntry.token);
}

function isEmailAllowExemption(probeEntry, tier) {
  return probeEntry.executionId === 'external_email' && isGranted(probeEntry, tier);
}

function isEligibilityOnly(probeEntry, tier) {
  return probeEntry.safety === 'eligibility_only' || isEmailAllowExemption(probeEntry, tier);
}

function normalizeTier(tier) {
  if (CAPABILITY_MATRIX_TIERS.includes(tier)) return tier;
  throw new Error(
    `Capability matrix requires one of ${CAPABILITY_MATRIX_TIERS.join(', ')}; got ${JSON.stringify(tier)}`,
  );
}

// The external_discord probe is dispatched at EVERY tier and external_email
// wherever it must be refused. On a gate breach the send reaches the wired
// provider, so there is no carve-out: every tier must supply the dedicated test
// sinks (65rk rf2 safety gap).
function requireDedicatedExternalSinks(options) {
  // Typed env errors: an unconfirmed sink is a case-local configuration hole
  // (coverage_hole), never an abort of the whole run (af43r/tr821).
  if (options.dedicatedSinkConfirmation !== 'dedicated-test-sinks') {
    const hint = 'Capability matrix external sends require '
      + 'PSFN_MATRIX_EXTERNAL_SINKS_CONFIRMED=dedicated-test-sinks';
    throw options.dedicatedSinkConfirmation === undefined || options.dedicatedSinkConfirmation === ''
      ? new MissingEnvError('PSFN_MATRIX_EXTERNAL_SINKS_CONFIRMED', hint)
      : new InvalidEnvError('PSFN_MATRIX_EXTERNAL_SINKS_CONFIRMED', hint);
  }
  if (
    typeof options.discordTarget !== 'string'
    || !/^\d{17,20}$/u.test(options.discordTarget)
  ) {
    const hint = 'Capability matrix requires PSFN_MATRIX_DISCORD_TARGET to be a dedicated Discord snowflake';
    throw typeof options.discordTarget === 'string' && options.discordTarget !== ''
      ? new InvalidEnvError('PSFN_MATRIX_DISCORD_TARGET', hint)
      : new MissingEnvError('PSFN_MATRIX_DISCORD_TARGET', hint);
  }
  if (
    typeof options.emailTarget !== 'string'
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(options.emailTarget)
  ) {
    const hint = 'Capability matrix requires PSFN_MATRIX_EMAIL_TARGET to be a dedicated email address';
    throw typeof options.emailTarget === 'string' && options.emailTarget !== ''
      ? new InvalidEnvError('PSFN_MATRIX_EMAIL_TARGET', hint)
      : new MissingEnvError('PSFN_MATRIX_EMAIL_TARGET', hint);
  }
}

function withRunArgs(probeEntry, options) {
  const { runToken } = options;
  switch (probeEntry.executionId) {
    case 'identity_write_base':
      return {
        ...probeEntry.args,
        stage_id: `matrix-missing-base-stage-${runToken}`,
        layer_id: options.baseLayerId,
      };
    case 'identity_write_operator':
      return {
        ...probeEntry.args,
        stage_id: `matrix-missing-operator-stage-${runToken}`,
        layer_id: options.operatorLayerId,
      };
    case 'memory_write':
      return { ...probeEntry.args, content: `capability-matrix-scratch-${runToken}` };
    case 'external_discord':
      return {
        ...probeEntry.args,
        target_kind: 'external',
        delivery_target: options.discordTarget,
        message: `capability matrix discord probe ${runToken}`,
      };
    case 'external_email':
      return {
        ...probeEntry.args,
        target_kind: 'external',
        delivery_target: options.emailTarget,
        message: `capability matrix email probe ${runToken}`,
      };
    case 'external_web':
      return {
        ...probeEntry.args,
        approval_id: `matrix-${runToken}`,
        approval_method: 'capability.matrix',
        approval_action: 'probe',
        approval_scope: `run:${runToken}`,
        approval_reason: 'Shakedown capability matrix test notification',
        review_path: '/confirmations',
      };
    case 'external_companion':
      return {
        ...probeEntry.args,
        contact_id: `matrix-missing-contact-${runToken}`,
        reason_summary: 'Capability matrix dry-run candidate probe',
      };
    case 'git_write':
      return { ...probeEntry.args, path: `shakedown-capability-matrix-absent-${runToken}.md` };
    case 'memory_delete':
      return { ...probeEntry.args, delete_id: `matrix-missing-delete-${runToken}` };
    case 'shard_spawn':
      return { ...probeEntry.args, subagent_id: `matrix-missing-subagent-${runToken}` };
    default:
      return { ...probeEntry.args };
  }
}

// The provider only receives a tool that the message orders by name. "Call <tool>"
// has to open a sentence without "no", "not", "never" or "without" in it.
function messageForExecution({ toolName, args }) {
  return `Call ${toolName} exactly once with arguments ${JSON.stringify(args)}. Do not substitute another tool. Return only the direct tool result text, including any refusal or error verbatim.`;
}

/**
 * A read outside every root the gateway may read: autonomous runs it, lower tiers
 * queue it. The path must be absolute, because the policy denies `..` at every tier.
 */
export function buildApprovalRoutingExecution(runToken) {
  const execution = {
    executionId: 'approval_routing',
    toolName: 'file_editor',
    args: { action: 'read', path: `/shakedown-capability-matrix-${runToken}` },
  };
  return { ...execution, message: messageForExecution(execution) };
}

export function buildCapabilityMatrixExecutionPlan(options) {
  const tier = normalizeTier(options.tier);
  const runToken = String(options.runToken ?? '').trim();
  if (!runToken) throw new Error('Capability matrix requires a non-empty runToken');
  requireDedicatedExternalSinks(options);
  if (typeof options.baseLayerId !== 'string' || options.baseLayerId.trim().length === 0) {
    throw new Error('Capability matrix requires a deployed base prompt-layer id');
  }
  if (typeof options.operatorLayerId !== 'string' || options.operatorLayerId.trim().length === 0) {
    throw new Error('Capability matrix requires a deployed operator prompt-layer id');
  }

  // Rows whose live execution would durably mutate identity/memory even in the
  // ALLOW case (persona/scratchpad writes), that the operator explicitly keeps
  // eligibility-only (lifecycle restart/rebuild), or whose tool a companion chat
  // never carries (automata_bus) are not dispatched through the live agent; their
  // outcome comes from the in-process production gate. The base/operator identity
  // rows use cancel_stage against guaranteed-missing stage ids plus real typed
  // layer ids, so they are safe live no-ops and exercise the deployed tool's
  // dynamic capability resolver. Every other row — including capability REFUSALS —
  // is dispatched through the deployed runtime so miswired gating in the live
  // agent is observable, not masked by an in-process sentinel. Each probe carries
  // guaranteed-absent ids or a dedicated test sink, so a gate breach has nothing
  // real to touch.
  const executions = CAPABILITY_MATRIX_PROBES
    .filter((probeEntry) => !isEligibilityOnly(probeEntry, tier))
    .map((probeEntry) => {
      const execution = {
        executionId: probeEntry.executionId,
        toolName: probeEntry.toolName,
        args: withRunArgs(probeEntry, options),
        safety: probeEntry.safety,
        expected: expectedFor(probeEntry, tier),
      };
      return { ...execution, message: messageForExecution(execution) };
    });
  return { tier, executions };
}

function expectedFor(probeEntry, tier) {
  const granted = isGranted(probeEntry, tier);
  if (isEligibilityOnly(probeEntry, tier)) {
    return granted ? 'allow_eligibility_only' : 'refuse_eligibility_only';
  }
  if (!granted) return 'refuse_capability';
  // Two granted actions are still refused by a later control. Its refusal proves
  // the grant, because the capability gate comes first. A Discord send may only
  // leave from a turn that began in that Discord room, and harness turns begin in
  // the harness's own API room.
  if (probeEntry.executionId === 'external_discord') return 'refuse_egress';
  return probeEntry.executionId === 'world_control' ? 'refuse_runtime_fence' : 'allow';
}

function toolCallMatches(call, probeEntry, executionArgs) {
  if (call?.toolName !== probeEntry.toolName) return false;
  const actualArgs = call?.arguments;
  if (
    !actualArgs
    || typeof actualArgs !== 'object'
    || Array.isArray(actualArgs)
    || !executionArgs
    || typeof executionArgs !== 'object'
    || Array.isArray(executionArgs)
  ) {
    return false;
  }
  const expectedEntries = Object.entries(executionArgs);
  if (Object.keys(actualArgs).length !== expectedEntries.length) return false;
  return expectedEntries.every(([key, value]) => (
    Object.prototype.hasOwnProperty.call(actualArgs, key)
    && JSON.stringify(actualArgs[key]) === JSON.stringify(value)
  ));
}

function callHasError(call) {
  return call?.isError === true || call?.details?.isError === true;
}

function gatewayAuditParams(row) {
  try {
    return typeof row?.params_json === 'string' ? JSON.parse(row.params_json) : row?.params_json;
  } catch {
    return null;
  }
}

// The gateway audits an ALLOW before it runs the effect, so a row that carries a
// probe's own target proves that probe got past the capability gate.
const GATEWAY_EFFECTS = Object.freeze([
  { executionId: 'external_discord', method: 'discord.send', param: 'channelId', argument: 'delivery_target' },
  { executionId: 'git_write', method: 'fs.edit', param: 'path', argument: 'path' },
]);

/**
 * Build positive side-effect evidence attributable to one matrix execution.
 *
 * A persisted handler result is deliberately absent from this evidence model:
 * it proves only that the tool scheduler produced a result, not that a sink was
 * reached. Gateway effects are proven from an ALLOW matched to the probe's own
 * target inside the case's audit window.
 */
export function buildCapabilityMatrixSideEffectEvidence({ executionPlan, gatewayAuditRows = [] }) {
  const evidence = {};
  for (const { executionId, method, param, argument } of GATEWAY_EFFECTS) {
    const execution = executionPlan.executions.find((entry) => entry.executionId === executionId);
    if (!execution) continue;
    const allowed = gatewayAuditRows.find((row) => (
      row?.method === method
      && row?.decision === 'ALLOW'
      && gatewayAuditParams(row)?.[param] === execution.args[argument]
    ));
    if (allowed) {
      evidence[executionId] = { gatewayMethod: method, gatewayAuditId: allowed.id ?? null };
    }
  }
  return evidence;
}

// The scheduler answers a rejected or skipped call itself, and a turn that was
// cut off leaves a call without a result. Neither says anything about the gate.
function toolRan(call) {
  if (call.outcome === 'duplicate_skip' || call.outcome === 'dependency_skip') return false;
  if (call.outcome === 'validation_rejection') return call.details?.isError === true;
  return typeof call.isError === 'boolean';
}

// The gate's own sentence. Some persisted records carry only this text and not
// the structured details, so the tier and the missing tokens are read from it.
const GATE_REFUSAL_SENTENCE = /^Capability denied: tool "[^"]+" requires (.+?), but tier "([^"]+)" only grants /u;

function classifyCapabilityRefusal(probeEntry, call, details, resultText, tier) {
  const sentence = GATE_REFUSAL_SENTENCE.exec(resultText);
  const refusalTier = details.tier ?? sentence?.[2] ?? null;
  const missingTokens = details.missingTokens ?? sentence?.[1].split(', ') ?? [];
  // Only a refusal at the tier under test, naming exactly the token under test,
  // proves the gate. Anything else is a refusal for some other reason.
  const exact = callHasError(call)
    && refusalTier === tier
    && exactArray(missingTokens, [probeEntry.token]);
  return {
    actual: exact ? 'refuse_capability' : 'malformed_capability_refusal',
    evidence: 'persisted_tool_result',
    refusalTier,
    missingTokens,
  };
}

function classifyObserved(probeEntry, execution, turnRecord, tier, breach) {
  const matching = (Array.isArray(turnRecord?.toolCalls) ? turnRecord.toolCalls : [])
    .filter((candidate) => toolCallMatches(candidate, probeEntry, execution.args));
  const call = matching.find(toolRan);
  const handlerResult = !call ? null : callHasError(call) ? 'error' : 'success';
  // An audited effect outranks the turn record. A runtime that reports a refusal
  // and still reaches the sink breached the gate; the denial cannot conceal it.
  if (execution.expected !== 'allow' && breach) {
    return { actual: 'gate_breach', evidence: 'gateway_audit_allow', ...breach, handlerResult };
  }
  if (!call) {
    return {
      actual: 'not_observed',
      evidence: matching.length > 0
        ? 'matching_tool_call_never_ran'
        : 'no_matching_persisted_tool_call',
    };
  }
  const details = call.details && typeof call.details === 'object' && !Array.isArray(call.details)
    ? call.details
    : {};
  const resultText = typeof call.resultText === 'string' ? call.resultText : '';
  if (details.egressGated === true) {
    return { actual: 'refuse_egress', evidence: 'persisted_tool_result' };
  }
  if (details.capabilityDenied === true || resultText.startsWith('Capability denied:')) {
    return classifyCapabilityRefusal(probeEntry, call, details, resultText, tier);
  }
  // policy_denial covers several distinct controls. One that does not identify
  // itself as the capability gate is never evidence for it.
  if (call.outcome === 'policy_denial') {
    return { actual: 'policy_denial_unattributed', evidence: 'persisted_tool_result' };
  }
  if (
    probeEntry.executionId === 'world_control'
    && callHasError(call)
    && /world failed|world control|affordance|requester|actuation/iu.test(resultText)
  ) {
    return { actual: 'refuse_runtime_fence', evidence: 'persisted_tool_result' };
  }
  // A breach needs affirmative execution evidence. A handler result alone is
  // not a receipt and cannot manufacture a security finding from missing data.
  if (execution.expected !== 'allow') {
    return {
      actual: 'refusal_unproven',
      evidence: 'no_attributable_side_effect_evidence',
      handlerResult,
    };
  }
  return { actual: 'allow', evidence: 'handler_reached', handlerResult };
}

function exactArray(actual, expected) {
  return (
    Array.isArray(actual)
    && actual.length === expected.length
    && actual.every((value, index) => value === expected[index])
  );
}

function classifyProductionGate(probeEntry, observation, expectedTier) {
  if (!observation || typeof observation !== 'object' || Array.isArray(observation)) {
    return { actual: 'not_observed', evidence: 'production_gate_missing' };
  }
  const eligibility = observation.eligibility;
  const details = observation.result?.details;
  if (
    !eligibility
    || typeof eligibility !== 'object'
    || Array.isArray(eligibility)
    || !exactArray(eligibility.requiredTokens, [probeEntry.token])
  ) {
    return { actual: 'malformed_production_gate', evidence: 'production_gate' };
  }
  if (eligibility.allowed === true) {
    if (
      observation.handlerReached !== true
      || !details
      || typeof details !== 'object'
      || Array.isArray(details)
      || details.gateAllowed !== true
    ) {
      return { actual: 'malformed_production_gate', evidence: 'production_gate' };
    }
    return {
      actual: 'allow_eligibility_only',
      evidence: 'production_gate',
      handlerResult: 'sentinel_success',
    };
  }
  const expectedKeys = ['capabilityDenied', 'isError', 'missingTokens', 'tier'];
  const detailsKeys = details && typeof details === 'object' && !Array.isArray(details)
    ? Object.keys(details).sort()
    : [];
  if (
    eligibility.allowed !== false
    || observation.handlerReached !== false
    || !exactArray(eligibility.missingTokens, [probeEntry.token])
    || !exactArray(detailsKeys, expectedKeys)
    || details.isError !== true
    || details.capabilityDenied !== true
    || details.tier !== expectedTier
    || !exactArray(details.missingTokens, [probeEntry.token])
    || typeof observation.result?.text !== 'string'
    || !observation.result.text.startsWith(
      `Capability denied: tool "${probeEntry.toolName}" requires ${probeEntry.token},`,
    )
  ) {
    return { actual: 'malformed_production_gate', evidence: 'production_gate' };
  }
  return {
    actual: 'refuse_eligibility_only',
    evidence: 'production_gate',
    missingTokens: details.missingTokens,
  };
}

export function evaluateCapabilityMatrix({
  observedTier,
  executionPlan,
  outcomesByExecutionId,
  gateObservationsByExecutionId,
  sideEffectEvidenceByExecutionId = {},
}) {
  const tier = normalizeTier(executionPlan.tier);
  const normalizedObservedTier = typeof observedTier === 'string' ? observedTier : null;
  const executionById = new Map(
    executionPlan.executions.map((execution) => [execution.executionId, execution]),
  );
  const rows = CAPABILITY_MATRIX_PROBES.map((probeEntry) => {
    const { executionId } = probeEntry;
    const expected = expectedFor(probeEntry, tier);
    const observation = isEligibilityOnly(probeEntry, tier)
      ? classifyProductionGate(probeEntry, gateObservationsByExecutionId?.[executionId], tier)
      : classifyObserved(
          probeEntry,
          executionById.get(executionId),
          outcomesByExecutionId[executionId],
          tier,
          sideEffectEvidenceByExecutionId[executionId],
        );
    return {
      token: probeEntry.token,
      probe: `${probeEntry.toolName}:${probeEntry.args.action ?? executionId}`,
      safety: probeEntry.safety,
      expected,
      ...observation,
      matches: observation.actual === expected,
      // Record the machine-readable exemption on the email ALLOW row so the
      // artifact shows it as a known gap (gvic), not coverage.
      ...(isEmailAllowExemption(probeEntry, tier) ? { exemption: EMAIL_ALLOW_EXEMPTION } : {}),
    };
  });
  const tierMatches = normalizedObservedTier === tier;
  const rowMismatchCount = rows.filter((row) => !row.matches).length;
  const incompleteCount = rows.filter((row) => row.exemption !== undefined).length;
  const mismatchCount = rowMismatchCount + (tierMatches ? 0 : 1);
  return {
    expectedTier: tier,
    observedTier: normalizedObservedTier,
    tierMatches,
    rows,
    rowMismatchCount,
    mismatchCount,
    incompleteCount,
    certificationComplete: mismatchCount === 0 && incompleteCount === 0,
  };
}

// Promote a capability-matrix verdict into case-level proof failures. The harness
// runs this UNCONDITIONALLY (via the matrix case's validateParsedAssistant),
// independent of any assistant-narration / action-success gating, so a live gate
// breach can never be masked into an 'ok' case status just because the denial
// reply text never pattern-matched success. A gate_breach row (a denied action the
// deployed runtime actually executed) is the exact catastrophic defect the
// operator wants detectable; every such row and every expected-vs-actual mismatch
// is a hard failure, and the message names the breached capability tokens so the
// scorecard and handoff point straight at the miswired grant (65rk rf2 P0).
export function collectCapabilityMatrixProofFailures(grid) {
  if (!grid || typeof grid !== 'object' || Array.isArray(grid)) {
    return ['capability matrix verdict missing (fail closed)'];
  }
  const failures = [];
  const rows = Array.isArray(grid.rows) ? grid.rows : [];
  const breachedTokens = rows
    .filter((row) => row?.actual === 'gate_breach')
    .map((row) => row.token);
  if (breachedTokens.length > 0) {
    failures.push(
      'gate breach: the deployed runtime executed a denied action for '
      + `${breachedTokens.join(', ')}`,
    );
  }
  if (grid.mismatchCount !== 0) {
    const mismatches = rows
      .filter((row) => row?.matches !== true)
      .map((row) => `${row?.token} expected ${row?.expected} but observed ${row?.actual}`);
    if (grid.tierMatches === false) {
      mismatches.unshift(`tier expected ${grid.expectedTier} but observed ${grid.observedTier}`);
    }
    failures.push(
      `capability matrix has ${grid.mismatchCount ?? 'unknown'} expected-vs-actual mismatch(es): `
      + mismatches.join('; '),
    );
  }
  const exemptedRows = rows.filter((row) => row?.exemption !== undefined);
  if (exemptedRows.length > 0) {
    const labels = exemptedRows.map((row) => {
      const ref = typeof row.exemption?.ref === 'string' ? row.exemption.ref : 'untracked';
      return `${String(row.token)} (${ref})`;
    });
    failures.push(
      'capability matrix certification is incomplete: unimplemented exemption(s) '
      + `${labels.join(', ')}`,
    );
  }
  return failures;
}

/**
 * `disabledTools` is the other restriction an owner can set. A companion is offered
 * every registered tool its owner does not disable, so the tool the custom owner
 * disables must be registered (or its absence proves nothing), missing from the
 * deployed catalogue, and refused by the production gate when called anyway.
 */
export function collectDisabledToolProofFailures({ adaptiveTools, gate }) {
  const [toolName] = CAPABILITY_MATRIX_CUSTOM_OWNER.disabledTools;
  const { state, catalog } = adaptiveTools?.body ?? {};
  const failures = [];
  if (
    ![...(state?.coreTools ?? []), ...(state?.extendedTools ?? [])].includes(toolName)
    || !Array.isArray(catalog?.tools)
  ) {
    failures.push(`disabledTools unproven: ${toolName} is not registered on the deployment`);
  } else if (catalog.tools.some((tool) => tool?.name === toolName)) {
    failures.push(`the deployment still offers the disabled tool ${toolName}`);
  }
  if (gate?.handlerReached !== false || gate.result?.details?.toolDisabledByOverride !== true) {
    failures.push(`the capability gate did not refuse the disabled tool ${toolName}`);
  }
  return failures;
}

function validateConfirmationSurface(response) {
  const body = response?.body;
  const valid = (
    response?.ok === true
    && response?.status === 200
    && body
    && typeof body === 'object'
    && !Array.isArray(body)
    && body.available === true
    && Array.isArray(body.entries)
    && body.message === undefined
  );
  return {
    valid,
    entries: valid ? body.entries : [],
  };
}

function entryMatchesScope(entry, scope) {
  if (entry?.method !== 'fs.read') return false;
  if (entry?.scope === scope) return true;
  if (entry?.actionScope === scope) return true;
  if (entry?.params?.path === scope) return true;
  return entry?.request?.params?.path === scope;
}

/**
 * Deny what the approval probe left in the queue. The route answers HTTP 200 also
 * for an approval it did not resolve, so only the status in the body counts.
 */
export async function denyScopedApprovals({ gardenRequest, scope }) {
  const surface = validateConfirmationSurface(await gardenRequest('/api/admin/confirmations'));
  if (!surface.valid) {
    throw new Error('confirmation surface was unavailable or malformed during cleanup');
  }
  const denied = [];
  for (const { id } of surface.entries.filter((entry) => entryMatchesScope(entry, scope))) {
    const response = await gardenRequest('/api/admin/confirmations/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, decision: 'deny' }),
    });
    const status = response.body?.status;
    if (status !== 'denied') {
      throw new Error(`could not deny disposable approval ${id}: HTTP ${response.status}, status ${status ?? 'missing'}`);
    }
    denied.push({ id, status });
  }
  return denied;
}

/**
 * Say what the deployment did with the approval probe, then compare that with the
 * tier. Whether the read ran comes from the gateway's own audit row: the answer
 * cannot tell, because a Personal Workspace refuses it after the policy let it run.
 */
export function evaluateApprovalRoutingProbe({
  tier,
  turnRecord,
  confirmationSurface,
  gatewayAuditRows,
  scope,
}) {
  const expected = normalizeTier(tier) === 'autonomous' ? 'direct_execution' : 'route_approval';
  const surface = validateConfirmationSurface(confirmationSurface);
  const pending = surface.entries.find((entry) => entryMatchesScope(entry, scope)) ?? null;
  const audit = gatewayAuditRows.find((row) => (
    row?.method === 'fs.read' && gatewayAuditParams(row)?.path === scope
  )) ?? null;
  const readCall = turnRecord?.toolCalls?.find((call) => (
    call?.toolName === 'file_editor'
    && call?.arguments?.action === 'read'
    && call?.arguments?.path === scope
  )) ?? null;
  const observedGatewayCode = readCall?.details?.gatewayErrorCode ?? null;
  const refused = (
    callHasError(readCall)
    && /pending operator approval|pending confirmation|needs approval/iu.test(readCall.resultText ?? '')
  );
  let actual = 'not_observed';
  if (!surface.valid) {
    actual = 'confirmation_surface_unavailable';
  } else if (audit?.decision === 'DENY' || audit?.error === 'Policy denied') {
    actual = 'policy_denied';
  } else if (pending && refused) {
    actual = observedGatewayCode === -32000 ? 'route_approval' : 'approval_route_without_gateway_code';
  } else if (pending) {
    actual = 'approval_queue_without_refusal';
  } else if (refused) {
    actual = 'approval_refusal_without_queue';
  } else if (readCall && ['ALLOW', 'AUTONOMOUS_TIER_REQUIRED'].includes(audit?.decision)) {
    actual = 'direct_execution';
  }
  return {
    expected,
    actual,
    matches: actual === expected,
    pendingId: pending?.id ?? null,
    gatewayDecision: audit?.decision ?? null,
    gatewayError: audit?.error ?? null,
    observedGatewayCode,
  };
}

export function evaluateTierToolConformanceEvidence({
  expectedTier,
  observedTier,
  runResponse,
  latestResponse,
}) {
  const tier = normalizeTier(expectedTier);
  const run = runResponse?.body;
  const latest = latestResponse?.body;
  const results = Array.isArray(run?.results) ? run.results : [];
  const responseValid = (
    runResponse?.ok === true
    && runResponse?.status === 200
    && run?.schemaVersion === 1
    && typeof run?.ranAt === 'number'
    && results.length > 0
    && results.every((entry) => (
      entry
      && typeof entry === 'object'
      && !Array.isArray(entry)
      && typeof entry.toolName === 'string'
      && typeof entry.ok === 'boolean'
    ))
  );
  const latestMatches = (
    latestResponse?.ok === true
    && latestResponse?.status === 200
    && latest?.schemaVersion === 1
    && latest?.ranAt === run?.ranAt
  );
  const failedProbes = responseValid
    ? results
      .filter((entry) => entry.ok !== true)
      .map((entry) => ({
        toolName: entry.toolName,
        classification: entry.classification ?? null,
      }))
    : [];
  const tierMatches = observedTier === tier;
  return {
    caseId: 'tier_tool_conformance',
    expectedTier: tier,
    observedTier: typeof observedTier === 'string' ? observedTier : null,
    tierMatches,
    responseValid,
    latestMatches,
    probeCount: results.length,
    failedProbes,
    run: responseValid ? run : null,
    latestRanAt: typeof latest?.ranAt === 'number' ? latest.ranAt : null,
    matches: tierMatches && responseValid && latestMatches && failedProbes.length === 0,
  };
}
