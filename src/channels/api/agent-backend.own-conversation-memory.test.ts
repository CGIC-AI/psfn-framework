import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemoryBiographicalProfileStore } from '../../faculties/memory/biographical/in-memory-store.js';
import { createRuntimeBiographicalProjection } from '../../faculties/memory/biographical/runtime-projection.js';
import type { BiographicalClaimSource } from '../../faculties/memory/biographical/types.js';
import { PostgresEpisodicStore } from '../../faculties/memory/episodic/postgres-store.js';
import type { MemoryStorePort } from '../../faculties/memory/memory-store-port.js';
import { MemoryRetriever } from '../../faculties/memory/retrieval.js';
import type { ScratchpadEntry } from '../../faculties/memory/scratchpad-types.js';
import { createMemoryTool, createScratchpadTool } from '../../faculties/memory/tools.js';
import { createDefaultBiographicalDepthPolicy } from '../../system/config/biographical-depth-policy.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { FakeEpisodicPool } from '../../test-support/fake-postgres-episodic-pool.js';
import {
  COMPANION,
  createTwoChannelWorld,
  ROBIN_ON_DISCORD,
  ROBINS_MESSAGES,
  ROBINS_THREAD,
  type TwoChannelWorld,
} from './own-conversation.test-support.js';

vi.mock('discord.js', async importOriginal => (
  (await import('../../test-support/discord-without-network.js')).discordWithoutNetwork(importOriginal)
));

const SAM_ON_DISCORD = '100000000000000005';
const SAMS_MESSAGES = '200000000000000005';
const ROOM = '210000000000000003';

let world: TwoChannelWorld;

afterEach(() => world.dispose());

/** A trusted person who spoke in the app and on Discord; the owner has reset the private messages once. */
async function robinSpokeOnBoth(bonded: boolean): Promise<{ today: string }> {
  world = await createTwoChannelWorld({
    trust: 'trusted',
    config: { activeMemoryRetrievalMode: 'inline', activeMemoryInlineBudgetMs: 10_000 },
  });
  await world.onDiscord('before the reset');
  const { newLogicalSessionId: today } = world.harness.sessionManager.resetSourceChannelSession({
    sourceChannelId: ROBINS_MESSAGES, reason: 'a fresh start',
  });
  await world.onDiscord('hello again');
  await world.inTheApp('conversation.interact', { content: 'and hello from here' });
  if (bonded) await world.contacts.setChannelBonding(world.robin.contactId, 'discord', ROBIN_ON_DISCORD, true);
  return { today };
}

/** Episodes that name nobody, and something she keeps to the conversation it was said in. */
async function rememberTheWalk(today: string): Promise<void> {
  const episodicStore = new PostgresEpisodicStore(fromAny(new FakeEpisodicPool()));
  for (const [told, channelId] of Object.entries({
    'in the app': ROBINS_THREAD,
    'in private messages': today,
    'before the reset': ROBINS_MESSAGES,
    'by Sam': SAMS_MESSAGES,
    'in the room': ROOM,
  })) {
    await episodicStore.createCompanionAuthoredEpisode({
      id: `walk-${channelId}`, title: `The walk to the lighthouse, told ${told}`, landmark: 'A walk to the lighthouse.',
      startedAt: '2026-12-01T10:00:00.000Z', endedAt: '2026-12-01T10:30:00.000Z',
      threadId: `thread-${channelId}`, channelId, participantContactIds: [],
      salience: { score: 0.9 }, affect: { labels: ['warm'] }, themes: ['lighthouse'],
      spanRefs: [{ spanId: `span-${channelId}`, channelId, sessionId: channelId }],
      artifactRefs: [], provenanceRefs: [],
    });
  }

  const biography = new InMemoryBiographicalProfileStore();
  for (const [target, sourceChannelId] of [['tea', today], ['soup', ROBINS_MESSAGES]] as const) {
    await biography.writeClaim({
      subject: { kind: 'companion', companionId: COMPANION, subjectVersion: 1 },
      kind: 'stable-preference',
      value: { kind: 'stable-preference', schemaVersion: 1, domain: 'food', target, polarity: 'likes' },
      basis: 'explicit', status: 'active', confidence: 1, portabilityScope: 'origin_only', now: new Date(),
      sources: [{
        ref: `memory:${target}`, revision: '1', sourceChannelId, sensitivityAtProjection: 'personal',
        evidenceDigest: 'a'.repeat(64), subjectEvidenceDigest: 'b'.repeat(64), consentFingerprint: 'c'.repeat(64),
      }],
    });
  }

  const { agent, sessionStore } = world.harness;
  const none = async (): Promise<[]> => [];
  const facts = fromPartial<MemoryStorePort>({
    searchByEmbedding: none, searchByText: none, getMemoriesByContact: none, getMemoriesByChannel: none,
    getRecentlyAccessedMemories: none, getRecentContactShape: async () => undefined,
    listRecentMemoryTexts: none,
  });
  agent.memoryProvider = new MemoryRetriever(
    facts,
    fromPartial({ embed: async () => new Float32Array(1024), dims: 1024 }),
    fromPartial<SubstrateConfig>({
      defaultContextWindow: 128_000, modelRoster: {},
      embeddingProvider: 'transformers', embeddingModel: 'unused', embeddingDims: 1024,
    }),
    undefined,
    world.contacts,
    null,
    episodicStore,
    null,
    false,
    createRuntimeBiographicalProjection({
      store: biography,
      revalidator: {
        revalidate: async (claims: readonly (readonly BiographicalClaimSource[])[]) => (
          claims.map(sources => ({ status: 'valid', currentSources: [...sources] }))
        ),
      },
      contactStore: world.contacts,
      companionId: COMPANION,
      policy: createDefaultBiographicalDepthPolicy(),
    }),
  );
  agent.registerTool(createMemoryTool(fromPartial({}), facts, { episodicStore, sessionReader: sessionStore }), 'core');
}

