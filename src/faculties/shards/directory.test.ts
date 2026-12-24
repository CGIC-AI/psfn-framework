import { describe, expect, it } from 'vitest';
import { fromAny } from '@total-typescript/shoehorn';
import type { SubstrateMessage } from '../../shared/contracts/runtime.js';
import type { ShardChatAuthor } from '../../shared/contracts/shard-directory.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import { LiveShardDirectory } from './directory.js';

const parentCompanionId = createCompanionId('11111111-1111-4111-8111-111111111111');
const shardId = 'shard-1';

function person(name: string): ShardChatAuthor {
  return {
    kind: 'hub_attachment',
    attachment: fromAny({
      deviceActor: { kind: 'hub_device', principal: { companionId: parentCompanionId }, connectionId: `connection-${name}` },
      actor: { kind: 'human', principalId: name, companionId: parentCompanionId, contact: { contactId: `contact-${name}` } },
      channel: { source: 'server', id: `hub-device:${name}`, companionId: parentCompanionId },
    }),
  };
}

/** One of the sockets the holder of an operator key has open. */
function keySocket(socket: string): ShardChatAuthor {
  return { kind: 'operator_key', principalId: 'operator-key', connectionId: socket };
}

function fixture() {
  /** Running turns by the identity the shard's agent was told to cancel them by. */
  const running = new Map<string, { authorId: string; stop: () => void }>();
  const stopped: string[] = [];
  const directory = new LiveShardDirectory({
    parentCompanionId: () => parentCompanionId,
    refreshDeployments: () => undefined,
    deployments: () => [{ id: shardId, name: 'Research', task: 'Research', startedAt: 1, state: 'ready', health: 'healthy' }],
    intakeScreening: null,
  });
  directory.register(shardId, {
    channelId: `shard:${shardId}:human`,
    agentLoop: fromAny({
      handleMessage: async (message: SubstrateMessage) => {
        const identity = message.routing!.cancellationId!;
        await new Promise<void>(resolve => running.set(identity, { authorId: message.authorId, stop: resolve }));
        running.delete(identity);
        return { content: 'done', channelId: message.channelId, metadata: { inputTokens: 1, outputTokens: 1 } };
      },
      cancelTurn: (identity: string) => {
        const turn = running.get(identity);
        if (!turn) return { status: 'owner_mismatch' };
        stopped.push(turn.authorId);
        turn.stop();
        return { status: 'signaled' };
      },
    }),
  });
  const say = (author: ShardChatAuthor, requestId: string) => directory
    .sendShardChat({ parentCompanionId, shardId, requestId, content: 'hello', author });
  const interrupt = (author: ShardChatAuthor, interactionId: string) => directory
    .interruptShardChat({ parentCompanionId, shardId, interactionId, author }).interrupted;
  return { say, interrupt, stopped, running };
}

describe('LiveShardDirectory interruption (psfn-framework-13otc)', () => {
  it('stops only the turn of the connection that asks, even when two chose the same request id', async () => {
    const { say, interrupt, stopped, running } = fixture();
    const first = say(person('one'), 'same-id');
    const second = say(person('two'), 'same-id');
    expect(running.size).toBe(2);

    expect(interrupt(person('three'), 'same-id')).toBe(false);
    expect(stopped).toEqual([]);

    expect(interrupt(person('two'), 'same-id')).toBe(true);
    await second;
    expect(stopped).toEqual(['two']);
    expect(interrupt(person('two'), 'same-id')).toBe(false);

    expect(interrupt(person('one'), 'same-id')).toBe(true);
    await first;
    expect(stopped).toEqual(['two', 'one']);
  });

  it('lets one socket of a key owner stop only what it started', async () => {
    const { say, interrupt, running } = fixture();
    const first = say(keySocket('first'), 'same-id');
    expect(interrupt(keySocket('second'), 'same-id')).toBe(false);
    const second = say(keySocket('second'), 'same-id');
    expect(running.size).toBe(2);

    expect(interrupt(keySocket('first'), 'same-id')).toBe(true);
    await first;
    expect(running.size).toBe(1);
    expect(interrupt(keySocket('second'), 'same-id')).toBe(true);
    await second;
  });
});
