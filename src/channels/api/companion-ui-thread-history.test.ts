import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionStore } from '../../persistence/sessions/store.js';
import { SessionManager } from '../../core/session/manager.js';
import { createTurnId } from '../../core/turns/id.js';
import { EventBus } from '../../shared/event-bus.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import { DERIVED_ATTACHMENT_CONTEXT_BOUNDARY } from '../../shared/tools/explicit-tool-request.js';
import type { SubstrateMessage, TurnRecord } from '../../shared/contracts/runtime.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { COMPANION_UI_PROTOCOL_LIMITS } from '../../boundary/fleet-auth/companion-ui-action.js';
import { createInMemoryTurnRecordStore } from '../../test-support/in-memory-turn-record-rows.js';
import { AgentApiBackend } from './agent-backend.js';
import { readCompanionUiThreadHistory, type UnsettledThreadMessage } from './companion-ui-thread-history.js';

// psfn-framework-jtr6e: the main-thread history read is authorized by the
// caller's own server-derived source channel, over real durable TurnRecords.

const COMPANION = createCompanionId('11111111-1111-4111-8111-111111111111');
const KEY_A = { id: 'operator-key-a', mode: 'api_key' as const };
const KEY_B = { id: 'operator-key-b', mode: 'api_key' as const };

function config(): SubstrateConfig {
  return fromAny({
    primaryModel: 'test-model',
    primaryProvider: 'test',
    sessionHistoryBudgetPct: 6,
    memoryRetrievalBudgetPct: 2,
    sessionMessageLimit: 50,
    defaultContextWindow: 128_000,
    modelRoster: { chat: { model: 'test-model', provider: 'test', maxTokens: 1024, contextWindow: 128_000 } },
  });
}

function turn(
  channelId: string,
  at: number,
  user: string,
  assistant: string | undefined,
  status: TurnRecord['status'] = 'completed',
  sourceMessageId?: string,
): TurnRecord {
  const turnId = createTurnId(at);
  return {
    schemaVersion: 1,
    turnId,
    requestId: `request-${turnId}`,
    channelId,
    channelType: 'api',
    startedAt: at,
    completedAt: at + 5,
    status,
    userMessage: { role: 'user', content: user, timestamp: at, ...(sourceMessageId ? { sourceMessageId } : {}) },
    ...(assistant === undefined
      ? {}
      : { assistantMessage: { role: 'assistant' as const, content: assistant, timestamp: at + 5 } }),
    toolCalls: [],
    extractedMemoryIds: [],
    concernDeltaRefs: [],
    contactDeltaRefs: [],
    versionPointers: { model: 'test/model' },
    provenanceRefs: [],
  };
}

async function record(manager: SessionManager, source: TurnRecord): Promise<void> {
  // The runtime stamps each record with the logical session it resolved to.
  const value = { ...source, sessionId: manager.resolveSessionChannelId(source.channelId) };
  manager.recordUserMessage(
    value.channelId,
    value.userMessage.content,
    'author',
    'Author',
    true,
    undefined,
    { turnId: value.turnId, requestId: value.requestId },
  );
  await manager.recordTurn(value);
}

function keyFrame(resource: 'conversation.history', body: Record<string, unknown> = {}): string {
  return Buffer.from(JSON.stringify({
    schemaVersion: 1, requestId: 'history-request', action: 'companion.read', resource, body,
  })).toString('base64url');
}

function backend(sessionManager: SessionManager): AgentApiBackend {
  return new AgentApiBackend({
    agentLoop: fromAny({ handleMessage: vi.fn(), abort: vi.fn() }),
    eventBus: new EventBus(),
    sessionManager,
    companionId: COMPANION,
  });
}

