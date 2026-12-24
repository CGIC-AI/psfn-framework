import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromAny } from '@total-typescript/shoehorn';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { LLMProviderPort } from '../agent/contracts.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { SessionStore } from '../../persistence/sessions/store.js';
import { SessionManager } from '../session/manager.js';
import { runWithRequestContext } from '../../primitives/llm/request-context.js';
import { createSessionTool } from './session.js';
import {
  executeCompleteFocusAction,
  executeStartFocusAction,
  type FocusSessionManager,
} from './focus.js';
import type { IcpConversationCorrelation } from '../../shared/contracts/icp-autonomy.js';

function makeConfig(dataDir: string, overrides: Partial<SubstrateConfig> = {}): SubstrateConfig {
  return {
    primaryModel: 'test-model',
    primaryProvider: 'test',
    extractionModel: 'test-model',
    extractionProvider: 'test',
    discordToken: '',
    discordBotId: '',
    characterCardPath: '',
    dataDir,
    databasePath: '',
    sessionHistoryBudgetPct: 80,
    memoryRetrievalBudgetPct: 2,
    sessionMessageLimit: 200,
    memoryRetrievalLimit: 15,
    extractionInterval: 5,
    primaryMaxTokens: 16384,
    extractionMaxTokens: 8192,
    maintenanceIntervalMs: 300_000,
    defaultContextWindow: 128_000,
    extractionThresholdPct: 30,
    compactionThresholdPct: 95,
    compactionEmotionalSalienceThresholdPct: 75,
    modelRoster: {
      chat: { model: 'test-model', provider: 'test', maxTokens: 16384, contextWindow: 100_000 },
      context: { model: 'test-context-model', provider: 'test', maxTokens: 4096, contextWindow: 16_000 },
    },
    ...overrides,
  };
}

function toolText(result: { content: Array<{ type: string; text: string }> }): string {
  return result.content.map(entry => entry.text).join('\n');
}

