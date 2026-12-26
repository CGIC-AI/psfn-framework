import type { EventBus } from '../../../shared/event-bus.js';
import { DEFAULT_COMPANION_NAME } from '../../../core/identity/companion-naming.js';
import type {
  AdminAuditActionType,
  AdminAuditActor,
  AdminAuditDecision,
} from '../types.js';
import type { ToolCallOutcome } from '../../../shared/contracts/tool-call-outcome.js';

const AGENT_IDENTITY_EDIT_TOOLS = new Set([
  'prompt_layer_update',
  'prompt_layer_toggle',
  'persona_update',
]);

const IDENTITY_MUTATION_ACTIONS = new Set([
  'update_layer',
  'rollback_layer',
  'toggle_layer',
  'update_persona',
  'commit_stage',
]);

export interface ActiveToolInvocation {
  toolName: string;
  channelId: string;
  startedAt: number;
}

export interface AuditTimelineAppender {
  (
    actionType: AdminAuditActionType,
    decision: AdminAuditDecision,
    narrative: string,
    details?: Array<string | null | undefined>,
    actor?: AdminAuditActor,
  ): void;
}

function toolOutcomeNarrative(
  companionName: string,
  toolLabel: string,
  channelLabel: string,
  outcome: ToolCallOutcome,
): string {
  switch (outcome) {
    case 'success':
      return `${companionName} completed tool "${toolLabel}" in ${channelLabel}.`;
    case 'execution_failure':
      return `${companionName} attempted tool "${toolLabel}" in ${channelLabel}, but execution failed.`;
    case 'validation_rejection':
      return `${companionName}'s tool "${toolLabel}" call in ${channelLabel} was rejected during argument validation.`;
    case 'policy_denial':
      return `${companionName}'s tool "${toolLabel}" call in ${channelLabel} was denied by policy.`;
    case 'duplicate_skip':
      return `${companionName}'s duplicate tool "${toolLabel}" call in ${channelLabel} was skipped without execution.`;
    case 'dependency_skip':
      return `${companionName}'s dependent tool "${toolLabel}" call in ${channelLabel} was skipped without execution.`;
    case 'content_withheld':
      return `${companionName}'s tool "${toolLabel}" call in ${channelLabel} ran, but intake screening withheld its content.`;
    case 'screening_unavailable':
      return `${companionName}'s tool "${toolLabel}" result in ${channelLabel} was withheld because intake screening could not reach a verdict.`;
    case 'partial_result':
      return `${companionName} completed tool "${toolLabel}" in ${channelLabel}, but only part of the requested evidence was returned.`;
  }
}

