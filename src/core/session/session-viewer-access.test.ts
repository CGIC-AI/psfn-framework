import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerMarkdownJournalTools } from '../../app/agent/journal-runtime.js';
import { Agent } from '../../boundary/pi-agent/index.js';
import type { SubstrateAgentTool } from '../../boundary/pi-agent/index.js';
import { SubagentFaculty } from '../../faculties/subagents/faculty.js';
import { createSubagentTool } from '../../faculties/subagents/tools.js';
import { SessionStore } from '../../persistence/sessions/store.js';
import { runWithRequestContext } from '../../primitives/llm/request-context.js';
import { EventBus } from '../../shared/event-bus.js';
import { reasoningWireRegistry } from '../../test-support/reasoning-wire.js';
import type { PendingFollowUp, PendingFollowUpCreateInput } from '../intention/pending-follow-ups.js';
import type { CareReminder, CareReminderCreateInput } from '../intention/care-reminders.js';
import { wireReflectionRuntime } from '../scheduler/reflection-runtime.js';
import { createScheduleTool } from '../scheduler/schedule-tool.js';
import { Scheduler } from '../scheduler/scheduler.js';
import { SessionManager } from './manager.js';
import {
  canViewerReadStoredSession,
  canViewerReadTranscriptEntry,
  gateSessionSummariesForViewer,
  type SessionPrivacyLookup,
  type SessionSearchViewerContext,
} from './session-viewer-access.js';

/**
 * A human DM whose id carries no private prefix: only the stamp on its stored
 * entries says that it is private (psfn-framework-w2ap8).
 */
const HUMAN_DM = '900100200300400500';
const ORDINARY_ROOM = '900100200300400600';
const SECRET = 'the surprise at the harbor bistro';
const WORKER_MODEL = { model: 'z-ai/glm-5', provider: 'openrouter', maxTokens: 1_024, contextWindow: 8_192 };

interface Viewer {
  channelId: string;
  trust: 'primary' | 'trusted';
  privacy: 'private' | 'invite_only';
}

const DM_ITSELF: Viewer = { channelId: HUMAN_DM, trust: 'trusted', privacy: 'private' };
const OWNER_IN_PRIVATE: Viewer = { channelId: 'api:owner-console', trust: 'primary', privacy: 'private' };
const TRUSTED_ROOM: Viewer = { channelId: '900100200300400999', trust: 'trusted', privacy: 'invite_only' };
const TRUSTED_API_ROOM: Viewer = { channelId: 'api:kitchen-room', trust: 'trusted', privacy: 'private' };
const SIBLING_DM: Viewer = {
  channelId: 'companion-dm:aaaaaaaa-0000-4000-8000-00000000000a:bbbbbbbb-0000-4000-8000-00000000000b',
  trust: 'primary',
  privacy: 'private',
};

