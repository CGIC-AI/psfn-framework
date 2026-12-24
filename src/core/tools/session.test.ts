import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fromPartial, fromAny } from '@total-typescript/shoehorn';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Value } from '@sinclair/typebox/value';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import {
  readLastActiveSession,
  writeLastActiveSession,
} from '../../system/lifecycle/notifications.js';
import { SessionStore } from '../../persistence/sessions/store.js';
import { SessionManager } from '../session/manager.js';
import { createInMemoryTranscriptProjection } from '../../test-support/in-memory-transcript-projection.js';
import { createSessionTool, type UnifiedSessionToolOptions } from './session.js';
import { createMemoryCapabilities } from '../../boundary/sandbox/capabilities/memory.js';
import { runWithRequestContext } from '../../primitives/llm/request-context.js';
import {
  getDefaultTrustPolicy,
  resetRuntimeTrustPolicy,
  setRuntimeTrustPolicy,
} from '../../system/trust/runtime-policy.js';
import { CANONICAL_TOOL_SURFACE_DESCRIPTIONS } from '../agent/tool-surface/descriptions.js';

/** A primary-trust private viewer may read every channel class. */
function asPrimaryPrivateViewer<T>(fn: () => Promise<T>): Promise<T> {
  return runWithRequestContext({
    callType: 'tool',
    purpose: 'agent.turn.prompt',
    channelId: 'api:owner-console',
    viewerTrustLevel: 'primary',
    viewerChannelPrivacy: 'private',
  }, fn);
}

function makeConfig(overrides: Partial<SubstrateConfig> = {}): SubstrateConfig {
  return {
    primaryModel: 'test-model',
    primaryProvider: 'test',
    extractionModel: 'test-model',
    extractionProvider: 'test',
    discordToken: '',
    discordBotId: '',
    characterCardPath: '',
    dataDir: './data',
    databasePath: '',
    sessionHistoryBudgetPct: 6,
    memoryRetrievalBudgetPct: 2,
    sessionMessageLimit: 50,
    memoryRetrievalLimit: 15,
    extractionInterval: 5,
    primaryMaxTokens: 16384,
    extractionMaxTokens: 8192,
    maintenanceIntervalMs: 300_000,
    defaultContextWindow: 128_000,
    extractionThresholdPct: 30,
    compactionThresholdPct: 70,
    compactionEmotionalSalienceThresholdPct: 75,
    modelRoster: {
      chat: { model: 'test-model', provider: 'test', maxTokens: 16384, contextWindow: 1000 },
    },
    ...overrides,
  };
}

function toolText(result: { content: Array<{ type: string; text: string }> }): string {
  return result.content.map(entry => entry.text).join('');
}

function makeSessionToolForNewAction(
  dataDir: string,
  overrides: Partial<UnifiedSessionToolOptions> = {},
): ReturnType<typeof createSessionTool> {
  return createSessionTool({
    manager: {} as SessionManager,
    llmProvider: fromPartial({ complete: vi.fn() }),
    sessionsDir: join(dataDir, 'sessions'),
    dataDir,
    ...overrides,
  });
}