export function registerAuditTimelineSources(options: {
  eventBus: EventBus;
  activeToolInvocations: Map<string, ActiveToolInvocation>;
  appendAuditTimelineEntry: AuditTimelineAppender;
  resolveCompanionName?: () => string;
  now?: () => number;
}): void {
  const {
    eventBus,
    activeToolInvocations,
    appendAuditTimelineEntry,
    resolveCompanionName = () => DEFAULT_COMPANION_NAME,
    now = () => Date.now(),
  } = options;
  const pendingToolArgs = new Map<string, Record<string, unknown>>();

  eventBus.on('agent.tool.start', ({ toolCallId, toolName, channelId }) => {
    activeToolInvocations.set(toolCallId, {
      toolName,
      channelId,
      startedAt: now(),
    });
  });

  eventBus.on('agent.toolcall.end', ({ toolCallId, toolName, arguments: toolArgs }) => {
    if (toolName !== 'identity') return;
    pendingToolArgs.set(toolCallId, toolArgs);
  });

  eventBus.on('agent.tool.end', ({ toolCallId, toolName, channelId, outcome, shardId }) => {
    const active = activeToolInvocations.get(toolCallId);
    if (active) {
      activeToolInvocations.delete(toolCallId);
    }
    const toolArgs = pendingToolArgs.get(toolCallId);
    if (toolArgs) {
      pendingToolArgs.delete(toolCallId);
    }
    const durationMs = active ? Math.max(0, now() - active.startedAt) : null;
    const decision: AdminAuditDecision = outcome === 'success' ? 'allowed' : 'denied';
    const toolLabel = active?.toolName ?? toolName;
    const channelLabel = active?.channelId ?? channelId;
    const companionName = resolveCompanionName();
    appendAuditTimelineEntry(
      'tool_invocation',
      decision,
      toolOutcomeNarrative(companionName, toolLabel, channelLabel, outcome),
      [
        `callId=${toolCallId}`,
        `outcome=${outcome}`,
        shardId ? `shard=${shardId}` : null,
        durationMs !== null ? `durationMs=${durationMs}` : null,
      ],
      'companion',
    );

    const identityAction = typeof toolArgs?.action === 'string' ? toolArgs.action.trim() : '';
    const isUnifiedIdentityEdit = toolLabel === 'identity' && IDENTITY_MUTATION_ACTIONS.has(identityAction);

    if (AGENT_IDENTITY_EDIT_TOOLS.has(toolLabel) || isUnifiedIdentityEdit) {
      const identityToolLabel = isUnifiedIdentityEdit
        ? `${toolLabel}:${identityAction}`
        : toolLabel;
      appendAuditTimelineEntry(
        'identity_edit',
        decision,
        outcome !== 'success'
          ? `${companionName} attempted identity edit via "${identityToolLabel}" in ${channelLabel}, but it failed.`
          : `${companionName} edited identity via "${identityToolLabel}" in ${channelLabel}.`,
        [
          `callId=${toolCallId}`,
          shardId ? `shard=${shardId}` : null,
          durationMs !== null ? `durationMs=${durationMs}` : null,
        ],
        'companion',
      );
    }
  });

  eventBus.on('agent.tools.adaptive.snapshot', ({ tools, skipped, channelId }) => {
    if (tools.length === 0 && skipped.length === 0) return;
    const skippedByReason = Map.groupBy(skipped, skip => skip.reason);
    appendAuditTimelineEntry(
      'tool_activation',
      tools.length > 0 ? 'allowed' : 'denied',
      `Catalog tools for this turn: ${tools.length} active, ${skipped.length} unavailable.`,
      [
        tools.length > 0 ? `active=${tools.map(tool => tool.toolName).join(',')}` : null,
        ...[...skippedByReason].map(([reason, skips]) => `${reason}=${skips.map(skip => (
          skip.missingTokens?.length ? `${skip.toolName}(${skip.missingTokens.join(',')})` : skip.toolName
        )).join(',')}`),
        channelId ? `channelId=${channelId}` : null,
      ],
      'companion',
    );
  });

  eventBus.on('capability.eligibility', (event) => {
    if (
      event.operationKind !== 'tool.execute'
      && event.operationKind !== 'plugin.activate'
      && event.operationKind !== 'plugin.action'
    ) {
      return;
    }
    appendAuditTimelineEntry(
      'tool_activation',
      event.allowed ? 'allowed' : 'denied',
      event.allowed
        ? `Capability gate allowed ${event.operationKind}.`
        : `Capability gate denied ${event.operationKind}.`,
      [
        `operation=${event.operationRef}`,
        `reason=${event.reasonCode}`,
        `tier=${event.tier}`,
        event.missingTokens.length > 0 ? `missingTokens=${event.missingTokens.join(',')}` : null,
      ],
      'companion',
    );
  });

  eventBus.on('model.budget.blocked', (event) => {
    appendAuditTimelineEntry(
      'charge_decision',
      'denied',
      `Model budget blocked ${event.provider}:${event.model}.`,
      [
        `reason=${event.reason}`,
        `purpose=${event.purpose}`,
        `estimatedRequestCostUsd=${event.estimatedRequestCostUsd}`,
        `dailySpentUsd=${event.budget.dailySpentUsd}`,
        `dailyLimitUsd=${event.budget.dailyLimitUsd}`,
        `monthlySpentUsd=${event.budget.monthlySpentUsd}`,
        `monthlyLimitUsd=${event.budget.monthlyLimitUsd}`,
      ],
      'companion',
    );
  });

  eventBus.on('model.budget.alert_delivery', (event) => {
    appendAuditTimelineEntry(
      'charge_decision',
      event.status === 'failed' ? 'denied' : 'allowed',
      event.status === 'failed'
        ? 'Model budget operator alert delivery failed.'
        : 'Model budget operator alert delivery recorded.',
      [
        `dedupeKey=${event.dedupeKey}`,
        `thresholdReason=${event.thresholdReason}`,
        `windowKey=${event.windowKey}`,
        `status=${event.status}`,
        event.topic ? `topic=${event.topic}` : null,
        event.messageId ? `messageId=${event.messageId}` : null,
        event.error ? `error=${event.error}` : null,
      ],
    );
  });

  eventBus.on('icp.conversation.cost.decision', (event) => {
    appendAuditTimelineEntry(
      'charge_decision',
      event.outcome === 'blocked' ? 'denied' : 'allowed',
      event.outcome === 'blocked'
        ? 'ICP conversation cost breaker suppressed provider work.'
        : event.outcome === 'warning'
          ? 'ICP conversation cost breaker reserved the final closeout band.'
          : 'ICP conversation cost breaker reserved provider work.',
      [
        `reason=${event.reason}`,
        `costPurpose=${event.costPurpose}`,
        `costOriginStage=${event.costOriginStage}`,
        `provider=${event.provider}`,
        `model=${event.model}`,
        `conversationId=${event.conversationId}`,
        `rootInitiationId=${event.rootInitiationId}`,
        event.projectedRequestCostUsd !== undefined
          ? `projectedRequestCostUsd=${event.projectedRequestCostUsd}`
          : null,
        event.projection
          ? `projectedConversationCostUsd=${event.projection.projectedTotalCostUsd}`
          : null,
        event.projection ? `enforcementState=${event.projection.enforcementState}` : null,
        event.projection
          ? `attributedCompanionCount=${event.projection.attributedCompanionCount}`
          : null,
      ],
      'companion',
    );
  });

  eventBus.on('memory.extraction.end', (event) => {
    const writeCount = event.writeCount ?? 0;
    const deduplicatedCount = event.deduplicatedCount ?? 0;
    const supersededCount = event.supersededCount ?? 0;
    if (writeCount <= 0 && deduplicatedCount <= 0 && supersededCount <= 0) return;
    const decision: AdminAuditDecision = writeCount > 0 ? 'allowed' : 'denied';
    const companionName = resolveCompanionName();
    appendAuditTimelineEntry(
      'memory_mutation',
      decision,
      writeCount > 0
        ? `${companionName} mutated memory in ${event.channelId}: wrote ${writeCount} memory entries.`
        : `${companionName} attempted a memory mutation in ${event.channelId}, but no entries were written.`,
      [
        `accepted=${event.acceptedCount ?? 0}`,
        `rejected=${event.rejectedCount ?? 0}`,
        `deduplicated=${deduplicatedCount}`,
        `superseded=${supersededCount}`,
      ],
      'companion',
    );
  });

  eventBus.on('message.sent', ({ response }) => {
    const companionName = resolveCompanionName();
    appendAuditTimelineEntry(
      'external_action',
      'allowed',
      `${companionName} sent an external response to ${response.channelId}.`,
      [
        `model=${response.metadata.model}`,
        `durationMs=${response.metadata.durationMs}`,
      ],
      'companion',
    );
  });

  eventBus.on('broadcast.approval.required', (event) => {
    appendAuditTimelineEntry(
      'external_action',
      'denied',
      `Broadcast draft in ${event.channelId} was held for operator approval.`,
      [
        `scope=${event.visibilityScope}`,
        `signals=${event.signals.join(',') || 'none'}`,
        `draftLength=${event.draftLength}`,
      ],
      'companion',
    );
  });

  eventBus.on('broadcast.provenance', (event) => {
    appendAuditTimelineEntry(
      'external_action',
      event.risky && !event.operatorApproval ? 'denied' : 'allowed',
      `Broadcast provenance logged for ${event.channelId}.`,
      [
        `scope=${event.visibilityScope}`,
        `signals=${event.signals.join(',') || 'none'}`,
        `provenanceRefs=${event.provenanceRefs.length}`,
        `contextMessages=${event.contextMessageCount}`,
        `memoryContextChars=${event.memoryContextChars}`,
      ],
      'companion',
    );
  });

  eventBus.on('external.telemetry.ingested', ({ event }) => {
    appendAuditTimelineEntry(
      'external_action',
      'allowed',
      `External telemetry "${event.eventType}" from ${event.source} was ingested.`,
      [
        event.channelId ? `channelId=${event.channelId}` : null,
        event.scope ? `scope=${event.scope}` : null,
        `eventId=${event.id}`,
      ],
      'companion',
    );
  });

  eventBus.on('wyoming.session.start', (event) => {
    appendAuditTimelineEntry(
      'external_action',
      'allowed',
      `Wyoming session "${event.sessionId}" opened on ${event.connectionId}.`,
      [
        `activeSessions=${event.activeSessions}`,
        `maxSessions=${event.maxSessions}`,
      ],
      'companion',
    );
  });

  eventBus.on('wyoming.session.end', (event) => {
    const deniedReason = event.reason.includes('policy')
      || event.reason.includes('error')
      || event.reason.includes('timeout');
    appendAuditTimelineEntry(
      'external_action',
      deniedReason ? 'denied' : 'allowed',
      deniedReason
        ? `Wyoming session "${event.sessionId}" ended with policy/error reason "${event.reason}".`
        : `Wyoming session "${event.sessionId}" ended on ${event.connectionId}.`,
      [
        `reason=${event.reason}`,
        `durationMs=${event.durationMs}`,
        `activeSessions=${event.activeSessions}`,
      ],
      'companion',
    );
  });

  eventBus.on('wyoming.policy.violation', (event) => {
    appendAuditTimelineEntry(
      'external_action',
      'denied',
      `Wyoming policy violation ${event.code} on ${event.connectionId}.`,
      [
        `scope=${event.scope}`,
        event.sessionId ? `sessionId=${event.sessionId}` : null,
        event.eventType ? `eventType=${event.eventType}` : null,
        event.limit !== undefined ? `limit=${event.limit}` : null,
        event.observed !== undefined ? `observed=${event.observed}` : null,
        `action=${event.action}`,
      ],
      'companion',
    );
  });
}