/** Who told her about the walk, as far as a text for the model says so. */
function toldIn(text: string): string[] {
  return [...new Set([...text.matchAll(/told (in the app|in private messages|before the reset|by Sam|in the room)/gu)]
    .map(match => match[1]!))].sort();
}

function lastPrompt(): string {
  return JSON.stringify(world.wire.at(-1)!.messages);
}

/** What a tool gave her while she answered in the app. */
async function useInTheApp(name: string, parameters: Record<string, unknown>): Promise<string> {
  world.replyWith({ content: '', toolCall: { name, arguments: parameters } });
  await world.inTheApp('conversation.interact', { content: 'have a look' });
  const messages = world.wire.at(-1)!.messages as Array<{ role: string; content: unknown }>;
  return JSON.stringify(messages.findLast(message => message.role === 'tool')!.content);
}

describe('what the companion remembers while a trusted person is in the app', () => {
  it.each([
    { bonded: false, walk: ['in the app'], likes: { tea: false, soup: false } },
    { bonded: true, walk: ['in private messages', 'in the app'], likes: { tea: true, soup: false } },
  ])('is what was lived in the app and in private messages when these are one conversation: $bonded', async ({ bonded, walk, likes }) => {
    const { today } = await robinSpokeOnBoth(bonded);
    await rememberTheWalk(today);

    await world.inTheApp('conversation.interact', { content: 'do you remember the walk to the lighthouse?' });
    expect(toldIn(lastPrompt())).toEqual(walk);
    expect(lastPrompt().includes('likes tea')).toBe(likes.tea);
    expect(lastPrompt().includes('likes soup')).toBe(likes.soup);
    expect(world.stored(ROBINS_THREAD).at(-1)).toMatchObject({ role: 'assistant', content: 'I hear you.' });

    expect(toldIn(await useInTheApp('memory', { action: 'episode_search', query: 'lighthouse' }))).toEqual(walk);
    expect(toldIn(await useInTheApp('memory', { action: 'timeline', date: '2026-12-01' }))).toEqual(walk);
    expect(toldIn(await useInTheApp('memory', { action: 'get', episode_id: `walk-${today}` })))
      .toEqual(bonded ? ['in private messages'] : []);
  });

  it('includes the notes she made in private messages, and none she made elsewhere', async () => {
    await robinSpokeOnBoth(true);
    const notes: ScratchpadEntry[] = [];
    const store = fromPartial<MemoryStorePort>({
      listScratchpadEntries: () => notes,
      addScratchpadEntry: async (content: string, { provenance }: Pick<ScratchpadEntry, 'provenance'>) => {
        const entry = { id: `note-${notes.length}`, content, provenance, createdAt: Date.now(), updatedAt: Date.now() };
        notes.push(entry);
        return { entry, evictedIds: [] };
      },
    });
    world.harness.agent.scratchpadProvider = store;
    world.harness.agent.registerTool(createScratchpadTool(store), 'core');
    const noted = async (content: string, from?: Parameters<TwoChannelWorld['onDiscord']>[1]): Promise<void> => {
      world.replyWith({ content: '', toolCall: { name: 'scratchpad', arguments: { action: 'add', content } } });
      await world.onDiscord('please note that', from);
    };
    await noted('Robin brings the cake');
    await noted('Sam brings the candles', { channelId: SAMS_MESSAGES, authorId: SAM_ON_DISCORD, authorName: 'Sam' });
    expect(notes).toHaveLength(2);

    await world.inTheApp('conversation.interact', { content: 'who brings what?' });
    expect(lastPrompt()).toContain('Robin brings the cake');
    expect(lastPrompt()).not.toContain('Sam brings the candles');
    const listed = await useInTheApp('scratchpad', { action: 'list' });
    expect(listed).toContain('Robin brings the cake');
    expect(listed).not.toContain('Sam brings the candles');
  });
});