describe('focus tools', () => {
  let dir: string;
  let store: SessionStore;
  let manager: SessionManager;
  let llmProvider: LLMProviderPort;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'psfn-focus-tools-'));
    store = new SessionStore(join(dir, 'sessions'));
    manager = new SessionManager(store, makeConfig(dir));
    llmProvider = {
      stream: vi.fn(async () => ({
        content: '',
        toolCalls: [],
        model: 'mock-stream',
        inputTokens: 0,
        outputTokens: 0,
        stopReason: 'stop',
      })),
      complete: vi.fn(async () => ({
        content: 'Focus Summary\n- Captured actionable findings from diagnostics.\nOpen questions: none',
        toolCalls: [],
        model: 'mock-context',
        inputTokens: 25,
        outputTokens: 30,
        stopReason: 'stop',
      })),
    };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeTool(): ReturnType<typeof createSessionTool> {
    return createSessionTool({
      manager,
      llmProvider,
      sessionsDir: join(dir, 'sessions'),
      dataDir: dir,
    });
  }

  it('starts a focus session and rejects duplicate active start calls', async () => {
    const tool = makeTool();

    const first = await runWithRequestContext(
      { callType: 'tool', purpose: 'agent.turn', channelId: 'api:focus-session' },
      () => tool.execute('focus-start-1', { action: 'start_focus', scope: 'Investigate flaky test timeout' }),
    );
    expect(toolText(fromAny(first))).toContain('start_focus: tracking');

    const second = await runWithRequestContext(
      { callType: 'tool', purpose: 'agent.turn', channelId: 'api:focus-session' },
      () => tool.execute('focus-start-2', { action: 'start_focus', scope: 'Duplicate scope should fail' }),
    );
    expect(toolText(fromAny(second))).toContain('focus session already active');
    expect((second.details as { isError?: boolean }).isError).toBe(true);
  });

  it('propagates the captured-owner invariant from a foreign API focus target to the outer tool boundary', async () => {
    manager.setActiveContextSession('api:other-session');
    const sessionReads = manager.createCapturedSessionReads({
      logicalSessionId: 'api:captured-owner',
      sourceChannelId: 'api:captured-owner',
    });

    await expect(sessionReads.run(() => runWithRequestContext({
      callType: 'tool',
      purpose: 'agent.turn',
      channelId: 'api:captured-owner',
      viewerTrustLevel: 'primary',
      viewerChannelPrivacy: 'private',
    }, () => executeStartFocusAction(manager, {
      scope: 'Probe an explicitly selected focus target',
      channelId: 'api:other-session',
    })))).rejects.toThrow('cannot apply mutable active-context resolution');
  });

  it('refuses an explicit focus target the conversation cannot read (k0sr0)', async () => {
    const siblingDm = 'companion-dm:aaaaaaaa-0000-4000-8000-00000000000a:bbbbbbbb-0000-4000-8000-00000000000b';
    const result = await runWithRequestContext({
      callType: 'tool',
      purpose: 'agent.turn',
      channelId: 'api:api-key-publiccaller:stranger-room',
      viewerTrustLevel: 'public',
      viewerChannelPrivacy: 'private',
    }, () => executeCompleteFocusAction(manager, fromAny({ complete: vi.fn() }), {
      channelId: siblingDm,
    }));
    expect((result.details as { isError?: boolean }).isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('not readable from this conversation');
  });

  it('completes focus by persisting durable knowledge and pruning compacted focus range from context', async () => {
    const tool = makeTool();

    store.append({
      channelId: 'api:focus-context',
      role: 'user',
      content: 'Pre-focus baseline context should remain.',
      authorId: 'u1',
      authorName: 'User',
      timestamp: 1_000,
    });

    await runWithRequestContext(
      { callType: 'tool', purpose: 'agent.turn', channelId: 'api:focus-context' },
      () => tool.execute('focus-start', { action: 'start_focus', scope: 'Diagnose context compaction behavior' }),
    );

    store.append({
      channelId: 'api:focus-context',
      role: 'user',
      content: 'Focus step 1 detail to compact later.',
      timestamp: 2_000,
    });
    store.append({
      channelId: 'api:focus-context',
      role: 'assistant',
      content: 'Focus step 2 finding to compact later.',
      timestamp: 3_000,
    });
    manager.recordFocusEvidence('api:focus-context', [{
      source: 'llm_query',
      query: 'compaction threshold',
      snippet: 'Compaction should aggressively collapse old context after focus completion.',
      resultCount: 1,
      timestamp: 3_100,
    }]);

    const completed = await runWithRequestContext(
      { callType: 'tool', purpose: 'agent.turn', channelId: 'api:focus-context', requestId: 'req-focus-1' },
      () => tool.execute('focus-complete', {
        action: 'complete_focus',
        conclusion: 'Prioritize preserving distilled findings while pruning raw exploration turns.',
      }),
    );

    expect(toolText(fromAny(completed))).toContain('complete_focus: persisted knowledge block');
    expect((llmProvider.complete as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toBe('context');
    const completionDetails = completed.details as {
      channelId: string;
      rangeStartId: number | null;
      rangeEndId: number | null;
    };
    expect(completionDetails.channelId).toBe('api:focus-context');
    expect(completionDetails.rangeStartId).toBe(2);
    expect(completionDetails.rangeEndId).toBe(3);
    const storedBlock = fromAny(manager).focusKnowledgeStore.listByChannel('api:focus-context')[0];
    expect(storedBlock).toBeDefined();
    expect(storedBlock.rangeStartId).toBe(2);
    expect(storedBlock.rangeEndId).toBe(3);
    expect(fromAny(manager).getFocusCompactionRanges('api:focus-context')).toEqual([
      { startEntryId: 2, endEntryId: 3 },
    ]);

    const context = await manager.buildContext('api:focus-context', 'System prompt', '');
    const renderedMessages = context.messages.map(message => message.content).join('\n');
    expect(context.systemPrompt).toContain('[Focus knowledge]');
    expect(context.systemPrompt).toContain('Captured actionable findings from diagnostics');
    expect(renderedMessages).toContain('Pre-focus baseline context should remain');
    expect(renderedMessages).not.toContain('Focus step 1 detail to compact later');
    expect(renderedMessages).not.toContain('Focus step 2 finding to compact later');

    const reloadedManager = new SessionManager(
      new SessionStore(join(dir, 'sessions')),
      makeConfig(dir),
    );
    const reloadedContext = await reloadedManager.buildContext('api:focus-context', 'System prompt', '');
    const reloadedMessages = reloadedContext.messages.map(message => message.content).join('\n');
    expect(reloadedContext.systemPrompt).toContain('[Focus knowledge]');
    expect(reloadedContext.systemPrompt).toContain('Captured actionable findings from diagnostics');
    expect(reloadedMessages).toContain('Pre-focus baseline context should remain');
    expect(reloadedMessages).not.toContain('Focus step 1 detail to compact later');
    expect(reloadedMessages).not.toContain('Focus step 2 finding to compact later');
  }, 60_000);

  it('reuses prior focus knowledge as a first-class project context for repeated scopes', async () => {
    const tool = makeTool();
    (llmProvider.complete as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({
        content: 'First Project Summary\n- Captured the initial direction.\nOpen questions: none',
        toolCalls: [],
        model: 'mock-context',
        inputTokens: 20,
        outputTokens: 24,
        stopReason: 'stop',
      })
      .mockResolvedValueOnce({
        content: 'Second Project Summary\n- Folded the latest findings into the project context.\nOpen questions: none',
        toolCalls: [],
        model: 'mock-context',
        inputTokens: 24,
        outputTokens: 28,
        stopReason: 'stop',
      });

    await runWithRequestContext(
      { callType: 'tool', purpose: 'agent.turn', channelId: 'api:focus-project' },
      () => tool.execute('focus-start-1', { action: 'start_focus', scope: 'Memory workflow overhaul' }),
    );
    store.append({
      channelId: 'api:focus-project',
      role: 'user',
      content: 'First focused work item.',
      timestamp: 1_000,
    });
    await runWithRequestContext(
      { callType: 'tool', purpose: 'agent.turn', channelId: 'api:focus-project', requestId: 'focus-project-1' },
      () => tool.execute('focus-complete-1', { action: 'complete_focus' }),
    );

    const resumed = await runWithRequestContext(
      { callType: 'tool', purpose: 'agent.turn', channelId: 'api:focus-project' },
      () => tool.execute('focus-start-2', { action: 'start_focus', scope: '  memory workflow overhaul  ' }),
    );
    expect(toolText(fromAny(resumed))).toContain('Resuming project context with 1 prior distilled block.');

    store.append({
      channelId: 'api:focus-project',
      role: 'assistant',
      content: 'Second focused work item.',
      timestamp: 2_000,
    });
    const secondCompletion = await runWithRequestContext(
      { callType: 'tool', purpose: 'agent.turn', channelId: 'api:focus-project', requestId: 'focus-project-2' },
      () => tool.execute('focus-complete-2', { action: 'complete_focus' }),
    );
    expect(toolText(fromAny(secondCompletion))).toContain('Project context now has 2 distilled blocks.');

    const context = await manager.buildContext('api:focus-project', 'System prompt', '');
    expect((context.systemPrompt.match(/\[memory workflow overhaul\]/gi) ?? [])).toHaveLength(1);
    expect(context.systemPrompt).toContain('Second Project Summary');
    expect(context.systemPrompt).toContain('project context with 2 distilled blocks');
  }, 60_000);

  it('classifies ICP focus completion spend as a child tool call', async () => {
    const localCompanionId = '11111111-1111-4111-8111-111111111111';
    const peerCompanionId = '22222222-2222-4222-8222-222222222222';
    const channelId = `companion-dm:${localCompanionId}:${peerCompanionId}`;
    const icpCorrelation: IcpConversationCorrelation = {
      conversationId: '33333333-3333-4333-8333-333333333333',
      rootInitiationId: '44444444-4444-4444-8444-444444444444',
      initiatedByCompanionId: localCompanionId,
      localCompanionId,
      peerCompanionId,
      peerContactId: 'contact-peer',
      channelId,
      turnId: 'turn-focus',
      messageId: 'message-focus',
      requestId: 'request-focus',
      chargeLane: 'companion_social',
      surface: 'companion_dm',
      costPurpose: 'conversation_turn',
      costOriginStage: 'reply',
      fatigueDecision: 'allow',
    };
    const focusManager: FocusSessionManager = {
      getActiveContextSessionForTool: () => channelId,
      getSessionStoredPrivacy: () => null,
      startFocusSession: () => {
        throw new Error('not used');
      },
      getFocusSessionContext: () => ({
        session: {
          focusId: 'focus-1',
          channelId,
          scope: 'Investigate ICP costs',
          startedAt: 1,
          startEntryId: 1,
          evidenceCount: 0,
        },
        rangeStartId: 1,
        rangeEndId: 2,
        entries: [{ id: 1, role: 'user', content: 'Inspect the cost breaker.' }],
        evidence: [],
      }),
      completeFocusSession: () => ({
        focusId: 'focus-1',
        channelId,
        scope: 'Investigate ICP costs',
        rangeStartId: 1,
        rangeEndId: 2,
        knowledgeBlock: { id: 'knowledge-1', evidenceCount: 0, createdAt: 2 },
        projectContext: {
          knowledgeBlockCount: 1,
          totalEvidenceCount: 0,
          latestKnowledge: 'Durable finding',
        },
      }),
    };

    await runWithRequestContext({
      companionId: localCompanionId,
      turnId: icpCorrelation.turnId,
      requestId: icpCorrelation.requestId,
      channelId,
      callType: 'tool',
      originType: 'tool',
      purpose: 'agent.turn',
      toolName: 'session',
      toolCallId: 'focus-complete',
      icpCorrelation,
    }, async () => {
      await executeCompleteFocusAction(focusManager, llmProvider, { channelId });
    });

    expect(llmProvider.complete).toHaveBeenCalledWith(
      expect.anything(),
      'context',
      expect.objectContaining({
        correlation: expect.objectContaining({
          requestId: `${icpCorrelation.requestId}:focus_complete`,
          callType: 'tool',
          originType: 'tool',
          icpCorrelation: {
            ...icpCorrelation,
            requestId: `${icpCorrelation.requestId}:focus_complete`,
            costPurpose: 'tool',
          },
        }),
      }),
    );
  });
});