describe('session tool action=new', () => {
  it('creates a new session and switches active context', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'session-new-tool-'));
    try {
      writeLastActiveSession(dataDir, {
        sessionId: 'discord:old-session',
        channelType: 'discord',
        timestamp: 1_700_000_000_000,
      });

      const seeded: string[] = [];
      const setActiveSession = vi.fn();
      const tool = makeSessionToolForNewAction(dataDir, {
        now: () => 1_700_000_000_123,
        idFactory: () => 'api:session-test-01',
        seedSession: (sessionId) => {
          seeded.push(sessionId);
        },
        setActiveSession,
      });

      const result = await tool.execute('call-1', { action: 'new' });
      const details = result.details as {
        action: string;
        previousSessionId: string | null;
        newSessionId: string;
        newChannelType: string;
        switched: boolean;
      };

      expect(toolText(fromAny(result))).toContain('session action="new": active context switched');
      expect(details.action).toBe('new');
      expect(details.previousSessionId).toBe('discord:old-session');
      expect(details.newSessionId).toBe('api:session-test-01');
      expect(details.newChannelType).toBe('api');
      expect(details.switched).toBe(true);
      expect(seeded).toEqual(['api:session-test-01']);
      expect(setActiveSession).toHaveBeenCalledWith('api:session-test-01');

      const active = readLastActiveSession(dataDir);
      expect(active?.sessionId).toBe('api:session-test-01');
      expect(active?.channelType).toBe('api');
      expect(active?.timestamp).toBe(1_700_000_000_123);
    } finally {
      await new Promise(resolve => setTimeout(resolve, 5));
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('accepts previous session hint via metadata', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'session-new-tool-metadata-'));
    try {
      const tool = makeSessionToolForNewAction(dataDir, {
        now: () => 1_700_000_000_500,
        idFactory: () => 'api:session-test-02',
      });

      const result = await tool.execute('call-2', {
        action: 'new',
        metadata: {
          previousSessionId: 'api:hinted-session',
          previousChannelType: 'api',
          source: 'test',
        },
      });
      const details = result.details as {
        previousSessionId: string | null;
        previousChannelType: string | null;
        newSessionId: string;
      };

      expect(details.previousSessionId).toBe('api:hinted-session');
      expect(details.previousChannelType).toBe('api');
      expect(details.newSessionId).toBe('api:session-test-02');
    } finally {
      await new Promise(resolve => setTimeout(resolve, 5));
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('withholds unexpected initialization diagnostics from companion-visible output', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'session-new-tool-error-'));
    try {
      const tool = makeSessionToolForNewAction(dataDir, {
        idFactory: () => 'api:session-error',
        seedSession: () => {
          throw new Error('EACCES writing /private/runtime/session-index');
        },
      });

      const result = await tool.execute('call-internal-error', { action: 'new' });
      const text = toolText(fromAny(result));

      expect(text).toContain('[System notice]');
      expect(text).toContain('internal runtime problem');
      expect(text).toContain('tell your Partner');
      expect(text).not.toContain('EACCES');
      expect(text).not.toContain('/private/runtime');
    } finally {
      await new Promise(resolve => setTimeout(resolve, 5));
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('fails closed when invoked from background continuation context', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'session-new-tool-background-'));
    try {
      const setActiveSession = vi.fn();
      const tool = makeSessionToolForNewAction(dataDir, {
        now: () => 1_700_000_000_900,
        idFactory: () => 'api:session-test-bg',
        setActiveSession,
      });

      const result = await runWithRequestContext(
        {
          callType: 'background',
          purpose: 'agent.background.continuation',
        },
        () => tool.execute('call-bg-1', { action: 'new' }),
      );

      expect(toolText(fromAny(result))).toContain('session action="new" is unavailable during background continuation execution');
      expect((result.details as { isError?: boolean }).isError).toBe(true);
      expect(setActiveSession).not.toHaveBeenCalled();
    } finally {
      await new Promise(resolve => setTimeout(resolve, 5));
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('session tool list/resume actions', () => {
  let dir: string;
  let store: SessionStore;
  let manager: SessionManager;

  function makeTool(overrides: Partial<UnifiedSessionToolOptions> = {}): ReturnType<typeof createSessionTool> {
    return createSessionTool({
      manager,
      llmProvider: fromPartial({ complete: vi.fn() }),
      sessionsDir: join(dir, 'sessions'),
      dataDir: dir,
      ...overrides,
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'psfn-session-tools-'));
    store = new SessionStore(join(dir, 'sessions'));
    manager = new SessionManager(store, makeConfig({ dataDir: dir }));
  });

  afterEach(async () => {
    await new Promise(resolve => setTimeout(resolve, 10));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
  });

  it('session_list orders sessions by recent activity and includes metadata', async () => {
    store.append({
      channelId: 'api:b-session',
      role: 'assistant',
      content: 'B latest',
      timestamp: 3_000,
    });
    store.append({
      channelId: 'api:a-session',
      role: 'user',
      content: 'A latest',
      authorId: 'u1',
      authorName: 'Alice',
      timestamp: 3_000,
    });
    store.append({
      channelId: 'api:c-session',
      role: 'assistant',
      content: 'C older',
      timestamp: 1_000,
    });

    manager.setActiveContextSession('api:b-session');
    const tool = makeTool();
    const result = await asPrimaryPrivateViewer(() => tool.execute('list-1', { action: 'list', limit: 10 }));
    const payload = JSON.parse(toolText(result)) as {
      activeSessionId: string | null;
      count: number;
      sessions: Array<{
        sessionId: string;
        lastActivityAt: number;
        messageCount: number;
        lastRole: string;
        lastAuthorName: string | null;
        lastMessagePreview: string;
        isActive: boolean;
      }>;
    };

    expect(payload.activeSessionId).toBe('api:b-session');
    expect(payload.count).toBe(3);
    expect(payload.sessions.map(session => session.sessionId)).toEqual([
      'api:a-session',
      'api:b-session',
      'api:c-session',
    ]);
    expect(payload.sessions[0].lastActivityAt).toBe(3_000);
    expect(payload.sessions[0].messageCount).toBe(1);
    expect(payload.sessions[0].lastRole).toBe('user');
    expect(payload.sessions[0].lastAuthorName).toBe('Alice');
    expect(payload.sessions[0].lastMessagePreview).toBe('A latest');
    expect(payload.sessions[1].isActive).toBe(true);
  });

  // Regression guard: session tools may be invoked by the model mid-turn, i.e.
  // inside the admitted turn's captured-owner scope. getActiveContextSession is
  // mutable-read tripwired and throws there; the tool now resolves the owner via
  // the owner-aware getActiveContextSessionForTool, so the mutable active context
  // can never leak a different session's identity into the turn.
  it('session_list runs mid-turn under a captured owner and reports the owner, not the mutable active context', async () => {
    store.append({
      channelId: 'api:owner-session',
      role: 'user',
      content: 'owner latest',
      authorId: 'u1',
      authorName: 'Owner',
      timestamp: 3_000,
    });
    store.append({
      channelId: 'api:other-session',
      role: 'assistant',
      content: 'other session',
      timestamp: 1_000,
    });

    // The mutable active context points at a DIFFERENT api session than the
    // turn owner.
    manager.setActiveContextSession('api:other-session');

    const tool = makeTool();
    const sessionReads = manager.createCapturedSessionReads({
      logicalSessionId: 'api:owner-session',
      sourceChannelId: 'api:owner-session',
    });

    // Simulate the model invoking session_list mid-turn inside the admitted
    // owner scope. Pre-migration this threw at the mutable-read tripwire.
    const result = await sessionReads.run(
      () => asPrimaryPrivateViewer(() => tool.execute('list-captured', { action: 'list', limit: 10 })),
    );
    const payload = JSON.parse(toolText(result)) as {
      activeSessionId: string | null;
      sessions: Array<{ sessionId: string; isActive: boolean }>;
    };

    expect(payload.activeSessionId).toBe('api:owner-session');
    expect(payload.sessions.find(s => s.sessionId === 'api:owner-session')?.isActive).toBe(true);
    expect(payload.sessions.find(s => s.sessionId === 'api:other-session')?.isActive).toBe(false);
  });

  it('session_resume rejects unknown session IDs', async () => {
    const tool = makeTool();
    const result = await tool.execute('resume-1', { action: 'resume', sessionId: 'api:missing' });

    expect(toolText(result)).toContain('Session not found: api:missing');
    expect((result.details as { isError?: boolean }).isError).toBe(true);
  });

  it('session_resume switches active context and subsequent turns use the resumed session', async () => {
    store.append({
      channelId: 'api:session-one',
      role: 'assistant',
      content: 'session one',
      timestamp: 1_000,
    });
    store.append({
      channelId: 'api:session-two',
      role: 'assistant',
      content: 'session two',
      timestamp: 2_000,
    });
    manager.setActiveContextSession('api:session-one');

    const tool = makeTool({ now: () => 9_999 });
    const result = await asPrimaryPrivateViewer(
      () => tool.execute('resume-2', { action: 'resume', sessionId: 'api:session-two' }),
    );
    const payload = JSON.parse(toolText(result)) as {
      resumed: boolean;
      previousSessionId: string | null;
      session: { sessionId: string };
    };

    expect(payload.resumed).toBe(true);
    expect(payload.previousSessionId).toBe('api:session-one');
    expect(payload.session.sessionId).toBe('api:session-two');
    expect(manager.getActiveContextSession()).toBe('api:session-two');

    const persisted = readLastActiveSession(dir);
    expect(persisted?.sessionId).toBe('api:session-two');
    expect(persisted?.timestamp).toBe(9_999);

    manager.recordUserMessage('api:transient-incoming', 'continued turn', 'u1', 'User');
    expect(store.count('api:transient-incoming')).toBe(0);
    expect(store.getLastEntry('api:session-two')?.content).toBe('continued turn');
  });

  it('session_resume rejects background continuation context to avoid session leakage', async () => {
    store.append({
      channelId: 'api:session-one',
      role: 'assistant',
      content: 'session one',
      timestamp: 1_000,
    });
    store.append({
      channelId: 'api:session-two',
      role: 'assistant',
      content: 'session two',
      timestamp: 2_000,
    });
    manager.setActiveContextSession('api:session-one');

    const tool = makeTool({ now: () => 10_001 });
    const result = await runWithRequestContext(
      {
        callType: 'background',
        purpose: 'background_follow_up',
      },
      () => tool.execute('resume-bg-1', { action: 'resume', sessionId: 'api:session-two' }),
    );

    expect(toolText(result)).toContain('session action="resume" is unavailable during background continuation execution');
    expect((result.details as { isError?: boolean }).isError).toBe(true);
    expect(manager.getActiveContextSession()).toBe('api:session-one');
  });
});

describe('ICP sessions follow one privacy rule on list, search and resume (pnktt)', () => {
  // A companion DM has one privacy: its channel classification (channel label,
  // trust-policy override, else the default invite_only). List and resume
  // already gated on it; transcript search now applies it to every ICP entry
  // instead of the per-entry stamp, so a trusted room that can list, resume
  // and read the session's raw messages also finds its DM-flagged turns.
  // Public/stranger rooms still lose the session on every surface.
  const ICP_DM = 'companion-dm:aaaaaaaa-0000-4000-8000-00000000000a:bbbbbbbb-0000-4000-8000-00000000000b';
  const OTHER_ICP_DM = 'companion-dm:aaaaaaaa-0000-4000-8000-00000000000a:cccccccc-0000-4000-8000-00000000000c';
  const HUMAN_DM = 'discord:dm-partner';
  const GROUP_CHAT = 'discord:guild:friends';
  let dir: string;
  let store: SessionStore;
  let manager: SessionManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'psfn-session-icp-'));
    // The index stores a guess for an entry without a stamp, as in production.
    const index = createInMemoryTranscriptProjection();
    store = new SessionStore(join(dir, 'sessions'), { transcriptProjection: index });
    manager = new SessionManager(store, makeConfig({ dataDir: dir }), undefined, undefined, index);
    // ICP entries are stored with both visibilities in live deployments:
    // inbound sibling messages as invite_only, DM-flagged turns as private.
    store.append({
      channelId: ICP_DM,
      role: 'user',
      content: 'Sibling asks about the lighthouse ledger',
      authorId: 'companion:bbbbbbbb',
      authorName: 'Sibling',
      timestamp: 5_000,
      channelVisibility: 'invite_only',
    });
    store.append({
      channelId: ICP_DM,
      role: 'assistant',
      content: 'Reply about the lighthouse ledger from the DM turn',
      timestamp: 6_000,
      channelVisibility: 'private',
    });
    store.append({
      channelId: OTHER_ICP_DM,
      role: 'user',
      content: 'Another sibling mentions the lighthouse ledger',
      authorId: 'companion:cccccccc',
      authorName: 'Other sibling',
      timestamp: 6_500,
      channelVisibility: 'private',
    });
    // A human DM whose id carries no private prefix, recorded the way the
    // gateway records it (isDirectMessage), the companion speaking first:
    // only the stamped entry visibility marks it private.
    manager.recordAssistantMessage(HUMAN_DM, 'Good morning, how did the night go?', 'partner', true);
    manager.recordUserMessage(HUMAN_DM, 'Partner confides about the lighthouse ledger', 'partner', 'Partner', true);
    store.append({
      channelId: GROUP_CHAT,
      role: 'user',
      content: 'Group chat jokes about the lighthouse ledger',
      authorName: 'Friend',
      timestamp: 8_000,
      channelVisibility: 'invite_only',
    });
  });

  afterEach(async () => {
    resetRuntimeTrustPolicy();
    await new Promise(resolve => setTimeout(resolve, 10));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
  });

  function makeTool(): ReturnType<typeof createSessionTool> {
    return createSessionTool({
      manager,
      llmProvider: fromPartial({ complete: vi.fn() }),
      sessionsDir: join(dir, 'sessions'),
      dataDir: dir,
    });
  }

  type Room = {
    channelId: string;
    audienceChannelId?: string;
    trust: 'primary' | 'trusted' | 'regular' | 'public';
    privacy: 'private' | 'invite_only';
  };
  function asRoom<T>(room: Room, fn: () => Promise<T>): Promise<T> {
    return runWithRequestContext({
      callType: 'tool',
      purpose: 'agent.turn.prompt',
      channelId: room.channelId,
      ...(room.audienceChannelId ? { audienceChannelId: room.audienceChannelId } : {}),
      viewerTrustLevel: room.trust,
      viewerChannelPrivacy: room.privacy,
    }, fn);
  }

  async function surfaces(room: Room, sessionId: string): Promise<{
    listed: boolean;
    resumed: boolean;
    snippets: string[];
  }> {
    const list = JSON.parse(toolText(await asRoom(room, () => makeTool().execute('icp-list', { action: 'list', limit: 10 })))) as {
      sessions: Array<{ sessionId: string }>;
    };
    const search = JSON.parse(toolText(await asRoom(room, () => makeTool().execute('icp-search', {
      action: 'search', query: 'lighthouse ledger', summarize: false,
    })))) as { hits: Array<{ channelId: string; snippet: string }> };
    const resumed = await asRoom(room, () => makeTool().execute('icp-resume', { action: 'resume', sessionId }));
    return {
      listed: list.sessions.some(session => session.sessionId === sessionId),
      resumed: (resumed.details as { isError?: boolean }).isError !== true,
      snippets: search.hits.filter(hit => hit.channelId === sessionId).map(hit => hit.snippet),
    };
  }

  const rooms = [
    { room: 'owner DM', channelId: 'api:owner-console', trust: 'primary', privacy: 'private' },
    { room: 'trusted DM', channelId: 'api:trusted-friend', trust: 'trusted', privacy: 'private' },
    { room: 'trusted group', channelId: 'discord:guild:friends', trust: 'trusted', privacy: 'invite_only' },
  ] as const;

  for (const room of rooms) {
    it(`lists and finds every ICP entry from the ${room.room}`, async () => {
      const seen = await surfaces(room, ICP_DM);
      expect(seen.listed).toBe(true);
      expect(seen.resumed).toBe(false);
      expect(seen.snippets.some(snippet => snippet.includes('Sibling asks'))).toBe(true);
      expect(seen.snippets.some(snippet => snippet.includes('from the DM turn'))).toBe(true);
    });
  }

  it('withholds the ICP session on every surface when the operator classifies companion DMs private', async () => {
    const base = getDefaultTrustPolicy();
    setRuntimeTrustPolicy({
      ...base,
      channelClassification: {
        ...base.channelClassification,
        visibilityOverrides: {
          ...base.channelClassification.visibilityOverrides,
          prefix: { 'companion-dm:': { privacy: 'private', broadcast: false } },
        },
      },
    });
    const trusted = await surfaces(rooms[1], ICP_DM);
    expect(trusted).toEqual({ listed: false, resumed: false, snippets: [] });
    const owner = await surfaces(rooms[0], ICP_DM);
    expect(owner.listed).toBe(true);
    expect(owner.snippets).toHaveLength(2);
  });

  it('never surfaces private human-DM content in an ICP conversation, whatever the sibling trust', async () => {
    // Primary trust in a private room would otherwise clear the confidential ceiling.
    const icpRoom: Room = { channelId: ICP_DM, trust: 'primary', privacy: 'private' };
    const search = JSON.parse(toolText(await asRoom(icpRoom, () => makeTool().execute('icp-search', {
      action: 'search', query: 'lighthouse ledger', summarize: false,
    })))) as { hits: Array<{ channelId: string; snippet: string }>; gatedOutCount: number };
    const channels = search.hits.map(hit => hit.channelId);
    expect(channels).not.toContain(HUMAN_DM);
    expect(JSON.stringify(search)).not.toContain('Partner confides');
    expect(search.gatedOutCount).toBe(1);
    // Group chat and companion-to-companion DM content stays shareable.
    expect(channels).toEqual(expect.arrayContaining([ICP_DM, OTHER_ICP_DM, GROUP_CHAT]));
  });

  // A human DM whose id carries no private prefix is gated on its stored
  // private stamp on every surface, exactly as transcript search gates its
  // entries (psfn-framework-bioqw).
  async function humanDmSurfaces(room: Room): Promise<{
    listed: boolean;
    resumed: boolean;
    searched: boolean;
    messagesRead: boolean;
    focusStarted: boolean;
  }> {
    const seen = await surfaces(room, HUMAN_DM);
    const memory = createMemoryCapabilities({
      llmProvider: fromPartial({ complete: vi.fn() }),
      embeddingService: null,
      memoryStore: null,
      sessionManager: manager,
      pushEvidence: () => undefined,
    });
    const messagesRead = await asRoom(room, async () => {
      try {
        return memory.session_messages(HUMAN_DM, 10).some(entry => entry.content.includes('Partner confides'));
      } catch (error) {
        expect(String(error)).toContain('not readable from this conversation');
        return false;
      }
    });
    const focus = await asRoom(room, () => makeTool().execute('dm-focus', {
      action: 'start_focus', scope: 'Partner check-in', channelId: HUMAN_DM,
    }));
    const focusStarted = (focus.details as { isError?: boolean }).isError !== true;
    if (focusStarted) manager.completeFocusSession(HUMAN_DM, 'done');
    return {
      listed: seen.listed,
      resumed: seen.resumed,
      searched: seen.snippets.length > 0,
      messagesRead,
      focusStarted,
    };
  }

  const withheldFrom: Array<{ room: string; viewer: Room }> = [
    { room: 'a trusted DM', viewer: { channelId: 'api:trusted-friend', trust: 'trusted', privacy: 'private' } },
    { room: 'a trusted group', viewer: { channelId: GROUP_CHAT, trust: 'trusted', privacy: 'invite_only' } },
    { room: 'a primary-trust ICP conversation', viewer: { channelId: ICP_DM, trust: 'primary', privacy: 'private' } },
  ];
  for (const { room, viewer } of withheldFrom) {
    it(`withholds a private-stored human DM from ${room} on list, resume, session_messages, focus and search`, async () => {
      expect(await humanDmSurfaces(viewer)).toEqual({
        listed: false, resumed: false, searched: false, messagesRead: false, focusStarted: false,
      });
    });
  }

  it('withholds a session of unknown privacy from an ICP conversation on list, resume and search (2dkv1)', async () => {
    // Neither a stamp nor a channel label: the derived default says invite_only, a human DM looks the same.
    const unknown = 'discord:100000000000000001';
    store.append({
      channelId: unknown,
      role: 'user',
      content: 'Someone writes about the lighthouse ledger',
      authorName: 'Someone',
      timestamp: 9_000,
    });
    const icpRoom: Room = { channelId: ICP_DM, trust: 'primary', privacy: 'private' };
    expect(await surfaces(icpRoom, unknown)).toEqual({ listed: false, resumed: false, snippets: [] });
    const owner = await surfaces(rooms[0], unknown);
    expect(owner.listed && owner.snippets.length === 1).toBe(true);

    // A worker runs in a channel of its own but answers into the conversation that spawned it.
    const worker: Room = { channelId: 'subagent:worker', trust: 'regular', privacy: 'invite_only' };
    expect(await surfaces({ ...worker, audienceChannelId: ICP_DM }, unknown))
      .toEqual({ listed: false, resumed: false, snippets: [] });
    const ownersWorker = await surfaces({ ...worker, audienceChannelId: rooms[0].channelId }, unknown);
    expect(ownersWorker.listed && ownersWorker.snippets.length === 1).toBe(true);
  });

  describe('the words of a human DM that carry no stamp, or a wrong one', () => {
    const NOTES_ONLY = 'discord:100000000000000003';
    const SECRET = 'cried over the lighthouse ledger';
    const icpRooms: Room[] = [
      { channelId: ICP_DM, trust: 'primary', privacy: 'private' },
      { channelId: ICP_DM, trust: 'regular', privacy: 'invite_only' },
      { channelId: 'subagent:worker', audienceChannelId: ICP_DM, trust: 'primary', privacy: 'private' },
      { channelId: 'internal:reflection:sleeptime-review', audienceChannelId: ICP_DM, trust: 'primary', privacy: 'private' },
    ];
    beforeEach(() => {
      // An outbound message whose sender left the direct-message flag out.
      manager.recordAssistantMessage(HUMAN_DM, `You ${SECRET} (assistant)`, 'partner');
      // An entry of the time before notes were stamped.
      store.append({ channelId: HUMAN_DM, role: 'system', content: `The partner ${SECRET} (old note)`, timestamp: 7_500 });
      // The note of the morning lane.
      manager.appendContextSystemNote(HUMAN_DM, `The partner ${SECRET} (new note)`, 'temporal_wakeup_morning');
      // A conversation about which nothing is known but such a note.
      manager.appendContextSystemNote(NOTES_ONLY, `The partner ${SECRET} (only note)`, 'temporal_wakeup_morning');
    });

    async function found(room: Room): Promise<Record<'search' | 'grep' | 'sandbox', string>> {
      const memory = createMemoryCapabilities({
        llmProvider: fromPartial({ complete: vi.fn(async () => { throw new Error('no model here'); }) }),
        embeddingService: null, memoryStore: null, sessionManager: manager, pushEvidence: () => undefined,
      });
      return asRoom(room, async () => ({
        search: toolText(await makeTool().execute('s', { action: 'search', query: 'lighthouse ledger', limit: 25 })),
        grep: toolText(await makeTool().execute('g', { action: 'grep', pattern: 'lighthouse ledger', limit: 50 })),
        sandbox: JSON.stringify(await memory.session_search('lighthouse ledger', 25)),
      }));
    }

    it.each(icpRooms)('stay out of a companion chat ($channelId, $trust)', async room => {
      for (const text of Object.values(await found(room))) {
        expect(text).not.toContain(SECRET);
        expect(text).toContain('Sibling asks about the lighthouse ledger');
        expect(text).toContain('Group chat jokes');
      }
    });

    it('are found by the owner in private', async () => {
      for (const text of Object.values(await found(rooms[0]))) {
        for (const which of ['assistant', 'old note', 'new note', 'only note']) expect(text).toContain(`${SECRET} (${which})`);
      }
    });

    it('stamps a note with what is known about its conversation, never with a guess', () => {
      manager.appendContextSystemNote(GROUP_CHAT, 'A note for the room');
      manager.appendContextSystemNote('api:owner-console', 'A note for the console');
      const stampOf = (channelId: string) => store.getRecent(channelId, 1)[0]?.channelVisibility;
      expect(stampOf(HUMAN_DM)).toBe('private');
      expect(stampOf(GROUP_CHAT)).toBe('invite_only');
      expect(stampOf('api:owner-console')).toBe('private');
      expect(stampOf(NOTES_ONLY)).toBeUndefined();
      // What is known after a reset is what the retired session knew.
      manager.resetSourceChannelSession({ sourceChannelId: HUMAN_DM, reason: 'start over' });
      manager.appendContextSystemNote(HUMAN_DM, 'A note for the fresh session');
      expect(manager.getRecentSessionEntries(HUMAN_DM, 1)[0]?.channelVisibility).toBe('private');
    });
  });

  // A resumed session becomes the active one, and every api: and terminal:
  // message is then written into it, word for word.
  const receivers = [
    { what: 'a companion chat', sessionId: ICP_DM, readers: [{ channelId: ICP_DM, trust: 'regular', privacy: 'invite_only' }] },
    { what: 'a group room', sessionId: GROUP_CHAT, readers: [] },
    { what: 'the direct message of somebody else', sessionId: HUMAN_DM, readers: [] },
  ] satisfies Array<{ what: string; sessionId: string; readers: Room[] }>;
  it.each(receivers)('never lets the words of the owner console into $what by resuming it', async ({ sessionId, readers }) => {
    for (const room of [rooms[0], ...readers]) {
      const result = await asRoom(room, () => makeTool().execute('resume', { action: 'resume', sessionId }));
      manager.recordUserMessage('api:owner-console', 'Tell nobody about the clinic appointment', 'partner', 'Partner', true);
      const received = await manager.buildContext(sessionId, 'SYSTEM', '');
      expect(JSON.stringify(received.messages)).not.toContain('clinic appointment');
      expect(toolText(result)).toBe(
        `session action="resume" refused: ${sessionId} cannot become the active session, because only api: and terminal: `
        + 'sessions can; read it with session action="search" or action="grep".',
      );
      expect(readLastActiveSession(dir)).toBeNull();
    }
  });

  it('refuses to resume a companion chat by the id it got after a reset', async () => {
    const { newLogicalSessionId } = manager.resetSourceChannelSession({ sourceChannelId: ICP_DM, reason: 'start over' });
    manager.recordUserMessage(ICP_DM, 'Are you there?', 'companion:bbbbbbbb', 'Sibling', true);
    const result = await asRoom(rooms[0], () => makeTool().execute('resume', { action: 'resume', sessionId: newLogicalSessionId }));
    expect(toolText(result)).toContain('cannot become the active session');
    expect(manager.getActiveContextSession()).toBeNull();
  });

  it('gates raw messages of a DM that holds only private system notes on their stamp', async () => {
    store.append({
      channelId: 'discord:dm-notes-only',
      role: 'system',
      content: 'Private note about the partner',
      timestamp: 9_500,
      channelVisibility: 'private',
    });
    const memory = createMemoryCapabilities({
      llmProvider: fromPartial({ complete: vi.fn() }),
      embeddingService: null,
      memoryStore: null,
      sessionManager: manager,
      pushEvidence: () => undefined,
    });
    const trustedGroup: Room = { channelId: GROUP_CHAT, trust: 'trusted', privacy: 'invite_only' };
    await asRoom(trustedGroup, async () => {
      expect(() => memory.session_messages('discord:dm-notes-only', 10)).toThrow('not readable from this conversation');
    });
    await asRoom(rooms[0], async () => {
      expect(memory.session_messages('discord:dm-notes-only', 10).map(entry => entry.content))
        .toContain('Private note about the partner');
    });
  });

  it('never loosens a session past its channel classification when its entries carry a laxer stamp', async () => {
    // api: classifies private; an adapter-declared invite_only stamp on its
    // entries must not make the session listable or resumable elsewhere.
    store.append({
      channelId: 'api:partner-console',
      role: 'user',
      content: 'Console note',
      authorName: 'Partner',
      timestamp: 9_000,
      channelVisibility: 'invite_only',
    });
    const trustedGroup: Room = { channelId: GROUP_CHAT, trust: 'trusted', privacy: 'invite_only' };
    const seen = await surfaces(trustedGroup, 'api:partner-console');
    expect({ listed: seen.listed, resumed: seen.resumed }).toEqual({ listed: false, resumed: false });
  });

  it('keeps a private-stored human DM readable for the owner in private on every surface', async () => {
    expect(await humanDmSurfaces(rooms[0])).toEqual({
      listed: true, resumed: false, searched: true, messagesRead: true, focusStarted: true,
    });
  });

  it('withholds the ICP session from a public/stranger room (expected)', async () => {
    const list = JSON.parse(toolText(await runWithRequestContext({
      callType: 'tool', purpose: 'agent.turn.prompt', channelId: 'api:stranger', viewerTrustLevel: 'public', viewerChannelPrivacy: 'private',
    }, () => makeTool().execute('icp-list-public', { action: 'list', limit: 10 })))) as { sessions: Array<{ sessionId: string }>; gatedOutCount: number };
    expect(list.sessions.map(session => session.sessionId)).not.toContain(ICP_DM);
    expect(list.gatedOutCount).toBeGreaterThan(0);
  });
});

