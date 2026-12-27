import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GATEWAY_RPC_INBOUND_FRAMES } from '../../boundary/gateway/transport-flow-limits.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import { createSignedInPages } from './__tests__/signed-in-person.js';
import { createBrowserDiscordMirror } from './companion-ui-discord-mirror.js';
import {
  COMPANION,
  createTwoChannelWorld,
  ROBIN_ON_DISCORD,
  ROBINS_MESSAGES,
  type TwoChannelWorld,
} from './own-conversation.test-support.js';

vi.mock('discord.js', async importOriginal => (
  (await import('../../test-support/discord-without-network.js')).discordWithoutNetwork(importOriginal)
));

const otherCompanion = createCompanionId('22222222-2222-4222-8222-222222222222');
const enabled = { mirrorToOwnerDiscordFor: COMPANION, channelPrivacy: 'private' } as const;
let world: TwoChannelWorld | undefined;

afterEach(() => {
  world?.dispose();
  world = undefined;
});

async function bondedOwner() {
  world = await createTwoChannelWorld();
  await world.onDiscord('earlier Discord message');
  await world.inTheApp('conversation.interact', { content: 'in the app' });
  await world.harness.agent.waitForIdle();
  await world.contacts.setChannelBonding(world.robin.contactId, 'discord', ROBIN_ON_DISCORD, true);
  const signed = createSignedInPages(COMPANION).attachment(world.robin);
  const { actor } = signed;
  const attachment = { ...signed, actor: { ...actor, operator: { ...actor.operator, role: 'owner' as const } } };
  const send = vi.fn(async (_channel: string, _text: string, _recipient: string) => {});
  const mirror = createBrowserDiscordMirror({
    companionId: COMPANION, config: enabled, contacts: world.contacts, sessions: world.harness.sessionManager, send,
  })!;
  return { world, signed, mirror, send, turn: { attachment, question: 'hello', reply: 'hi' } };
}

describe('private Discord copies of completed browser turns', () => {
  it('is disabled unless the owner chose this exact companion on a private Companion UI', () => {
    const dependencies = fromPartial<Parameters<typeof createBrowserDiscordMirror>[0]>({ companionId: COMPANION });
    for (const config of [
      { channelPrivacy: 'private' },
      { ...enabled, mirrorToOwnerDiscordFor: otherCompanion },
      { ...enabled, channelPrivacy: 'public' },
    ] as const) {
      expect(createBrowserDiscordMirror({ ...dependencies, config })).toBeUndefined();
    }
  });

  it('copies one labeled, text-only exchange to the proven DM and refuses other roles and mismatched threads', async () => {
    const { world, signed, mirror, send, turn } = await bondedOwner();
    const other = createSignedInPages(otherCompanion).attachment(world.robin);
    const read = vi.spyOn(world.contacts, 'getById');
    mirror({ ...turn, attachment: {
      ...other, actor: { ...other.actor, operator: turn.attachment.actor.operator },
    } });
    mirror({ ...turn, attachment: signed });
    mirror({ ...turn, attachment: { ...turn.attachment, channel: { ...signed.channel, id: 'other' } } });
    mirror({ ...turn, reply: '  ' });
    mirror(turn);
    await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith(
      ROBINS_MESSAGES, '**You**\nhello\n\n**Companion**\nhi', ROBIN_ON_DISCORD,
    ));
    expect(read).toHaveBeenCalledOnce();
  });

  it('serializes and bounds queued sends without retrying a failed send or blocking the caller', async () => {
    const { mirror, send, turn } = await bondedOwner();
    const first = Promise.withResolvers<void>();
    send.mockReturnValueOnce(first.promise);
    const replies = Array.from({ length: GATEWAY_RPC_INBOUND_FRAMES }, (_, i) => String(i));
    for (const reply of [...replies, 'excess']) mirror({ ...turn, reply });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    first.reject(new Error('network unavailable'));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(replies.length));
    expect(send.mock.calls.map(([, text]) => text.split('\n').at(-1))).toEqual(replies);
  });

  it('checks the bond again when a queued turn reaches the front', async () => {
    const { world, mirror, send, turn } = await bondedOwner();
    const first = Promise.withResolvers<void>();
    send.mockReturnValueOnce(first.promise);
    mirror(turn);
    mirror({ ...turn, reply: 'must never leave the app' });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await world.contacts.setChannelBonding(world.robin.contactId, 'discord', ROBIN_ON_DISCORD, false);
    const read = vi.spyOn(world.contacts, 'getById');
    first.resolve();
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith(world.robin.contactId));
    expect(send).toHaveBeenCalledOnce();
  });

  it('skips ambiguous destinations even when two DM histories both look private', async () => {
    const { world, mirror, send, turn } = await bondedOwner();
    await world.onDiscord('other DM', { channelId: '200000000000000099' });
    await world.harness.agent.waitForIdle();
    const read = vi.spyOn(world.harness.sessionManager, 'createCapturedSessionReads');
    mirror(turn);
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    expect(send).not.toHaveBeenCalled();
  });
});
