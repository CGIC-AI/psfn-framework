import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GatewayClientSessionIntegrityRuntime,
  type SessionIntegritySyncRequest,
} from '../../boundary/gateway/client/session-integrity-runtime.js';
import type { JournalEntry } from '../../core/session/types.js';
import {
  buildCompactionJournalEntry,
  buildMessageJournalEntry,
  signJournalEntry,
  verifyJournalEntryIntegrity,
} from '../../persistence/journals/journal-utils.js';
import { createFilesystemSessionArchivePort } from '../../persistence/journals/journal/port.js';
import type { SessionStoreOptions } from '../../persistence/sessions/store.js';
import {
  createTwoChannelWorld,
  ROBIN_ON_DISCORD,
  ROBINS_MESSAGES,
  type TwoChannelWorld,
} from './own-conversation.test-support.js';

vi.mock('discord.js', async importOriginal => (
  (await import('../../test-support/discord-without-network.js')).discordWithoutNetwork(importOriginal)
));

const KEYRING = { activeVersion: 'v1', keys: { v1: 'long-talk-test-key' } };
const worlds: TwoChannelWorld[] = [];

afterEach(() => {
  for (const world of worlds) world.dispose();
  worlds.length = 0;
});

/** 9,000 private messages, one a minute until now, signed as the gateway signs them. */
function writeLongTalk(dataDir: string, coveredUpTo: number): void {
  const lineCount = 9_000;
  const now = Date.now();
  let previousHmac: string | null = null;
  const lines = Array.from({ length: lineCount }, (_, index) => {
    const id = index + 1;
    const timestamp = now - (lineCount - index) * 60_000;
    const entry: JournalEntry = id === coveredUpTo + 5
      ? buildCompactionJournalEntry(id, ROBINS_MESSAGES, `summary up to ${coveredUpTo}`, coveredUpTo, timestamp)
      : buildMessageJournalEntry(id, {
        channelId: ROBINS_MESSAGES,
        ...(id % 2 === 0
          ? { role: 'assistant' as const }
          : { role: 'user' as const, authorId: ROBIN_ON_DISCORD, authorName: 'Robin' }),
        content: `line ${id}`,
        timestamp,
        channelVisibility: 'private',
      });
    const signed = signJournalEntry(entry, KEYRING, previousHmac);
    previousHmac = signed._hmac ?? null;
    return JSON.stringify(signed);
  });
  writeFileSync(join(dataDir, '20261201_robin_user_000001.jsonl'), `${lines.join('\n')}\n`, 'utf8');
}

/** What a message is charged: round trips to the gateway, lines read, whole files loaded, queries about contacts. */
interface Cost { checks: number; lines: number; wholeFiles: number; queries: number }

/** The store as the agent has it: every check is a round trip, and finished checks are remembered. */
function countingStore(): { options: SessionStoreOptions; counts: Omit<Cost, 'queries'> } {
  const counts = { checks: 0, lines: 0, wholeFiles: 0 };
  const requestSync: SessionIntegritySyncRequest = <T>(method: string, params: Record<string, unknown>) => {
    const { entry, previousHmac } = params as { entry: JournalEntry; previousHmac: string | null };
    if (method === 'session.hmac.sign') return { entry: signJournalEntry(entry, KEYRING, previousHmac) } as T;
    counts.checks += 1;
    return verifyJournalEntryIntegrity(entry, KEYRING, previousHmac) as T;
  };
  const port = createFilesystemSessionArchivePort();
  const counted = <T extends { entries: JournalEntry[] }>(read: T): T => {
    counts.lines += read.entries.length;
    return read;
  };
  return {
    counts,
    options: {
      integrityProvider: new GatewayClientSessionIntegrityRuntime({ endpoint: null, rpcTimeoutMs: 1_000 })
        .createProvider(requestSync),
      sessionArchivePort: {
        ...port,
        readJournalFile: (handle, options) => {
          counts.wholeFiles += 1;
          return counted(port.readJournalFile(handle, options));
        },
        readJournalEntriesBefore: (handle, options) => counted(port.readJournalEntriesBefore(handle, options)),
        readJournalTailEntries: (handle, options) => counted(port.readJournalTailEntries(handle, options)),
        readJournalMatchingEntriesBackward: (handle, options) => port.readJournalMatchingEntriesBackward(handle, {
          ...options,
          matches: (entry) => {
            counts.lines += 1;
            return options.matches(entry);
          },
        }),
      },
    },
  };
}

/** What the first two messages after a start cost, said on one side of a long talk. */
async function costAfterStart(
  side: 'the app' | 'the private messages',
  { bonded, coveredUpTo }: { bonded: boolean; coveredUpTo: number },
): Promise<{ first: Cost; second: Cost }> {
  const empty = await createTwoChannelWorld({ sessionStore: countingStore().options });
  writeLongTalk(empty.harness.dataDir, coveredUpTo);
  // The search index and the contact's record know both channels, as after months of use.
  const used = await createTwoChannelWorld({ sessionStore: countingStore().options, restartOf: empty });
  await used.onDiscord('good morning');
  await used.inTheApp('conversation.interact', { content: 'I am in the app now' });
  if (bonded) await used.contacts.setChannelBonding(used.robin.contactId, 'discord', ROBIN_ON_DISCORD, true);

  const { options, counts } = countingStore();
  const world = await createTwoChannelWorld({ sessionStore: options, restartOf: used });
  worlds.push(world);
  const query = vi.spyOn(world.contactPool, 'query');
  const costOf = async (content: string): Promise<Cost> => {
    Object.assign(counts, { checks: 0, lines: 0, wholeFiles: 0 });
    query.mockClear();
    if (side === 'the app') await world.inTheApp('conversation.interact', { content });
    else await world.onDiscord(content);
    return { ...counts, queries: query.mock.calls.length };
  };
  return { first: await costOf('the first message'), second: await costOf('the second message') };
}

describe('the second channel of a person in a long conversation', () => {
  it('costs the app its newest lines once, however long ago the last summary was', async () => {
    const together = await costAfterStart('the app', { bonded: true, coveredUpTo: 1_000 });
    const apart = await costAfterStart('the app', { bonded: false, coveredUpTo: 1_000 });

    // 8,000 lines are newer than the summary. The history budget holds about 800 of them.
    expect(together.first.checks - apart.first.checks).toBeLessThan(1_000);
    expect(together.first).toMatchObject({ wholeFiles: 0, queries: apart.first.queries });
    expect(together.second).toEqual(apart.second);
  }, 30_000);

  it('costs the private messages no more than the lines of the app', async () => {
    const together = await costAfterStart('the private messages', { bonded: true, coveredUpTo: 8_900 });
    const apart = await costAfterStart('the private messages', { bonded: false, coveredUpTo: 8_900 });

    expect(together.first.checks - apart.first.checks).toBeLessThanOrEqual(2);
    expect(together.first).toMatchObject({ wholeFiles: 0, queries: apart.first.queries });
    expect(together.second).toEqual(apart.second);
  }, 30_000);
});