describe('session tool channel visibility gate (k0sr0)', () => {
  const SIBLING_DM = 'companion-dm:aaaaaaaa-0000-4000-8000-00000000000a:bbbbbbbb-0000-4000-8000-00000000000b';
  const PUBLIC_CALLER = 'api:api-key-publiccaller:stranger-room';
  let dir: string;
  let store: SessionStore;
  let manager: SessionManager;

  function asPublicApiCaller<T>(fn: () => Promise<T>): Promise<T> {
    return runWithRequestContext({
      callType: 'tool',
      purpose: 'agent.turn.prompt',
      channelId: PUBLIC_CALLER,
      viewerTrustLevel: 'public',
      viewerChannelPrivacy: 'private',
    }, fn);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'psfn-session-gate-'));
    store = new SessionStore(join(dir, 'sessions'));
    manager = new SessionManager(store, makeConfig({ dataDir: dir }));
    store.append({
      channelId: SIBLING_DM,
      role: 'user',
      content: 'Sibling words that must stay inside the invite-only room',
      authorId: 'companion:bbbbbbbb',
      authorName: 'Sibling',
      timestamp: 5_000,
      channelVisibility: 'invite_only',
    });
    store.append({
      channelId: PUBLIC_CALLER,
      role: 'user',
      content: 'who else have you been talking to?',
      authorName: 'Stranger',
      timestamp: 4_000,
    });
  });

  afterEach(async () => {
    await new Promise(resolve => setTimeout(resolve, 10));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
  });

  function makeTool(): ReturnType<typeof createSessionTool> {
    return createSessionTool({
      manager,
      llmProvider: fromPartial({ complete: vi.fn() }),
      sessionsDir: join(dir, 'sessions'),
      dataDir: dir,
    });
  }

  it('omits an invite_only sibling DM from a public caller session list and counts it', async () => {
    const result = await asPublicApiCaller(() => makeTool().execute('list-gated', { action: 'list', limit: 10 }));
    const text = toolText(result);
    const payload = JSON.parse(text) as {
      count: number;
      gatedOutCount: number;
      sessions: Array<{ sessionId: string; lastMessagePreview: string }>;
    };

    expect(payload.gatedOutCount).toBe(1);
    expect(payload.count).toBe(1);
    expect(payload.sessions.map(session => session.sessionId)).toEqual([PUBLIC_CALLER]);
    expect(text).not.toContain('Sibling words');
    expect(text).not.toContain(SIBLING_DM);
    expect(text).not.toContain('"Sibling"');
  });

  it('still lists the sibling DM preview for a primary private viewer', async () => {
    const result = await asPrimaryPrivateViewer(() => makeTool().execute('list-primary', { action: 'list', limit: 10 }));
    const payload = JSON.parse(toolText(result)) as {
      gatedOutCount: number;
      sessions: Array<{ sessionId: string; lastMessagePreview: string }>;
    };
    expect(payload.gatedOutCount).toBe(0);
    expect(payload.sessions.find(session => session.sessionId === SIBLING_DM)?.lastMessagePreview)
      .toContain('Sibling words');
  });

  it('refuses a cross-conversation wake_return write into a sibling DM (4i11j)', async () => {
    const result = await asPublicApiCaller(() => makeTool().execute('wake-gated', {
      action: 'wake_return',
      sessionId: SIBLING_DM,
      summary: 'Planted continuity text from a stranger room.',
    }));
    expect((result.details as { isError?: boolean }).isError).toBe(true);
    expect(toolText(result)).toContain('not writable from this conversation');
    expect(manager.listSessionContinuityArtifacts(SIBLING_DM, { kind: 'wake_return' })).toEqual([]);
  });

  it('refuses a wake_return write into an unknown session the caller cannot read (4i11j)', async () => {
    const result = await asPublicApiCaller(() => makeTool().execute('wake-unknown', {
      action: 'wake_return',
      sessionId: 'api:someone-else-room',
      summary: 'Planted continuity text.',
    }));
    expect((result.details as { isError?: boolean }).isError).toBe(true);
    expect(manager.listSessionContinuityArtifacts('api:someone-else-room', { kind: 'wake_return' })).toEqual([]);
  });

  it('refuses to resume a sibling DM from a public caller without echoing its content', async () => {
    const result = await asPublicApiCaller(() => makeTool().execute('resume-gated', {
      action: 'resume',
      sessionId: SIBLING_DM,
    }));
    const text = toolText(result);
    expect((result.details as { isError?: boolean }).isError).toBe(true);
    expect(text).toContain('not readable from this conversation');
    expect(text).not.toContain('Sibling words');
    expect(readLastActiveSession(dir)?.sessionId).not.toBe(SIBLING_DM);
  });
});