describe('what was written in a private DM, read from another conversation', () => {
  let dir: string;
  let store: SessionStore;
  let manager: SessionManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'viewer-access-'));
    store = new SessionStore(join(dir, 'sessions'));
    manager = new SessionManager(store, fromPartial({ dataDir: dir }));
    manager.recordUserMessage(HUMAN_DM, 'Can we talk in private?', 'partner', 'Partner', true);
    vi.spyOn(Agent.prototype, 'prompt').mockImplementation(async function (this: Agent) {
      this.state.messages.push(fromPartial({
        role: 'assistant',
        content: [{ type: 'text', text: `worker report about ${SECRET}` }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
        stopReason: 'stop',
        timestamp: Date.now(),
      }));
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise(resolve => setTimeout(resolve, 10));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
  });

  /** One tool call inside the viewer's own admitted turn, which is where these tools run. */
  async function call(tool: SubstrateAgentTool, viewer: Viewer, params: Record<string, unknown>): Promise<string> {
    const turn = manager.createCapturedSessionReads({
      logicalSessionId: viewer.channelId,
      sourceChannelId: viewer.channelId,
    });
    const result = await turn.run(() => runWithRequestContext({
      callType: 'tool',
      purpose: 'agent.turn',
      channelId: viewer.channelId,
      viewerTrustLevel: viewer.trust,
      viewerChannelPrivacy: viewer.privacy,
    }, () => tool.execute('call', fromAny(params))));
    return result.content.map(block => (block.type === 'text' ? block.text : '')).join('');
  }

  async function scheduleTool(): Promise<SubstrateAgentTool> {
    const followUps: PendingFollowUp[] = [];
    const reminders: CareReminder[] = [];
    let tool: SubstrateAgentTool | undefined;
    await wireReflectionRuntime(
      { registerTool: registered => { tool = registered; } },
      new Scheduler(new EventBus(), { tickIntervalMs: 10, heartbeatIntervalMs: 3_600_000 }),
      { handleMessage: vi.fn() },
      { send: vi.fn() },
      dir,
      undefined,
      {
        sessionManager: manager,
        pendingFollowUpStore: fromPartial({
          enqueue: async (input: PendingFollowUpCreateInput) => {
            const followUp: PendingFollowUp = fromPartial({ ...input, id: 'follow-up-1' });
            followUps.push(followUp);
            return followUp;
          },
          list: async () => followUps,
        }),
        careReminderStore: fromPartial({
          create: (input: CareReminderCreateInput) => {
            const reminder: CareReminder = fromPartial({ ...input, id: 'reminder-1' });
            reminders.push(reminder);
            return reminder;
          },
          list: () => reminders,
        }),
        intentionFollowUpHorizonMs: 3_600_000,
        routeLongHorizonFollowUp: vi.fn(),
      },
    );
    return tool!;
  }

  interface Surface {
    /** Writes the secret inside the DM's own turn and returns how another turn would read it. */
    writeInDm(): Promise<(viewer: Viewer) => Promise<string>>;
  }

  const surfaces: Record<string, Surface> = {
    'a follow-up': {
      writeInDm: async () => {
        const tool = await scheduleTool();
        await call(tool, DM_ITSELF, {
          action: 'create_follow_up', content: SECRET, channel_id: HUMAN_DM, channel_type: 'discord',
        });
        return viewer => call(tool, viewer, { action: 'list' });
      },
    },
    'a care reminder': {
      writeInDm: async () => {
        const tool = await scheduleTool();
        await call(tool, DM_ITSELF, {
          action: 'create_reminder',
          kind: 'self_reminder',
          classification: 'check_in',
          title: 'Dinner',
          content: SECRET,
          reminder_schedule: 'one_time',
          due_at: new Date(Date.now() + 86_400_000).toISOString(),
          channel_id: HUMAN_DM,
          channel_type: 'discord',
        });
        return viewer => call(tool, viewer, { action: 'list' });
      },
    },
    'an automaton task': {
      writeInDm: async () => {
        const tool = createSubagentTool(new SubagentFaculty(fromPartial({
          eventBus: new EventBus(),
          llmProvider: fromPartial({ complete: vi.fn(), stream: vi.fn() }),
          sessionStore: store,
          embeddingService: null,
          memoryProvider: null,
          config: fromPartial({
            companionId: '11111111-1111-4111-8111-111111111111',
            characterName: 'Companion',
            modelRoster: { chat: WORKER_MODEL, background: WORKER_MODEL },
            modelRegistry: reasoningWireRegistry(),
          }),
          parentSystemPrompt: 'test prompt',
        })), manager);
        const spawned = JSON.parse(await call(tool, DM_ITSELF, {
          action: 'spawn', name: 'planner', task: `Plan ${SECRET}`,
        })) as { subagent_id: string };
        expect(await call(tool, DM_ITSELF, { action: 'wait', subagent_id: spawned.subagent_id }))
          .toContain('worker report');
        return async viewer => (await Promise.all([
          call(tool, viewer, { action: 'status' }),
          call(tool, viewer, { action: 'status', subagent_id: spawned.subagent_id }),
          call(tool, viewer, { action: 'wait', subagent_id: spawned.subagent_id }),
        ])).join('\n');
      },
    },
    'a journal note': {
      writeInDm: async () => {
        let tool: SubstrateAgentTool | undefined;
        registerMarkdownJournalTools(
          fromPartial({ registerTool: (registered: SubstrateAgentTool) => { tool = registered; } }),
          dir,
          manager,
        );
        await call(tool!, DM_ITSELF, { action: 'write', path: 'evening', content: SECRET });
        return async viewer => (await Promise.all([
          call(tool!, viewer, { action: 'read', path: 'evening' }),
          call(tool!, viewer, { action: 'search', query: 'harbor' }),
        ])).join('\n');
      },
    },
  };

  const viewers: Array<{ from: string; viewer: Viewer; reads: boolean }> = [
    { from: 'the DM itself', viewer: DM_ITSELF, reads: true },
    { from: 'the owner in private', viewer: OWNER_IN_PRIVATE, reads: true },
    { from: 'a trusted room', viewer: TRUSTED_ROOM, reads: false },
    { from: 'a trusted api conversation', viewer: TRUSTED_API_ROOM, reads: false },
    { from: 'a sibling companion', viewer: SIBLING_DM, reads: false },
  ];

  for (const [what, surface] of Object.entries(surfaces)) {
    it.each(viewers)(`${what} is readable from $from: $reads`, async ({ viewer, reads }) => {
      const readFrom = await surface.writeInDm();
      expect((await readFrom(viewer)).includes(SECRET)).toBe(reads);
    });
  }

  function scheduleToolWithFollowUpIn(channelId: string, sessions: SessionManager | undefined): SubstrateAgentTool {
    const followUp: PendingFollowUp = fromPartial({ id: 'follow-up-1', channelId, content: SECRET });
    return createScheduleTool(fromPartial({
      sessions,
      scheduler: { listTasks: () => [] },
      reflectionPolicyStore: { load: () => ({ templates: [] }) },
      pendingFollowUpStore: { list: async () => [followUp] },
    }));
  }

  it('looks up another api conversation in the middle of a turn, whatever session is active', async () => {
    manager.recordUserMessage('api:visitor-room', 'Can we talk in private?', 'visitor', 'Visitor', true);
    manager.setActiveContextSession('api:resumed-session');
    const tool = scheduleToolWithFollowUpIn('api:visitor-room', manager);
    expect(await call(tool, TRUSTED_ROOM, { action: 'list' })).toContain('"withheldByVisibility": 1');
    expect(await call(tool, OWNER_IN_PRIVATE, { action: 'list' })).toContain(SECRET);
  });

  describe('when a channel has more sessions than the one its id names now', () => {
    beforeEach(() => {
      manager.recordUserMessage(ORDINARY_ROOM, 'Who brings the cake?', 'visitor', 'Visitor', false);
    });

    /** The trusted room lists what belongs to another room, and only counts what belongs to the DM. */
    async function expectOnlyTheDmWithheld(sessions: SessionManager): Promise<void> {
      expect(await call(scheduleToolWithFollowUpIn(ORDINARY_ROOM, sessions), TRUSTED_ROOM, { action: 'list' })).toContain(SECRET);
      const dm = scheduleToolWithFollowUpIn(HUMAN_DM, sessions);
      expect(await call(dm, TRUSTED_ROOM, { action: 'list' })).toContain('"withheldByVisibility": 1');
      expect(await call(dm, OWNER_IN_PRIVATE, { action: 'list' })).toContain(SECRET);
    }

    it('judges it by the session the operator retired too, not only by the new, empty one', async () => {
      for (const channelId of [HUMAN_DM, ORDINARY_ROOM]) {
        const { newLogicalSessionId } = manager.resetSourceChannelSession({ sourceChannelId: channelId, reason: 'start over' });
        expect(store.getSessionStoredPrivacy(newLogicalSessionId)).toBeNull();
      }
      await expectOnlyTheDmWithheld(manager);
    });

    it.each(viewers)('a reminder formed after a reset is readable from $from: $reads', async ({ viewer, reads }) => {
      const { newLogicalSessionId } = manager.resetSourceChannelSession({ sourceChannelId: HUMAN_DM, reason: 'start over' });
      manager.recordUserMessage(HUMAN_DM, 'Remind me about the bistro.', 'partner', 'Partner', true);
      // The appraisal after a turn stores a reminder under the turn's session (post-turn-runtime.ts).
      const reminder: CareReminder = fromPartial({ id: 'reminder-1', channelId: newLogicalSessionId, content: SECRET });
      const tool = createScheduleTool(fromPartial({
        sessions: manager,
        scheduler: { listTasks: () => [] },
        reflectionPolicyStore: { load: () => ({ templates: [] }) },
        careReminderStore: { list: () => [reminder], getById: () => reminder, markTriggered: () => reminder },
      }));

      expect((await call(tool, viewer, { action: 'list' })).includes(SECRET)).toBe(reads);
      expect((await call(tool, viewer, { action: 'trigger_reminder', reminder_id: reminder.id })).includes(SECRET)).toBe(reads);
    });

    it('judges it by its older journal chains too, not only by the newest', async () => {
      const newest = Date.now() + 60_000;
      for (const channelId of [HUMAN_DM, ORDINARY_ROOM]) {
        writeFileSync(join(dir, 'sessions', `20261225_${channelId}_runtime_111111.jsonl`), `${JSON.stringify({
          type: 'message', id: 1, channelId, role: 'system', content: 'A new day.', timestamp: newest,
        })}\n`);
      }
      const reopened = new SessionStore(join(dir, 'sessions'));
      const chains = reopened.getJournalSessionGroup(HUMAN_DM).sessionIds.filter(id => id !== HUMAN_DM);
      expect(chains.map(id => reopened.getSessionStoredPrivacy(id)?.storedChannelPrivacy).sort()).toEqual([null, 'private']);
      expect(reopened.getSessionStoredPrivacy(HUMAN_DM)?.storedChannelPrivacy).toBeNull();

      await expectOnlyTheDmWithheld(new SessionManager(reopened, fromPartial({ dataDir: dir })));
    });
  });

  it('asks about a conversation once per listing, however many items belong to it', async () => {
    const channelIds = Array.from({ length: 20 }, (_, index) => (index % 2 === 0 ? HUMAN_DM : ORDINARY_ROOM));
    const schedule = createScheduleTool(fromPartial({
      sessions: manager,
      scheduler: { listTasks: () => [] },
      reflectionPolicyStore: { load: () => ({ templates: [] }) },
      pendingFollowUpStore: { list: async () => channelIds.map(channelId => ({ channelId, content: SECRET })) },
    }));
    const tasks = channelIds.map(channelId => ({ sourceContext: { channelId }, task: SECRET }));
    const automata = createSubagentTool(fromPartial({
      getRuntimeSnapshot: () => ({ activeCount: 0, activeTasks: [], recentTasks: tasks.map(task => ({ task })) }),
      discover: async () => tasks,
    }), manager);
    let journal: SubstrateAgentTool | undefined;
    registerMarkdownJournalTools(
      fromPartial({ registerTool: (registered: SubstrateAgentTool) => { journal = registered; } }),
      dir,
      manager,
    );
    for (const path of ['evening', 'night', 'morning']) {
      await call(journal!, DM_ITSELF, { action: 'write', path, content: SECRET });
    }
    const lookup = vi.spyOn(manager, 'getSessionStoredPrivacy');

    const listings: Array<[SubstrateAgentTool, Record<string, unknown>]> = [
      [schedule, { action: 'list' }],
      [automata, { action: 'status' }],
      [automata, { action: 'discover', task_query: 'harbor' }],
    ];
    for (const [tool, params] of listings) {
      lookup.mockClear();
      const listed = await call(tool, TRUSTED_ROOM, params);
      expect(listed).toContain('"withheldByVisibility": 10');
      expect(listed).toContain(SECRET);
      expect(lookup.mock.calls).toEqual([[HUMAN_DM], [ORDINARY_ROOM]]);
    }
    lookup.mockClear();
    expect(await call(journal!, OWNER_IN_PRIVATE, { action: 'list' })).toContain('morning');
    expect(lookup.mock.calls).toEqual([[HUMAN_DM]]);
  });

  it('counts every other conversation as private when no stored privacy can be looked up', async () => {
    const tool = scheduleToolWithFollowUpIn(HUMAN_DM, undefined);
    expect(await call(tool, TRUSTED_ROOM, { action: 'list' })).toContain('"withheldByVisibility": 1');
    expect(await call(tool, OWNER_IN_PRIVATE, { action: 'list' })).toContain(SECRET);
  });
});

