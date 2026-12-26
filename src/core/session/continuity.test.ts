import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { UserContinuityStore, parseContinuityEntryProvenance } from './continuity.js';
import { SessionStore } from '../../persistence/sessions/store.js';
import { SessionManager } from './manager.js';
import { createUserContinuityPort } from './cross-channel-continuity-port.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { DEFAULT_COMPANION_ID } from '../identity/companion-naming.js';
import * as journalUtils from '../../persistence/journals/journal-utils.js';
import { recordFileIo } from '../../test-support/recorded-file-io.js';

function makeConfig(overrides?: Partial<SubstrateConfig>): SubstrateConfig {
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
    sessionMessageLimit: 50,
    memoryRetrievalLimit: 15,
    extractionInterval: 5,
    primaryMaxTokens: 16384,
    extractionMaxTokens: 8192,
    maintenanceIntervalMs: 300_000,
    defaultContextWindow: 128_000,
    extractionThresholdPct: 30,
    compactionThresholdPct: 70,
    modelRoster: {
      chat: { model: 'test-model', provider: 'test', maxTokens: 16384, contextWindow: 128_000 },
    },
    ...overrides,
  };
}

function wireTestContinuity(manager: SessionManager, store: UserContinuityStore): void {
  manager.continuityStore = store;
  manager.crossChannelContinuity = createUserContinuityPort(store, () => [], () => true);
}