describe('unified session tool', () => {

class InMemoryTranscriptSearch {
  private readonly entries: Array<{
    channelId: string;
    role: 'user' | 'assistant' | 'system' | 'tool';
    content: string;
    timestamp: number;
    channelVisibility: 'private' | 'invite_only' | 'public' | 'broadcast';
  }> = [];

  record(entry: {
    channelId: string;
    role: 'user' | 'assistant' | 'system' | 'tool';
    content: string;
    timestamp: number;
    channelVisibility: 'private' | 'invite_only' | 'public' | 'broadcast';
  }): void {
    this.entries.push(entry);
  }

  async searchByKeywords(query: string, limit = 10) {
    const needle = query.toLowerCase();
    return this.entries
      .filter(entry => entry.content.toLowerCase().includes(needle))
      .slice(0, limit)
      .map((entry, index) => ({
        channelId: entry.channelId,
        messageId: index + 1,
        role: entry.role,
        content: entry.content,
        timestamp: entry.timestamp,
        channelVisibility: entry.channelVisibility,
        score: 1,
        snippet: entry.content,
      }));
  }
}

  let dir: string;
  let store: SessionStore;
  let manager: SessionManager;
  let transcriptSearch: InMemoryTranscriptSearch;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'psfn-session-unified-tools-'));
    store = new SessionStore(join(dir, 'sessions'));
    transcriptSearch = new InMemoryTranscriptSearch();
    const originalAppend = store.append.bind(store);
    store.append = ((entry: Parameters<SessionStore['append']>[0]) => {
      transcriptSearch.record({
        channelId: entry.channelId,
        role: entry.role,
        content: entry.content,
        timestamp: entry.timestamp,
        channelVisibility: entry.channelVisibility,
      });
      return originalAppend(entry);
    }) as SessionStore['append'];
    manager = new SessionManager(store, makeConfig({ dataDir: dir }), undefined, undefined, transcriptSearch);
  });

  afterEach(async () => {
    await new Promise(resolve => setTimeout(resolve, 10));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 10 });
  });

  it('defaults to list and dispatches new/resume actions through one tool surface', async () => {
    store.append({
      channelId: 'api:session-one',
      role: 'assistant',
      content: 'session one',
      timestamp: 1_000,
    });
    store.append({
      channelId: 'api:session-two',
      role: 'assistant',
      content: 'session two',
      timestamp: 2_000,
    });
    manager.setActiveContextSession('api:session-one');
    writeLastActiveSession(dir, {
      sessionId: 'api:session-one',
      channelType: 'api',
      timestamp: 8_000,
    });

    const tool = createSessionTool({
      manager,
      llmProvider: fromPartial({
        complete: vi.fn(async () => ({
          content: 'unused',
          toolCalls: [],
          model: 'mock',
          inputTokens: 1,
          outputTokens: 1,
          stopReason: 'stop',
        })),
      }),
      sessionsDir: join(dir, 'sessions'),
      dataDir: dir,
      now: () => 9_999,
      idFactory: () => 'api:session-unified-new',
      setActiveSession: (sessionId) => manager.setActiveContextSession(sessionId),
      seedSession: (sessionId) => {
        manager.initializeExplicitSession(
          sessionId,
          'Session initialized via session action=new.',
        );
      },
    });

    expect(tool.name).toBe('session');
    expect(tool.label).toBe('session');
    expect(tool.description).toBe(CANONICAL_TOOL_SURFACE_DESCRIPTIONS.session);
    expect(tool.description).toMatch(/action=new\s*\(\[metadata\]\)/u);
    expect(tool.description).not.toMatch(/action=new[^\n]*\breason\b/u);
    expect(Value.Check((fromAny(tool)).parameters, { action: 'session_resume', sessionId: 'api:session-two' })).toBe(false);
    expect(Value.Check((fromAny(tool)).parameters, { action: 'focus_start', scope: 'diagnose' })).toBe(false);

    const missingAction = await asPrimaryPrivateViewer(() => tool.execute('session-missing-action', {}));
    expect((missingAction.details as { isError?: boolean }).isError).toBe(true);
    expect(toolText(missingAction)).toContain('action is required');

    const listed = await asPrimaryPrivateViewer(() => tool.execute('session-list', { action: 'list' }));
    const listedPayload = JSON.parse(toolText(listed)) as {
      activeSessionId: string | null;
      sessions: Array<{ sessionId: string }>;
    };
    expect(listedPayload.activeSessionId).toBe('api:session-one');
    expect(listedPayload.sessions.map((session) => session.sessionId)).toEqual([
      'api:session-two',
      'api:session-one',
    ]);

    const created = await tool.execute('session-new', { action: 'new' });
    const createdDetails = created.details as {
      newSessionId: string;
      previousSessionId: string | null;
    };
    expect(createdDetails.previousSessionId).toBe('api:session-one');
    expect(createdDetails.newSessionId).toBe('api:session-unified-new');
    expect(store.getLastEntry('api:session-unified-new')?.content).toBe('Session initialized via session action=new.');

    const resumed = await asPrimaryPrivateViewer(() => tool.execute('session-resume', {
      action: 'resume',
      sessionId: 'api:session-two',
    }));
    const resumedPayload = JSON.parse(toolText(resumed)) as {
      resumed: boolean;
      previousSessionId: string | null;
      session: { sessionId: string };
    };
    expect(resumedPayload.resumed).toBe(true);
    expect(resumedPayload.previousSessionId).toBe('api:session-unified-new');
    expect(resumedPayload.session.sessionId).toBe('api:session-two');
    expect(manager.getActiveContextSession()).toBe('api:session-two');
  });

  it('session_new initializes its explicit target without crossing the captured turn owner', async () => {
    manager.setActiveContextSession('api:owner-session');
    const tool = createSessionTool({
      manager,
      llmProvider: fromPartial({ complete: vi.fn() }),
      sessionsDir: join(dir, 'sessions'),
      dataDir: dir,
      now: () => 10_000,
      idFactory: () => 'api:session-captured-new',
      setActiveSession: (sessionId) => manager.setActiveContextSession(sessionId),
      seedSession: (sessionId) => {
        manager.initializeExplicitSession(
          sessionId,
          'Session initialized via session action=new.',
        );
      },
    });
    const sessionReads = manager.createCapturedSessionReads({
      logicalSessionId: 'api:owner-session',
      sourceChannelId: 'api:owner-session',
    });

    const result = await sessionReads.run(
      () => tool.execute('new-captured', { action: 'new' }),
    );

    expect((result.details as { newSessionId?: string }).newSessionId)
      .toBe('api:session-captured-new');
    expect(store.getLastEntry('api:session-captured-new')?.content)
      .toBe('Session initialized via session action=new.');
    expect(store.count('api:owner-session')).toBe(0);
  });

  it('records wake-return continuity artifacts through the unified tool', async () => {
    store.append({
      channelId: 'api:session-one',
      role: 'assistant',
      content: 'We paused mid-refactor.',
      timestamp: 1_000,
    });
    manager.setActiveContextSession('api:session-one');

    const tool = createSessionTool({
      manager,
      llmProvider: fromPartial({
        complete: vi.fn(async () => ({
          content: 'unused',
          toolCalls: [],
          model: 'mock',
          inputTokens: 1,
          outputTokens: 1,
          stopReason: 'stop',
        })),
      }),
      sessionsDir: join(dir, 'sessions'),
      dataDir: dir,
      now: () => Date.parse('2026-04-01T12:00:00.000Z'),
    });

    expect(Value.Check((fromAny(tool)).parameters, {
      action: 'wake_return',
      summary: 'Paused mid-refactor with tests still pending.',
      nextAnchor: 'Resume with the runtime-context test.',
      facets: ['task'],
    })).toBe(true);

    // The turn's own conversation may always record its wake-return.
    const result = await runWithRequestContext({
      callType: 'tool',
      purpose: 'agent.turn.prompt',
      channelId: 'api:session-one',
      viewerTrustLevel: 'regular',
      viewerChannelPrivacy: 'private',
    }, () => tool.execute('session-wake-return', {
      action: 'wake_return',
      summary: 'Paused mid-refactor with tests still pending.',
      nextAnchor: 'Resume with the runtime-context test.',
      facets: ['task'],
    }));
    const payload = JSON.parse(toolText(result)) as {
      action: string;
      recorded: boolean;
      artifact: {
        sessionId: string;
        kind: string;
        occasion: string;
        summary: string;
        nextAnchor: string;
        createdAt: string;
      };
    };

    expect(payload).toMatchObject({
      action: 'wake_return',
      recorded: true,
      artifact: {
        sessionId: 'api:session-one',
        kind: 'wake_return',
        occasion: 'return',
        summary: 'Paused mid-refactor with tests still pending.',
        nextAnchor: 'Resume with the runtime-context test.',
        createdAt: '2026-04-01T12:00:00.000Z',
      },
    });
    expect(manager.listSessionContinuityArtifacts('api:session-one', { kind: 'wake_return' })[0])
      .toMatchObject(payload.artifact);
  });

  it('dispatches transcript lookup actions through the unified tool', async () => {
    store.append({
      channelId: 'api:public-session',
      role: 'assistant',
      content: 'Project Orion is on the public roadmap.',
      timestamp: 1_000,
      channelVisibility: 'public',
    });
    store.append({
      channelId: 'api:private-session',
      role: 'assistant',
      content: 'Project Orion includes private deployment details.',
      timestamp: 2_000,
      channelVisibility: 'private',
    });

    const runRipgrep = vi.fn(async () => ({
      matches: [{
        filePath: '20260325_api-public_user_000001.jsonl',
        lineNumber: 10,
        lineText: JSON.stringify({
          type: 'message',
          id: 7,
          channelId: 'api:public-session',
          role: 'assistant',
          content: 'Exact Orion launch date is still public.',
          timestamp: 5_000,
          channelVisibility: 'public',
          authorName: 'Companion',
        }),
      }],
      truncated: false,
    }));
    const llmProvider = fromPartial({
      complete: vi.fn(async () => ({
        content: 'Scoped Orion summary.',
        toolCalls: [],
        model: 'mock',
        inputTokens: 1,
        outputTokens: 1,
        stopReason: 'stop',
      })),
    });
    const tool = createSessionTool({
      manager,
      llmProvider,
      sessionsDir: join(dir, 'sessions'),
      runRipgrep,
      dataDir: dir,
    });

    const searchResult = await runWithRequestContext(
      {
        callType: 'tool',
        purpose: 'agent.turn.prompt',
        channelId: 'api:public-search',
        viewerTrustLevel: 'regular',
        viewerChannelPrivacy: 'public',
      },
      () => tool.execute('session-search', {
        action: 'search',
        query: 'Project Orion',
        summarize: true,
      }),
    );
    const searchPayload = JSON.parse(toolText(searchResult)) as {
      totalHits: number;
      gatedOutCount: number;
      summary: string;
      hits: Array<{ channelId: string }>;
    };
    expect(searchPayload.totalHits).toBe(2);
    expect(searchPayload.gatedOutCount).toBe(1);
    expect(searchPayload.hits.map((hit) => hit.channelId)).toEqual(['api:public-session']);
    expect(searchPayload.summary).toBe('Scoped Orion summary.');

    const grepResult = await runWithRequestContext(
      {
        callType: 'tool',
        purpose: 'agent.turn.prompt',
        channelId: 'api:public-search',
        viewerTrustLevel: 'regular',
        viewerChannelPrivacy: 'public',
      },
      () => tool.execute('session-grep', {
        action: 'grep',
        pattern: 'Orion launch date',
      }),
    );
    const grepPayload = JSON.parse(toolText(grepResult)) as {
      hits: Array<{ channelId: string; snippet: string }>;
    };
    expect(runRipgrep).toHaveBeenCalledTimes(1);
    expect(grepPayload.hits).toHaveLength(1);
    expect(grepPayload.hits[0]?.channelId).toBe('api:public-session');
    expect(grepPayload.hits[0]?.snippet).toContain('Orion launch date');
  });

  it('dispatches focus lifecycle actions through the unified tool', async () => {
    const llmProvider = fromPartial({
      complete: vi.fn(async () => ({
        content: 'Focus Summary\n- Captured actionable findings from diagnostics.\nOpen questions: none',
        toolCalls: [],
        model: 'mock-context',
        inputTokens: 25,
        outputTokens: 30,
        stopReason: 'stop',
      })),
    });
    const tool = createSessionTool({
      manager,
      llmProvider,
      sessionsDir: join(dir, 'sessions'),
      dataDir: dir,
    });

    store.append({
      channelId: 'api:focus-context',
      role: 'user',
      content: 'Pre-focus baseline context should remain.',
      authorId: 'u1',
      authorName: 'User',
      timestamp: 1_000,
    });

    const started = await runWithRequestContext(
      { callType: 'tool', purpose: 'agent.turn', channelId: 'api:focus-context' },
      () => tool.execute('focus-start', {
        action: 'start_focus',
        scope: 'Diagnose context compaction behavior',
      }),
    );
    expect(toolText(fromAny(started))).toContain('start_focus: tracking');

    store.append({
      channelId: 'api:focus-context',
      role: 'assistant',
      content: 'Focus step finding to compact later.',
      timestamp: 2_000,
    });
    manager.recordFocusEvidence('api:focus-context', [{
      source: 'llm_query',
      query: 'compaction threshold',
      snippet: 'Compaction should aggressively collapse old context after focus completion.',
      resultCount: 1,
      timestamp: 3_000,
    }]);

    const completed = await runWithRequestContext(
      { callType: 'tool', purpose: 'agent.turn', channelId: 'api:focus-context', requestId: 'req-focus-2' },
      () => tool.execute('focus-complete', {
        action: 'complete_focus',
        conclusion: 'Persist the durable finding and compact the raw focused range.',
      }),
    );
    expect(toolText(fromAny(completed))).toContain('complete_focus: persisted knowledge block');
    expect((llmProvider.complete as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });
});
