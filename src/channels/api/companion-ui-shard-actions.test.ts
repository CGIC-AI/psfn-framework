import { fromAny } from '@total-typescript/shoehorn';
import { describe, expect, it, vi } from 'vitest';
import { EventBus } from '../../shared/event-bus.js';
import { ShardDirectoryOperationalError } from '../../shared/contracts/shard-directory.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import { LiveShardDirectory } from '../../faculties/shards/directory.js';
import { AgentApiBackend } from './agent-backend.js';
import { classifyCompanionUiShardActionFailure } from './companion-ui-shard-action-error.js';

const PARENT = createCompanionId('11111111-1111-4111-8111-111111111111');
const SHARD_ID = 'shard-test';

function shardDirectory(handleMessage: () => Promise<never>): LiveShardDirectory {
  const directory = new LiveShardDirectory({
    parentCompanionId: () => PARENT,
    refreshDeployments: vi.fn(),
    deployments: () => [{
      id: SHARD_ID,
      name: 'Bounded shard',
      task: 'Bounded task',
      startedAt: 1,
      state: 'ready',
      health: 'healthy',
    }],
    intakeScreening: null,
  });
  directory.register(SHARD_ID, {
    channelId: `shard:${SHARD_ID}:human`,
    agentLoop: fromAny({
      handleMessage,
      cancelTurn: vi.fn(),
    }),
  });
  return directory;
}

describe('AgentApiBackend Companion UI shard action failures', () => {
  const question = () => ({
    requestId: 'shard-action-request',
    ...KEY_SOCKET,
    rawBodyBase64Url: keyFrame('shards.interact', { shardId: SHARD_ID, content: 'bounded question' }),
  });

  it('keeps an unavailable shard generic and non-enumerating at 403', async () => {
    const directory = shardDirectory(async () => {
      throw new Error('should not execute');
    });
    directory.release(SHARD_ID);

    await expect(keyBackend(directory).handleCompanionUiKeyShardAction(question())).resolves.toEqual(DENIED);
  });

  it('maps an injected runtime/provider failure to generic temporary unavailability', async () => {
    const directory = shardDirectory(async () => {
      throw new Error('private provider failure detail');
    });

    const result = await keyBackend(directory).handleCompanionUiKeyShardAction(question());

    expect(result).toEqual({
      ok: false,
      error: {
        status: 503,
        type: 'companion_ui_shard_action_unavailable',
        message: 'Companion UI shard action is temporarily unavailable',
      },
    });
    expect(JSON.stringify(result)).not.toContain('denied');
    expect(JSON.stringify(result)).not.toContain('private provider failure detail');
  });

  it('types canonical directory projection failures as operational', () => {
    const directory = new LiveShardDirectory({
      parentCompanionId: () => PARENT,
      refreshDeployments: () => {
        throw new Error('deployment refresh failed');
      },
      deployments: () => [],
      intakeScreening: null,
    });

    expect(() => directory.listShards(PARENT)).toThrow(ShardDirectoryOperationalError);
  });

  it('defaults ambiguous untyped failures to denial', () => {
    expect(classifyCompanionUiShardActionFailure(new Error('ambiguous failure')))
      .toMatchObject({
        status: 403,
        type: 'companion_ui_shard_action_denied',
        message: 'Companion UI shard action was denied',
      });
  });
});

function keyFrame(
  resource: 'shards.list' | 'shards.history' | 'shards.interact' | 'shards.interrupt',
  body: Record<string, unknown>,
): string {
  return Buffer.from(JSON.stringify({
    schemaVersion: 1,
    requestId: 'key-shard-request',
    action: resource === 'shards.list' || resource === 'shards.history'
      ? 'companion.read'
      : 'companion.interact',
    resource,
    body,
  })).toString('base64url');
}

function keyBackend(directory: LiveShardDirectory): AgentApiBackend {
  return new AgentApiBackend({
    agentLoop: fromAny({ handleMessage: vi.fn(), abort: vi.fn() }),
    eventBus: new EventBus(),
    sessionManager: fromAny({
      getMessageCount: vi.fn(() => 0),
      recordUserMessage: vi.fn(),
      recordAssistantMessage: vi.fn(),
    }),
    companionId: PARENT,
    shardDirectory: directory,
  });
}

const KEY_PRINCIPAL = { id: 'operator-key-principal', mode: 'api_key' as const };
const KEY_SOCKET = { principal: KEY_PRINCIPAL, connectionId: 'key-socket' };
const DENIED = {
  ok: false,
  error: {
    status: 403,
    type: 'companion_ui_shard_action_denied',
    message: 'Companion UI shard action was denied',
  },
};