describe('UserContinuityStore', () => {
  let dir: string;
  let store: UserContinuityStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'psfn-continuity-'));
    store = new UserContinuityStore(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('appends and retrieves entries for a user', () => {
    store.append('user1', {
      channelId: 'ch1',
      role: 'user',
      content: 'Hello from channel 1',
      authorId: 'user1',
      authorName: 'Alice',
      timestamp: 1000,
      originChannelId: 'ch1',
    });

    store.append('user1', {
      channelId: 'ch2',
      role: 'user',
      content: 'Hello from channel 2',
      authorId: 'user1',
      authorName: 'Alice',
      timestamp: 2000,
      originChannelId: 'ch2',
    });

    const entries = store.getRecent('user1', 10);
    expect(entries).toHaveLength(2);
    expect(entries[0].content).toBe('Hello from channel 1');
    expect(entries[0].originChannelId).toBe('ch1');
    expect(entries[1].content).toBe('Hello from channel 2');
    expect(entries[1].originChannelId).toBe('ch2');
  });

  it('persists continuity provenance metadata on stored entries', () => {
    store.append('user1', {
      channelId: 'api:source',
      role: 'user',
      content: 'Provenance test',
      authorId: 'user1',
      authorName: 'Alice',
      timestamp: 1000,
      originChannelId: 'api:source',
      channelVisibility: 'private',
    });

    const entry = store.getRecent('user1', 10)[0];
    expect(entry).toBeDefined();
    expect(parseContinuityEntryProvenance(entry!.metadata)).toEqual({
      kind: 'continuity',
      continuityUserId: 'user1',
      sourceChannelId: 'api:source',
      sourceVisibility: 'private',
      sourceRole: 'user',
      recordedAt: 1000,
    });
  });

  it('excludes entries from a specific channel', () => {
    store.append('user1', {
      channelId: 'ch1',
      role: 'user',
      content: 'In ch1',
      authorId: 'user1',
      authorName: 'Alice',
      timestamp: 1000,
      originChannelId: 'ch1',
    });

    store.append('user1', {
      channelId: 'ch2',
      role: 'user',
      content: 'In ch2',
      authorId: 'user1',
      authorName: 'Alice',
      timestamp: 2000,
      originChannelId: 'ch2',
    });

    const filtered = store.getRecent('user1', 10, 'ch1');
    expect(filtered).toHaveLength(1);
    expect(filtered[0].originChannelId).toBe('ch2');
  });

  it('excludes entries from a specific channel when originChannelId is missing', () => {
    store.append('user1', {
      channelId: 'ch1',
      role: 'user',
      content: 'Legacy entry without origin channel',
      authorId: 'user1',
      authorName: 'Alice',
      timestamp: 1000,
    });

    store.append('user1', {
      channelId: 'ch2',
      role: 'user',
      content: 'In ch2',
      authorId: 'user1',
      authorName: 'Alice',
      timestamp: 2000,
      originChannelId: 'ch2',
    });

    const filtered = store.getRecent('user1', 10, 'ch1');
    expect(filtered).toHaveLength(1);
    expect(filtered[0].content).toBe('In ch2');
  });

  it('limits the number of returned entries', () => {
    for (let i = 0; i < 10; i++) {
      store.append('user1', {
        channelId: `ch${i}`,
        role: 'user',
        content: `Message ${i}`,
        timestamp: i * 1000,
        originChannelId: `ch${i}`,
      });
    }

    const entries = store.getRecent('user1', 3);
    expect(entries).toHaveLength(3);
    expect(entries[0].content).toBe('Message 7');
  });

  it('caps in-memory entries at maxEntries', () => {
    const smallStore = new UserContinuityStore(dir, 5);
    for (let i = 0; i < 10; i++) {
      smallStore.append('user1', {
        channelId: `ch${i}`,
        role: 'user',
        content: `Message ${i}`,
        timestamp: i * 1000,
        originChannelId: `ch${i}`,
      });
    }

    expect(smallStore.count('user1')).toBe(5);
    const entries = smallStore.getRecent('user1', 10);
    expect(entries).toHaveLength(5);
    expect(entries[0].content).toBe('Message 5');
  });

  it('isolates users', () => {
    store.append('user1', {
      channelId: 'ch1',
      role: 'user',
      content: 'Alice msg',
      timestamp: 1000,
      originChannelId: 'ch1',
    });

    store.append('user2', {
      channelId: 'ch1',
      role: 'user',
      content: 'Bob msg',
      timestamp: 2000,
      originChannelId: 'ch1',
    });

    expect(store.getRecent('user1', 10)).toHaveLength(1);
    expect(store.getRecent('user2', 10)).toHaveLength(1);
    expect(store.count('user1')).toBe(1);
    expect(store.count('user2')).toBe(1);
  });

  it('persists data across store instances', () => {
    store.append('user1', {
      channelId: 'ch1',
      role: 'user',
      content: 'Persistent msg',
      authorId: 'user1',
      authorName: 'Alice',
      timestamp: 1000,
      originChannelId: 'ch1',
    });

    const store2 = new UserContinuityStore(dir);
    const entries = store2.getRecent('user1', 10);
    expect(entries).toHaveLength(1);
    expect(entries[0].content).toBe('Persistent msg');
    expect(entries[0].originChannelId).toBe('ch1');
  });

  it('reads only the end of a long history after a start', async () => {
    const afterStart = async (messages: number) => {
      const userId = `user-${String(messages)}`;
      for (let index = 1; index <= messages; index += 1) {
        store.append(userId, {
          channelId: 'ch1', role: 'user', content: `message ${String(index)}`, timestamp: index, originChannelId: 'ch1',
        });
      }
      const started = new UserContinuityStore(dir);
      const io = await recordFileIo(() => {
        expect(started.getRecent(userId, 100).map(entry => entry.content)).toEqual(
          Array.from({ length: 20 }, (_, back) => `message ${String(messages - 19 + back)}`),
        );
      });
      expect(started.append(userId, {
        channelId: 'ch1', role: 'user', content: 'next', timestamp: messages + 1, originChannelId: 'ch1',
      })).toBe(messages + 1);
      return io.bytesRead;
    };

    const small = await afterStart(300);
    expect(small).toBeGreaterThan(0);
    await expect(afterStart(3_000)).resolves.toBe(small);
  });

  it('goes on after a line that cannot be read', () => {
    const say = (content: string) => (
      store.append('user1', { channelId: 'ch1', role: 'user', content, timestamp: 1, originChannelId: 'ch1' })
    );
    say('before');
    appendFileSync(join(dir, 'user_user1.jsonl'), 'torn line\n');
    say('after');

    const started = new UserContinuityStore(dir);
    expect(started.getRecent('user1', 10).map(entry => entry.content)).toEqual(['before', 'after']);
  });

  it('assigns monotonic IDs', () => {
    const id1 = store.append('user1', {
      channelId: 'ch1',
      role: 'user',
      content: 'A',
      timestamp: 1000,
      originChannelId: 'ch1',
    });
    const id2 = store.append('user1', {
      channelId: 'ch2',
      role: 'user',
      content: 'B',
      timestamp: 2000,
      originChannelId: 'ch2',
    });

    expect(id1).toBe(1);
    expect(id2).toBe(2);

    // Reload and continue
    const store2 = new UserContinuityStore(dir);
    const id3 = store2.append('user1', {
      channelId: 'ch3',
      role: 'user',
      content: 'C',
      timestamp: 3000,
      originChannelId: 'ch3',
    });
    expect(id3).toBe(3);
  });

  it('does not advance continuity IDs or cache when append persistence fails', () => {
    const appendSpy = vi.spyOn(journalUtils, 'appendJournalEntry').mockImplementationOnce(() => {
      throw new Error('simulated continuity append failure');
    });

    expect(() => store.append('user1', {
      channelId: 'ch1',
      role: 'user',
      content: 'will fail',
      timestamp: 1_000,
      originChannelId: 'ch1',
    })).toThrow('simulated continuity append failure');

    expect(store.count('user1')).toBe(0);
    expect(store.getRecent('user1', 10)).toEqual([]);

    appendSpy.mockRestore();

    const recoveredId = store.append('user1', {
      channelId: 'ch1',
      role: 'user',
      content: 'after rollback',
      timestamp: 2_000,
      originChannelId: 'ch1',
    });
    expect(recoveredId).toBe(1);
    expect(store.count('user1')).toBe(1);
  });

  it('handles assistant messages in continuity', () => {
    store.append('user1', {
      channelId: 'ch1',
      role: 'user',
      content: 'Hello',
      authorId: 'user1',
      authorName: 'Alice',
      timestamp: 1000,
      originChannelId: 'ch1',
    });

    store.append('user1', {
      channelId: 'ch1',
      role: 'assistant',
      content: 'Hi there!',
      timestamp: 2000,
      originChannelId: 'ch1',
    });

    const entries = store.getRecent('user1', 10);
    expect(entries).toHaveLength(2);
    expect(entries[1].role).toBe('assistant');
  });

  it('returns empty array for unknown user', () => {
    const entries = store.getRecent('unknown-user', 10);
    expect(entries).toHaveLength(0);
    expect(store.count('unknown-user')).toBe(0);
  });

  it('returns active channels ordered by recency', () => {
    store.append('user1', {
      channelId: 'api:one',
      role: 'user',
      content: 'first',
      timestamp: 1_000,
      originChannelId: 'api:one',
      channelVisibility: 'private',
    });
    store.append('user1', {
      channelId: 'api:two',
      role: 'assistant',
      content: 'second',
      timestamp: 2_000,
      originChannelId: 'api:two',
      channelVisibility: 'private',
    });

    const channels = store.getActiveChannels('user1', { nowMs: 2_500, withinMs: 5_000 });
    expect(channels.map(channel => channel.channelId)).toEqual(['api:two', 'api:one']);
    expect(channels[0].channelVisibility).toBe('private');
  });

  it('filters active channels by recency window and excluded channel id', () => {
    store.append('user1', {
      channelId: 'api:old',
      role: 'user',
      content: 'old',
      timestamp: 1_000,
      originChannelId: 'api:old',
      channelVisibility: 'private',
    });
    store.append('user1', {
      channelId: 'api:current',
      role: 'user',
      content: 'current',
      timestamp: 10_000,
      originChannelId: 'api:current',
      channelVisibility: 'private',
    });
    store.append('user1', {
      channelId: 'api:target',
      role: 'assistant',
      content: 'target',
      timestamp: 10_500,
      originChannelId: 'api:target',
      channelVisibility: 'private',
    });

    const channels = store.getActiveChannels('user1', {
      nowMs: 11_000,
      withinMs: 3_000,
      excludeChannelId: 'api:current',
    });
    expect(channels.map(channel => channel.channelId)).toEqual(['api:target']);
  });

  describe('visibility filtering', () => {
    it('private channels share continuity with other private channels', () => {
      store.append('user1', {
        channelId: 'api:session1',
        role: 'user',
        content: 'Private API message',
        timestamp: 1000,
        originChannelId: 'api:session1',
      });
      store.append('user1', {
        channelId: 'sillytavern:chat',
        role: 'user',
        content: 'Private ST message',
        timestamp: 2000,
        originChannelId: 'sillytavern:chat',
      });

      // From another private channel (api:other), should see both
      const entries = store.getRecent('user1', 10, undefined, 'api:other');
      expect(entries).toHaveLength(2);
    });

    it('invite_only channels get no continuity from private channels', () => {
      store.append('user1', {
        channelId: 'api:session1',
        role: 'user',
        content: 'Secret DM stuff',
        timestamp: 1000,
        originChannelId: 'api:session1',
      });

      // From a guild channel (invite_only), should see nothing
      const entries = store.getRecent('user1', 10, undefined, '1234567890');
      expect(entries).toHaveLength(0);
    });

    it('private channels receive lower-sensitivity continuity from invite_only channels', () => {
      store.append('user1', {
        channelId: '1234567890',
        role: 'user',
        content: 'Guild planning thread',
        timestamp: 1000,
        originChannelId: '1234567890',
      });

      const entries = store.getRecent('user1', 10, undefined, 'api:session1');
      expect(entries).toHaveLength(1);
      expect(entries[0].content).toBe('Guild planning thread');
      expect(entries[0].channelVisibility).toBe('invite_only');
    });

    it('public channels receive only public-ceiling continuity', () => {
      store.append('user1', {
        channelId: '1234567890',
        role: 'user',
        content: 'Semi-private guild thread',
        timestamp: 1000,
        originChannelId: '1234567890',
      });
      store.append('user1', {
        channelId: 'api:public-feed',
        role: 'assistant',
        content: 'Public announcement',
        timestamp: 2000,
        originChannelId: 'api:public-feed',
        channelVisibility: 'public',
      });

      const entries = store.getRecent(
        'user1',
        10,
        undefined,
        'api:public-room',
        { privacyLevel: 'public' },
      );
      expect(entries).toHaveLength(1);
      expect(entries[0].content).toBe('Public announcement');
      expect(entries[0].channelVisibility).toBe('public');
    });

    it('broadcast channels get no private continuity', () => {
      store.append('user1', {
        channelId: 'api:session1',
        role: 'user',
        content: 'Private message',
        timestamp: 1000,
        originChannelId: 'api:session1',
      });

      const entries = store.getRecent('user1', 10, undefined, 'twitter:timeline');
      expect(entries).toHaveLength(0);
    });

    it('getRecent without currentChannelId returns all (backward compat)', () => {
      store.append('user1', {
        channelId: 'api:session1',
        role: 'user',
        content: 'Private msg',
        timestamp: 1000,
        originChannelId: 'api:session1',
      });
      store.append('user1', {
        channelId: '1234567890',
        role: 'user',
        content: 'Guild msg',
        timestamp: 2000,
        originChannelId: '1234567890',
      });

      // No currentChannelId — returns all
      const entries = store.getRecent('user1', 10);
      expect(entries).toHaveLength(2);
    });

    it('auto-stamps channelVisibility on append', () => {
      store.append('user1', {
        channelId: 'api:session1',
        role: 'user',
        content: 'test',
        timestamp: 1000,
        originChannelId: 'api:session1',
      });

      const entries = store.getRecent('user1', 10);
      expect(entries[0].channelVisibility).toBe('private');
    });

    it('Discord DM messages get private visibility when pre-stamped by SessionManager', () => {
      // Simulates what SessionManager does: classifyChannel('1234567890', { isDirectMessage: true }) → 'private'
      store.append('user1', {
        channelId: '1234567890',
        role: 'user',
        content: 'DM message',
        timestamp: 1000,
        originChannelId: '1234567890',
        channelVisibility: 'private',  // Pre-stamped by SessionManager using classifyChannel with DM metadata
      });

      const entries = store.getRecent('user1', 10);
      expect(entries[0].channelVisibility).toBe('private');
    });

    it('Discord guild messages get invite_only visibility (no DM flag)', () => {
      // Without pre-stamped visibility, fallback classifyChannel('1234567890') → 'invite_only'
      store.append('user1', {
        channelId: '1234567890',
        role: 'user',
        content: 'Guild message',
        timestamp: 1000,
        originChannelId: '1234567890',
      });

      const entries = store.getRecent('user1', 10);
      expect(entries[0].channelVisibility).toBe('invite_only');
    });

    it('DM-flagged current channel allows sharing from private-stamped Discord DM entries', () => {
      store.append('user1', {
        channelId: '1234567890',
        role: 'user',
        content: 'DM continuity',
        timestamp: 1000,
        originChannelId: '1234567890',
        channelVisibility: 'private',
      });

      const entries = store.getRecent(
        'user1',
        10,
        undefined,
        '1234567890',
        { isDirectMessage: true },
      );
      expect(entries).toHaveLength(1);
      expect(entries[0].content).toBe('DM continuity');
    });

    it('guild current channel does not share with private-stamped Discord DM entries', () => {
      store.append('user1', {
        channelId: '1234567890',
        role: 'user',
        content: 'DM continuity',
        timestamp: 1000,
        originChannelId: '1234567890',
        channelVisibility: 'private',
      });

      const entries = store.getRecent(
        'user1',
        10,
        undefined,
        '1234567890',
        { isDirectMessage: false },
      );
      expect(entries).toHaveLength(0);
    });
  });
});