describe('what counts as the reader\'s own conversation', () => {
  const APP = 'companion-ui-thread:of-this-person';
  const TODAY = `${HUMAN_DM}:session:20261201T090000Z-aaaaaaaa`;
  const EARLIER = `${HUMAN_DM}:session:20261101T090000Z-bbbbbbbb`;
  /** A trusted person in the app. The owner has reset their private messages twice. */
  const viewer: SessionSearchViewerContext = {
    channelId: APP,
    trustLevel: 'trusted',
    channelVisibility: 'private',
    ownConversation: [
      { channelId: APP, sessionIds: [APP] },
      { channelId: HUMAN_DM, sessionIds: [TODAY, `${TODAY}#20261130_partner_user_111111`] },
    ],
  };
  /** Like the session store: every session of a channel is answered with the channel. */
  const sessions: SessionPrivacyLookup = {
    getSessionStoredPrivacy: id => ({ channelId: id.split(':session:')[0]!, storedChannelPrivacy: 'private' }),
  };

  it.each([
    { what: 'the private messages by their channel', id: HUMAN_DM, asSession: true, asHit: false },
    { what: 'their session of today', id: TODAY, asSession: true, asHit: true },
    { what: 'an archive of it', id: `${TODAY}#20261130_partner_user_111111`, asSession: true, asHit: true },
    { what: 'the session before the last reset', id: EARLIER, asSession: false, asHit: false },
    { what: 'an archive of that one', id: `${EARLIER}#20261031_partner_user_111111`, asSession: false, asHit: false },
    { what: 'the private messages of somebody else', id: '900100200300400700', asSession: false, asHit: false },
  ])('$what: read as a session $asSession, found by a search $asHit', ({ id, asSession, asHit }) => {
    const entry = { channelId: id, channelVisibility: 'private' };
    expect(canViewerReadStoredSession(viewer, sessions, id)).toBe(asSession);
    expect(canViewerReadTranscriptEntry(viewer, sessions, entry)).toBe(asHit);
    expect(gateSessionSummariesForViewer(viewer, [{ channelId: id, storedChannelPrivacy: 'private' }]).visible)
      .toHaveLength(asHit ? 1 : 0);
  });

  it('opens nothing to a companion DM that receives the answer', () => {
    const forSibling = { ...viewer, audienceChannelId: SIBLING_DM.channelId };
    expect(canViewerReadStoredSession(forSibling, sessions, TODAY)).toBe(false);
    expect(canViewerReadTranscriptEntry(forSibling, sessions, { channelId: TODAY, channelVisibility: 'private' }))
      .toBe(false);
  });
});