describe('AgentApiBackend operator-key Companion UI shard actions (m1is8)', () => {
  it('lists, reads history, and chats with a shard as the key principal', async () => {
    const handleMessage = vi.fn(async () => ({
      content: 'shard reply',
      channelId: `shard:${SHARD_ID}:human`,
      metadata: { turnId: 'turn-1', inputTokens: 3, outputTokens: 4 },
    }));
    const instance = keyBackend(shardDirectory(fromAny(handleMessage)));

    await expect(instance.handleCompanionUiKeyShardAction({
      requestId: 'r1', ...KEY_SOCKET, rawBodyBase64Url: keyFrame('shards.list', {}),
    })).resolves.toMatchObject({ ok: true, response: [{ shardId: SHARD_ID, availability: 'available' }] });

    await expect(instance.handleCompanionUiKeyShardAction({
      requestId: 'r2',
      ...KEY_SOCKET,
      rawBodyBase64Url: keyFrame('shards.interact', { shardId: SHARD_ID, content: 'bounded question' }),
    })).resolves.toMatchObject({ ok: true, response: { content: 'shard reply' } });
    expect(handleMessage).toHaveBeenCalledWith(expect.objectContaining({
      authorId: KEY_PRINCIPAL.id,
      authorName: 'API Principal',
      routing: expect.not.objectContaining({ hubDeviceAttachment: expect.anything() }),
    }));

    await expect(instance.handleCompanionUiKeyShardAction({
      requestId: 'r3',
      ...KEY_SOCKET,
      rawBodyBase64Url: keyFrame('shards.history', { shardId: SHARD_ID }),
    })).resolves.toMatchObject({
      ok: true,
      response: [{ role: 'user', content: 'bounded question' }, { role: 'assistant', content: 'shard reply' }],
    });
  });

  it('names a turn by the socket that sent it, not by the request id a browser chose', async () => {
    const handleMessage = vi.fn(async () => ({
      content: 'shard reply', channelId: `shard:${SHARD_ID}:human`, metadata: { inputTokens: 3, outputTokens: 4 },
    }));
    const instance = keyBackend(shardDirectory(fromAny(handleMessage)));
    for (const connectionId of ['key-socket', 'other-key-socket']) {
      await expect(instance.handleCompanionUiKeyShardAction({
        requestId: 'r1', principal: KEY_PRINCIPAL, connectionId,
        rawBodyBase64Url: keyFrame('shards.interact', { shardId: SHARD_ID, content: 'the same request id' }),
      })).resolves.toMatchObject({ ok: true });
    }
    const identities = (handleMessage.mock.calls as unknown as Array<[{ routing: { cancellationId: string } }]>)
      .map(([message]) => message.routing.cancellationId);
    expect(new Set(identities).size).toBe(2);
  });

  it('denies non-key principals, scoped keys and non-canonical bodies', async () => {
    const handleMessage = vi.fn();
    const instance = keyBackend(shardDirectory(fromAny(handleMessage)));
    const list = keyFrame('shards.list', {});

    await expect(instance.handleCompanionUiKeyShardAction({
      requestId: 'r1', ...KEY_SOCKET, principal: { id: 'local', mode: 'insecure_local' }, rawBodyBase64Url: list,
    })).resolves.toEqual(DENIED);
    await expect(instance.handleCompanionUiKeyShardAction({
      requestId: 'r2', ...KEY_SOCKET, principal: { ...KEY_PRINCIPAL, scope: 'satellite' }, rawBodyBase64Url: list,
    })).resolves.toEqual(DENIED);
    await expect(instance.handleCompanionUiKeyShardAction({
      requestId: 'r3', ...KEY_SOCKET, rawBodyBase64Url: `${list}=`,
    })).resolves.toEqual(DENIED);
    await expect(instance.handleCompanionUiKeyShardAction({
      requestId: 'r5',
      ...KEY_SOCKET,
      rawBodyBase64Url: keyFrame('shards.history', { shardId: 'unknown-shard' }),
    })).resolves.toEqual(DENIED);
    expect(handleMessage).not.toHaveBeenCalled();
  });

  it('stops a shard for a key session, which the gateway lets through where she has a voice', async () => {
    const instance = keyBackend(shardDirectory(fromAny(vi.fn())));
    await expect(instance.handleCompanionUiKeyShardAction({
      requestId: 'r1',
      ...KEY_SOCKET,
      rawBodyBase64Url: keyFrame('shards.interrupt', { shardId: SHARD_ID, interactionId: 'interaction-1' }),
    })).resolves.toMatchObject({ ok: true, response: { interactionId: 'interaction-1', interrupted: false } });
  });
});