describe('SessionManager with continuity', () => {
  let dir: string;
  let sessionStore: SessionStore;
  let continuityStore: UserContinuityStore;
  let config: SubstrateConfig;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'psfn-mgr-cont-'));
    sessionStore = new SessionStore(dir);
    continuityStore = new UserContinuityStore(dir);
    config = makeConfig();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('records user messages to both session and continuity store', () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);

    mgr.recordUserMessage('ch1', 'Hello', 'user1', 'Alice');

    // Session store has it
    expect(sessionStore.getRecent('ch1', 10)).toHaveLength(1);

    // Continuity store also has it
    const continuity = continuityStore.getRecent('user1', 10);
    expect(continuity).toHaveLength(1);
    expect(continuity[0].originChannelId).toBe('ch1');
  });

  it('records assistant messages to continuity store when forUserId is given', () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);

    mgr.recordAssistantMessage('ch1', 'Hi there', 'user1');

    // Session store has it
    expect(sessionStore.getRecent('ch1', 10)).toHaveLength(1);

    // Continuity store also has it
    const continuity = continuityStore.getRecent('user1', 10);
    expect(continuity).toHaveLength(1);
    expect(continuity[0].originChannelId).toBe('ch1');
  });

  it('does not record assistant messages to continuity when no forUserId', () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);

    mgr.recordAssistantMessage('ch1', 'Hi there');

    // Session store has it
    expect(sessionStore.getRecent('ch1', 10)).toHaveLength(1);

    // Continuity store does NOT — no user to key it under
    // (there's no userId to look up, so nothing recorded)
  });

  it('buildContext includes cross-channel linkage metadata without duplicating message content', async () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);

    // Simulate activity in channel 1 (private — api: prefix)
    mgr.recordUserMessage('api:ch1', 'I like cats', 'user1', 'Alice');
    mgr.recordAssistantMessage('api:ch1', 'Me too!', 'user1');

    // Simulate activity in channel 2 (private — sillytavern: prefix)
    mgr.recordUserMessage('sillytavern:ch2', 'What about dogs?', 'user1', 'Alice');

    // Build context for channel 2 — should include ch1 messages as cross-channel
    const ctx = await mgr.buildContext('sillytavern:ch2', 'System prompt', '', undefined, 'user1');

    expect(ctx.systemPrompt).toContain('<cross_channel_continuity authority="retrieved_context"');
    expect(ctx.systemPrompt).toContain('<channel_id>api:ch1</channel_id>');
    expect(ctx.systemPrompt).toContain('<message_count>2</message_count>');
    expect(ctx.systemPrompt).not.toContain('I like cats');
    expect(ctx.systemPrompt).not.toContain('Me too!');
    // Should NOT contain the ch2 message in the continuity block (it's already in local)
    // but the ch2 entry will be in the continuity store, excluded by channelId
    expect(ctx.systemPrompt).not.toContain('<source>sillytavern:ch2</source>');
  });

  it('buildContext includes lower-sensitivity invite_only continuity in private channels', async () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);

    mgr.recordUserMessage('1234567890', 'Guild follow-up', 'user1', 'Alice');
    mgr.recordAssistantMessage('1234567890', 'Guild response', 'user1');
    mgr.recordUserMessage('api:private-main', 'Private turn', 'user1', 'Alice');

    const ctx = await mgr.buildContext('api:private-main', 'System prompt', '', undefined, 'user1');

    expect(ctx.systemPrompt).toContain('<cross_channel_continuity authority="retrieved_context"');
    expect(ctx.systemPrompt).toContain('<channel_id>1234567890</channel_id>');
    expect(ctx.systemPrompt).not.toContain('Guild follow-up');
    expect(ctx.systemPrompt).not.toContain('Guild response');
    expect(ctx.systemPrompt).not.toContain('<channel_id>api:private-main</channel_id>');
  });

  it('keeps heartbeat journals out of prompt-facing cross-channel continuity', async () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);
    mgr.characterName = 'Companion';

    const heartbeatEntryId = mgr.recordAssistantMessage(
      'internal:heartbeat',
      'Earlier heartbeat summary',
      DEFAULT_COMPANION_ID,
      undefined,
      DEFAULT_COMPANION_ID,
    );

    expect(heartbeatEntryId).not.toBeNull();

    const ctx = await mgr.buildContext(
      'internal:reflection:daily',
      'System prompt',
      '',
      undefined,
      DEFAULT_COMPANION_ID,
    );

    expect(ctx.systemPrompt).not.toContain('<cross_channel_continuity');
    expect(ctx.systemPrompt).not.toContain('Earlier heartbeat summary');
  });

  it('includes bound reflection continuity without the retired orientation block', async () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);
    mgr.characterName = 'Companion';
    const previousAt = 1_700_000_000_000;
    const currentAt = previousAt + (4 * 60 * 60 * 1000);
    const nowSpy = vi.spyOn(Date, 'now');

    try {
      nowSpy
        .mockReturnValueOnce(previousAt)
        .mockReturnValueOnce(previousAt + 1)
        .mockReturnValueOnce(currentAt)
        .mockReturnValueOnce(currentAt - 500)
        .mockReturnValueOnce(currentAt - 250)
        .mockReturnValue(currentAt);

      mgr.recordUserMessage(
        'internal:reflection:daily',
        'Reflect on the recovery week.',
        DEFAULT_COMPANION_ID,
        'Companion',
        undefined,
        DEFAULT_COMPANION_ID,
      );
      const dailyReflectionEntryId = mgr.recordAssistantMessage(
        'internal:reflection:daily',
        'Recovery mattered most.',
        DEFAULT_COMPANION_ID,
        undefined,
        DEFAULT_COMPANION_ID,
      );
      mgr.recordUserMessage(
        'internal:reflection:daily',
        'Continue the daily reflection.',
        DEFAULT_COMPANION_ID,
        'Companion',
        undefined,
        DEFAULT_COMPANION_ID,
      );
      const whisperReflectionEntryId = mgr.recordAssistantMessage(
        'internal:reflection:whisper',
        'Earlier reflection summary',
        DEFAULT_COMPANION_ID,
        undefined,
        DEFAULT_COMPANION_ID,
      );
      mgr.recordAssistantMessage(
        'api:main',
        'The API thread still needs recovery notes.',
        DEFAULT_COMPANION_ID,
        undefined,
        DEFAULT_COMPANION_ID,
      );

      expect(dailyReflectionEntryId).toBeNull();
      expect(whisperReflectionEntryId).toBeNull();
      expect(sessionStore.getRecent('internal:reflection:daily', 10)).toHaveLength(0);
      expect(sessionStore.getRecent('internal:reflection:whisper', 10)).toHaveLength(0);

      const ctx = await mgr.buildContext(
        'internal:reflection:daily',
        'System prompt',
        '',
        undefined,
        DEFAULT_COMPANION_ID,
      );

      expect(ctx.systemPrompt).not.toContain('<continuity_anchor');
      expect(ctx.systemPrompt).not.toContain('<last_time_here>');
      expect(ctx.systemPrompt).toContain('<cross_channel_continuity authority="retrieved_context"');
      // Live cross-channel rendering is metadata-only (u8iv strip-content); message
      // text never appears in the live system prompt.
      expect(ctx.systemPrompt).not.toContain('Earlier reflection summary');
      expect(ctx.systemPrompt).not.toContain('The API thread still needs recovery notes.');
      expect(ctx.systemPrompt).not.toContain('<source>internal:reflection:daily</source>');
      expect(ctx.systemPrompt).not.toContain('Earlier heartbeat summary');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('buildContext works without continuity store (backward compat)', async () => {
    const mgr = new SessionManager(sessionStore, config);
    // No continuityStore set

    mgr.recordUserMessage('ch1', 'Hello', 'user1', 'Alice');

    const ctx = await mgr.buildContext('ch1', 'System prompt', '');
    expect(ctx.systemPrompt).toBe('System prompt');
    expect(ctx.messages).toHaveLength(1);
    expect(ctx.systemPrompt).not.toContain('<cross_channel_continuity');
  });

  it('buildContext works without userId (no continuity injection)', async () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);

    // Add some continuity data
    continuityStore.append('user1', {
      channelId: 'ch1',
      role: 'user',
      content: 'Cross-channel message',
      timestamp: Date.now(),
      originChannelId: 'ch1',
    });

    mgr.recordUserMessage('ch2', 'Hello', 'user1', 'Alice');

    // buildContext without userId — should not include continuity
    const ctx = await mgr.buildContext('ch2', 'System prompt', '');
    expect(ctx.systemPrompt).not.toContain('<cross_channel_continuity');
  });

  it('does not duplicate messages from current channel in continuity block', async () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);

    // Record messages in api:ch1 only (private channel)
    mgr.recordUserMessage('api:ch1', 'Message in ch1', 'user1', 'Alice');
    mgr.recordAssistantMessage('api:ch1', 'Reply in ch1', 'user1');

    // Build context for api:ch1 — continuity should NOT include api:ch1 messages
    const ctx = await mgr.buildContext('api:ch1', 'System prompt', '', undefined, 'user1');
    expect(ctx.systemPrompt).not.toContain('<cross_channel_continuity');
  });

  it('does not duplicate legacy continuity entries missing originChannelId', async () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);

    continuityStore.append('user1', {
      channelId: 'api:ch1',
      role: 'assistant',
      content: 'Legacy continuity without explicit origin',
      timestamp: Date.now(),
      channelVisibility: 'private',
    });
    mgr.recordUserMessage('api:ch1', 'Current channel message', 'user1', 'Alice');

    const ctx = await mgr.buildContext('api:ch1', 'System prompt', '', undefined, 'user1');
    expect(ctx.systemPrompt).not.toContain('Legacy continuity without explicit origin');
    expect(ctx.systemPrompt).not.toContain('<cross_channel_continuity');
  });

  it('records Discord DM messages as private visibility via isDirectMessage flag', () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);

    // Simulate Discord DM: numeric channelId + isDirectMessage=true
    mgr.recordUserMessage('1234567890', 'Hello from DM', 'user1', 'Alice', true);

    const continuity = continuityStore.getRecent('user1', 10);
    expect(continuity).toHaveLength(1);
    expect(continuity[0].channelVisibility).toBe('private');
  });

  it('records Discord guild messages as invite_only visibility', () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);

    // Simulate Discord guild: numeric channelId + isDirectMessage=false
    mgr.recordUserMessage('1234567890', 'Hello from guild', 'user1', 'Alice', false);

    const continuity = continuityStore.getRecent('user1', 10);
    expect(continuity).toHaveLength(1);
    expect(continuity[0].channelVisibility).toBe('invite_only');
  });

  it('records explicit channel privacy overrides into continuity visibility', () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);

    // E3.3: adapters declare ChannelPrivacy only; the explicit 'public'
    // hint overrides the 'api:' private-prefix derived default.
    mgr.recordUserMessage(
      'api:admin-announcements',
      'Prepare the announcement draft',
      'user1',
      'Alice',
      undefined,
      undefined,
      { channelMeta: { privacyLevel: 'public' } },
    );

    const continuity = continuityStore.getRecent('user1', 10);
    expect(continuity).toHaveLength(1);
    expect(continuity[0].channelVisibility).toBe('public');
  });

  it('stamps broadcast-prefix channels with the public privacy projection', () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);

    // E3.3 broadcast split: a broadcast surface is channelPrivacy 'public'
    // plus the envelope flag; stored visibility stamps carry the privacy.
    mgr.recordUserMessage('twitter:main', 'Broadcast draft', 'user1', 'Alice', false);

    const continuity = continuityStore.getRecent('user1', 10);
    expect(continuity).toHaveLength(1);
    expect(continuity[0].channelVisibility).toBe('public');
  });

  it('records assistant DM response as private visibility', () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);

    mgr.recordAssistantMessage('1234567890', 'DM reply', 'user1', true);

    const continuity = continuityStore.getRecent('user1', 10);
    expect(continuity).toHaveLength(1);
    expect(continuity[0].channelVisibility).toBe('private');
  });

  it('buildContext for Discord DM includes private continuity from API channels', async () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);

    mgr.recordUserMessage('api:ch1', 'Private API context', 'user1', 'Alice');

    sessionStore.append({
      channelId: '1234567890',
      role: 'user',
      content: 'Current DM message',
      authorId: 'user1',
      authorName: 'Alice',
      timestamp: Date.now(),
    });

    const ctx = await mgr.buildContext(
      '1234567890',
      'System prompt',
      '',
      undefined,
      'user1',
      { isDirectMessage: true },
    );

    expect(ctx.systemPrompt).toContain('<cross_channel_continuity authority="retrieved_context"');
    expect(ctx.systemPrompt).toContain('<channel_id>api:ch1</channel_id>');
    expect(ctx.systemPrompt).not.toContain('Private API context');
  });

  it('buildContext for Discord guild excludes private continuity from API channels', async () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);

    mgr.recordUserMessage('api:ch1', 'Private API context', 'user1', 'Alice');

    sessionStore.append({
      channelId: '1234567890',
      role: 'user',
      content: 'Current guild message',
      authorId: 'user1',
      authorName: 'Alice',
      timestamp: Date.now(),
    });

    const ctx = await mgr.buildContext(
      '1234567890',
      'System prompt',
      '',
      undefined,
      'user1',
      { isDirectMessage: false },
    );

    expect(ctx.systemPrompt).not.toContain('<cross_channel_continuity');
    expect(ctx.systemPrompt).not.toContain('Private API context');
  });

  it('includes linked channel ids in continuity metadata', async () => {
    const mgr = new SessionManager(sessionStore, config);
    wireTestContinuity(mgr, continuityStore);

    // Use private-pattern channels so visibility filtering allows sharing
    mgr.recordUserMessage('api:dm-channel', 'Secret stuff', 'user1', 'Alice');
    mgr.recordUserMessage('api:other-channel', 'Other talk', 'user1', 'Alice');

    // Build context for a third private channel
    sessionStore.append({
      channelId: 'api:ch3',
      role: 'user',
      content: 'Hello in ch3',
      authorId: 'user1',
      authorName: 'Alice',
      timestamp: Date.now(),
    });
    const ctx = await mgr.buildContext('api:ch3', 'System prompt', '', undefined, 'user1');

    expect(ctx.systemPrompt).toContain('<channel_id>api:dm-channel</channel_id>');
    expect(ctx.systemPrompt).toContain('<channel_id>api:other-channel</channel_id>');
    expect(ctx.systemPrompt).not.toContain('Secret stuff');
    expect(ctx.systemPrompt).not.toContain('Other talk');
  });
});
