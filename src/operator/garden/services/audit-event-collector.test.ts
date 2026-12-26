import { describe, expect, it } from 'vitest';
import type {
  AdaptiveToolSnapshotSkip,
  AdaptiveToolSnapshotTelemetry,
  AdaptiveToolSnapshotTool,
} from '../../../core/agent/adaptive-tools-telemetry.js';
import { emitAdaptiveToolSnapshotDecisions } from '../../../core/agent/substrate-agent/tool-orchestration-runtime.js';
import type { CorrelationMetadata } from '../../../shared/contracts/runtime-base.js';
import { EventBus } from '../../../shared/event-bus.js';
import { registerAuditTimelineSources } from './audit-event-collector.js';

interface AuditLine {
  actionType: string;
  decision: string;
  narrative: string;
  details: string[];
}

function collectAuditLines(eventBus: EventBus): AuditLine[] {
  const lines: AuditLine[] = [];
  registerAuditTimelineSources({
    eventBus,
    activeToolInvocations: new Map(),
    appendAuditTimelineEntry: (actionType, decision, narrative, details = []) => {
      lines.push({
        actionType,
        decision,
        narrative,
        details: details.filter((detail): detail is string => Boolean(detail)),
      });
    },
  });
  return lines;
}

/** What a turn announces when its tools are set. */
async function offerTools(eventBus: EventBus, turn: {
  channelId: string;
  taskKind: string | null;
  tools: AdaptiveToolSnapshotTool[];
  skipped: AdaptiveToolSnapshotSkip[];
}): Promise<void> {
  const correlation: CorrelationMetadata = {
    turnId: 'turn-1',
    requestId: 'request-1',
    channelId: turn.channelId,
    callType: 'chat',
    purpose: 'agent.tools.adaptive.snapshot',
  };
  const snapshot: AdaptiveToolSnapshotTelemetry & CorrelationMetadata = {
    ...correlation,
    ...turn,
    timestamp: 1,
    intent: 'chat',
    counts: { core: turn.tools.length, extended: 0, total: turn.tools.length },
  };
  await eventBus.emit('agent.tools.adaptive.snapshot', snapshot);
  const decisions: Array<Promise<void>> = [];
  emitAdaptiveToolSnapshotDecisions({
    snapshot,
    correlation,
    withAdaptiveCorrelation: (_correlation, purpose) => ({ ...correlation, purpose }),
    emitAdaptiveToolDecision: (payload) => {
      decisions.push(eventBus.emit('agent.tools.adaptive.decision', { ...correlation, ...payload, timestamp: 1 }));
    },
  });
  await Promise.all(decisions);
}

describe('the audit lines of the offered tools', () => {
  it.each([
    ['somebody wrote', 'discord:room-1', null],
    ['she has time to herself', 'internal:free-time', 'maintenance'],
  ])('is one per turn when %s', async (_occasion, channelId, taskKind) => {
    const eventBus = new EventBus();
    const lines = collectAuditLines(eventBus);

    await offerTools(eventBus, {
      channelId,
      taskKind,
      tools: [
        { toolName: 'memory', source: 'core' },
        { toolName: 'journal', source: 'core' },
        { toolName: 'world', source: 'extended' },
      ],
      skipped: [
        { toolName: 'shell', source: 'extended', reason: 'maintenance_turn_allowlist' },
        { toolName: 'repo', source: 'extended', reason: 'capability_denied', missingTokens: ['git.read', 'git.write'] },
        { toolName: 'beads', source: 'extended', reason: 'maintenance_turn_allowlist' },
      ],
    });

    expect(lines).toEqual([{
      actionType: 'tool_activation',
      decision: 'allowed',
      narrative: 'Catalog tools for this turn: 3 active, 3 unavailable.',
      details: [
        'active=memory,journal,world',
        'maintenance_turn_allowlist=shell,beads',
        'capability_denied=repo(git.read,git.write)',
        `channelId=${channelId}`,
      ],
    }]);
  });

  it('is marked as denied when every tool was held back, and missing when there was none', async () => {
    const eventBus = new EventBus();
    const lines = collectAuditLines(eventBus);

    await offerTools(eventBus, { channelId: 'api:room-1', taskKind: null, tools: [], skipped: [] });
    expect(lines).toEqual([]);

    await offerTools(eventBus, {
      channelId: 'api:room-1',
      taskKind: null,
      tools: [],
      skipped: [{ toolName: 'shell', source: 'extended', reason: 'disabled_by_override' }],
    });
    expect(lines).toEqual([expect.objectContaining({
      decision: 'denied',
      narrative: 'Catalog tools for this turn: 0 active, 1 unavailable.',
    })]);
  });
});