describe('Companion UI main-thread history (jtr6e)', () => {
  let dir: string;
  let manager: SessionManager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'psfn-ui-history-'));
    manager = new SessionManager(
      new SessionStore(dir, { turnRecordStore: createInMemoryTurnRecordStore(dir) }),
      config(),
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns only the caller channel even when the logical session is shared', async () => {
    // Both api: channels resolve to one active-context session, so a naive
    // session read would mix the two principals' transcripts.
    manager.setActiveContextSession('api:shared-room');
    await record(manager, turn('api:operator-key-a', 1_800_000_000_000, 'A asks first', 'A reply one'));
    await record(manager, turn('api:operator-key-b', 1_800_000_000_100, 'B private question', 'B private reply'));
    await record(manager, turn('api:operator-key-a', 1_800_000_000_200, 'A asks again', 'A reply two'));
    expect(manager.resolveSessionChannelId('api:operator-key-a')).toBe('api:shared-room');

    expect(await readCompanionUiThreadHistory(manager, 'api:operator-key-a', [])).toEqual([
      { role: 'user', content: 'A asks first', createdAt: 1_800_000_000_000 },
      { role: 'assistant', content: 'A reply one', createdAt: 1_800_000_000_005 },
      { role: 'user', content: 'A asks again', createdAt: 1_800_000_000_200 },
      { role: 'assistant', content: 'A reply two', createdAt: 1_800_000_000_205 },
    ]);
    expect(JSON.stringify(await readCompanionUiThreadHistory(manager, 'api:operator-key-a', [])))
      .not.toContain('B private');
  });

  it('returns just the question even when extracted document text is larger than a history message', async () => {
    const channel = 'api:operator-key-a';
    const content = 'Read this.\n\n' + DERIVED_ATTACHMENT_CONTEXT_BOUNDARY + 'private'.repeat(12_000);
    await record(manager, turn(channel, 1_800_000_000_000, content, 'Okay.'));
    expect(await readCompanionUiThreadHistory(manager, channel, [{
      channelId: channel, content, id: 'another', timestamp: new Date(1_800_000_001_000),
    }])).toEqual([
      { role: 'user', content: 'Read this.', createdAt: 1_800_000_000_000 },
      { role: 'assistant', content: 'Okay.', createdAt: 1_800_000_000_005 },
      { role: 'user', content: 'Read this.', createdAt: 1_800_000_001_000, pending: true },
    ]);
  });

  it('omits failed turns, absent replies and oversized messages', async () => {
    const channel = 'api:operator-key-a';
    await record(manager, turn(channel, 1_800_000_001_000, 'failed ask', undefined, 'failed'));
    await record(manager, turn(channel, 1_800_000_001_100, 'silent ask', undefined));
    await record(manager, turn(channel, 1_800_000_001_200, 'huge ask', 'x'.repeat(65_537)));

    expect(await readCompanionUiThreadHistory(manager, channel, [])).toEqual([
      { role: 'user', content: 'silent ask', createdAt: 1_800_000_001_100 },
      { role: 'user', content: 'huge ask', createdAt: 1_800_000_001_200 },
    ]);
  });

  it('keeps what somebody had said when they ended the turn, and what they had read of the answer', async () => {
    const channel = 'api:operator-key-a';
    const at = 1_800_000_001_300;
    const ended = (offset: number, user: string, assistant: string | undefined, calledOff: TurnRecord['calledOff']) => (
      record(manager, { ...turn(channel, at + offset, user, assistant, 'failed'), calledOff })
    );
    // They went on speaking, so the next turn answers both parts. Nobody read what she had written by then.
    await ended(0, 'I was thinking that', 'Never read', 'withdrawn');
    await record(manager, turn(channel, at + 100, 'we could go to the sea', 'Yes, let us go!'));
    await ended(200, 'tell me a long story', 'Once upon a —', 'client_disconnected');
    await ended(300, 'stop', undefined, 'client_disconnected');
    // Nobody ended this one: it is a failure, and the page said so.
    await ended(400, 'and then?', undefined, 'timeout');

    expect((await readCompanionUiThreadHistory(manager, channel, [])).map(({ role, content }) => [role, content])).toEqual([
      ['user', 'I was thinking that'],
      ['user', 'we could go to the sea'],
      ['assistant', 'Yes, let us go!'],
      ['user', 'tell me a long story'],
      ['assistant', 'Once upon a —'],
      ['user', 'stop'],
    ]);
  });

  it('lists messages whose turn has not ended after the record, and never twice', async () => {
    const channel = 'api:operator-key-a';
    const at = 1_800_000_001_500;
    const unsettled = (id: string, content: string, offset: number, channelId = channel): UnsettledThreadMessage => ({
      id, channelId, content, timestamp: new Date(at + offset),
    });
    await record(manager, turn(channel, at, 'answered', 'the answer', 'completed', 'message-1'));
    await record(manager, turn(channel, at + 100, 'failed', undefined, 'failed', 'message-2'));

    expect(await readCompanionUiThreadHistory(manager, channel, [
      // Both are on record already; their turns are only cleaning up.
      unsettled('message-1', 'answered', 0),
      unsettled('message-2', 'failed', 100),
      unsettled('message-3', 'being answered', 200),
      unsettled('message-4', 'waiting', 300),
      unsettled('message-5', 'said elsewhere', 400, 'api:operator-key-b'),
    ])).toEqual([
      { role: 'user', content: 'answered', createdAt: at },
      { role: 'assistant', content: 'the answer', createdAt: at + 5 },
      { role: 'user', content: 'being answered', createdAt: at + 200, pending: true },
      { role: 'user', content: 'waiting', createdAt: at + 300, pending: true },
    ]);
  });

  it.each([
    ['plain text', 'x'.repeat(COMPANION_UI_PROTOCOL_LIMITS.maxTextCharacters)],
    ['two-byte letters', '\u0436'.repeat(20_000)],
    ['text that JSON escapes', '"\n'.repeat(15_000)],
    ['many short messages', 'hi'],
  ])('fills one result frame with %s and never more', async (_what, content) => {
    const { maxFrameBytes } = COMPANION_UI_PROTOCOL_LIMITS;
    const messages = await readCompanionUiThreadHistory(manager, 'api:operator-key-a', Array.from({ length: 20_000 }, (_, index) => ({
      id: `message-${index}`, channelId: 'api:operator-key-a', content, timestamp: new Date(1_800_000_001_550 + index),
    })));
    const frame = Buffer.byteLength(JSON.stringify({
      schemaVersion: 1, type: 'result', requestId: 'r'.repeat(128), ok: true, result: messages,
    }));
    expect(frame).toBeLessThanOrEqual(maxFrameBytes);
    expect(frame).toBeGreaterThan(0.9 * maxFrameBytes);
    expect(messages.at(-1)!.createdAt, 'cut at the old end').toBe(1_800_000_001_550 + 19_999);
  });

  it('counts pending messages against the same size bound, newest first', async () => {
    const channel = 'api:operator-key-a';
    const big = 'x'.repeat(COMPANION_UI_PROTOCOL_LIMITS.maxTextCharacters);
    // The frame around the messages needs some of the room, so one less.
    const fitting = COMPANION_UI_PROTOCOL_LIMITS.maxFrameBytes / big.length - 1;
    await record(manager, turn(channel, 1_800_000_001_600, 'old', 'old reply'));

    const messages = await readCompanionUiThreadHistory(manager, channel, Array.from({ length: fitting + 1 }, (_, index) => ({
      id: `message-${index}`, channelId: channel, content: big, timestamp: new Date(1_800_000_001_700 + index),
    })));
    expect(messages.map(message => message.createdAt))
      .toEqual(Array.from({ length: fitting }, (_, index) => 1_800_000_001_701 + index));
  });

  it('lists a message that is still being screened, with the time its record will carry', async () => {
    let screened: () => void = () => undefined;
    const handleMessage = vi.fn(async (message: SubstrateMessage) => ({
      content: 'reply', channelId: message.channelId, metadata: { inputTokens: 1, outputTokens: 1 },
    }));
    const instance = new AgentApiBackend({
      agentLoop: fromAny({ handleMessage, abort: vi.fn() }),
      eventBus: new EventBus(),
      sessionManager: manager,
      companionId: COMPANION,
      documentIngest: fromAny({
        intakeScreening: {
          screen: async (content: string) => {
            await new Promise<void>(resolve => { screened = resolve; });
            return { effectiveText: content, snapshot: null };
          },
        },
      }),
    });
    const history = async (): Promise<unknown> => await instance.handleCompanionUiKeyShardAction({
      requestId: 'history', principal: KEY_A, connectionId: 'key-socket', rawBodyBase64Url: keyFrame('conversation.history'),
    });
    const reply = instance.handleChatCompletion({
      requestId: 'message-1',
      request: { model: 'companion', messages: [{ role: 'user', content: 'a question' }] },
      headers: {},
      principal: KEY_A,
    });

    await vi.waitFor(async () => {
      expect(await history()).toEqual({
        ok: true,
        response: [{ role: 'user', content: 'a question', createdAt: expect.any(Number), pending: true }],
      });
    });
    const [listed] = (await history() as { response: Array<{ createdAt: number }> }).response;
    expect(handleMessage).not.toHaveBeenCalled();
    screened();
    await expect(reply).resolves.toMatchObject({ ok: true });
    expect(handleMessage.mock.calls[0]?.[0].timestamp.getTime()).toBe(listed!.createdAt);
    await vi.waitFor(async () => {
      expect(await history()).toEqual({ ok: true, response: [] });
    });
  });

  it('serves the key principal its own thread and never another key principal', async () => {
    await record(manager, turn('api:operator-key-a', 1_800_000_002_000, 'mine', 'my reply'));
    await record(manager, turn('api:operator-key-b', 1_800_000_002_100, 'theirs', 'their reply'));
    const instance = backend(manager);

    await expect(instance.handleCompanionUiKeyShardAction({
      requestId: 'r1', principal: KEY_A, connectionId: 'key-socket', rawBodyBase64Url: keyFrame('conversation.history'),
    })).resolves.toEqual({
      ok: true,
      response: [
        { role: 'user', content: 'mine', createdAt: 1_800_000_002_000 },
        { role: 'assistant', content: 'my reply', createdAt: 1_800_000_002_005 },
      ],
    });
    await expect(instance.handleCompanionUiKeyShardAction({
      requestId: 'r2', principal: KEY_B, connectionId: 'key-socket', rawBodyBase64Url: keyFrame('conversation.history'),
    })).resolves.toMatchObject({ ok: true, response: [{ content: 'theirs' }, { content: 'their reply' }] });
  });

  it('serves history without a shard directory and fails closed on unauthorized key requests', async () => {
    await record(manager, turn('api:operator-key-a', 1_800_000_003_000, 'mine', 'my reply'));
    const instance = backend(manager);
    const denied = { ok: false, error: expect.objectContaining({ status: 403 }) };

    await expect(instance.handleCompanionUiKeyShardAction({
      requestId: 'r1', principal: { ...KEY_A, scope: 'satellite' }, connectionId: 'key-socket', rawBodyBase64Url: keyFrame('conversation.history'),
    })).resolves.toMatchObject(denied);
    await expect(instance.handleCompanionUiKeyShardAction({
      requestId: 'r2', principal: { id: 'local', mode: 'insecure_local' }, connectionId: 'key-socket', rawBodyBase64Url: keyFrame('conversation.history'),
    })).resolves.toMatchObject(denied);
    await expect(instance.handleCompanionUiKeyShardAction({
      requestId: 'r3', principal: KEY_A, connectionId: 'key-socket', rawBodyBase64Url: keyFrame('conversation.history', { limit: 1000 }),
    })).resolves.toMatchObject(denied);
  });
});
