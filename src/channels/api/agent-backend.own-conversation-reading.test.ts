import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from '@sinclair/typebox';
import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { textResult } from '../../core/tools/results.js';
import { createSessionTool } from '../../core/tools/session.js';
import { SubagentFaculty } from '../../faculties/subagents/faculty.js';
import { buildSubagentWorkSpec } from '../../faculties/subagents/work-spec.js';
import { composeCompanionDmChannelId } from '../../shared/contracts/companion-channels.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import { NO_CAPABILITY_REQUIREMENT, withCapabilityRequirement } from '../../system/capabilities/requirements.js';
import {
  COMPANION,
  createTwoChannelWorld,
  ROBIN_ON_DISCORD,
  ROBINS_MESSAGES,
  ROBINS_THREAD,
  type TwoChannelWorld,
  writeOldLine,
} from './own-conversation.test-support.js';

vi.mock('discord.js', async importOriginal => (
  (await import('../../test-support/discord-without-network.js')).discordWithoutNetwork(importOriginal)
));

const SAMS_MESSAGES = '200000000000000005';
const ROOM = '210000000000000003';
const COMPANION_DM = composeCompanionDmChannelId(COMPANION, createCompanionId('22222222-2222-4222-8222-222222222222'));

let world: TwoChannelWorld;

afterEach(() => {
  vi.useRealTimers();
  world.dispose();
});

/** The session tool as the companion has it. The search over files reads them here instead of starting `rg`. */
function createSessionToolOfWorld(): ReturnType<typeof createSessionTool> {
  const { sessionManager, dataDir } = world.harness;
  return createSessionTool({
    manager: sessionManager,
    llmProvider: fromPartial({}),
    sessionsDir: dataDir,
    dataDir,
    runRipgrep: async ({ sessionsDir, pattern }) => ({
      truncated: false,
      matches: readdirSync(sessionsDir).filter(name => name.endsWith('.jsonl')).flatMap(filePath => (
        readFileSync(join(sessionsDir, filePath), 'utf8').split('\n')
          .map((lineText, index) => ({ filePath, lineNumber: index + 1, lineText }))
          .filter(match => match.lineText.includes(pattern))
      )),
    }),
  });
}

/**
 * Everybody spoke about a lighthouse. The owner has reset Robin's private messages once; the
 * session before and the one since then both have an archive.
 */
async function everybodySpoke(bonded: boolean): Promise<{ today: string }> {
  const before = await createTwoChannelWorld({ trust: 'trusted' });
  const { sessionManager } = before.harness;
  const byRobin = { authorId: ROBIN_ON_DISCORD, channelVisibility: 'private' };
  writeOldLine(before, '2026-10-01', {
    ...byRobin, channelId: ROBINS_MESSAGES, content: 'lighthouse long before the reset',
  });
  await before.onDiscord('lighthouse before the reset');
  const { newLogicalSessionId: today } = sessionManager.resetSourceChannelSession({
    sourceChannelId: ROBINS_MESSAGES, reason: 'a fresh start',
  });
  writeOldLine(before, '2026-11-01', { ...byRobin, channelId: today, content: 'lighthouse of last month' });
  await before.onDiscord('lighthouse of today');
  await before.onDiscord('lighthouse of Sam', { channelId: SAMS_MESSAGES, authorId: '100000000000000005', authorName: 'Sam' });
  await before.onDiscord('lighthouse in the room', { channelId: ROOM, guildId: '220000000000000001' });
  sessionManager.recordUserMessage(COMPANION_DM, 'lighthouse between companions', 'sibling', 'Sibling', true);
  await before.inTheApp('conversation.interact', { content: 'lighthouse in the app' });
  if (bonded) await before.contacts.setChannelBonding(before.robin.contactId, 'discord', ROBIN_ON_DISCORD, true);

  world = await createTwoChannelWorld({ restartOf: before });
  world.harness.agent.registerTool(createSessionToolOfWorld(), 'core');
  return { today };
}

/** The last answer of a tool in a request to the model. */
function toolAnswerIn(request: Record<string, unknown>): string {
  const messages = request.messages as Array<{ role: string; content: unknown }>;
  const answer = messages.findLast(message => message.role === 'tool')!.content;
  return typeof answer === 'string' ? answer : (answer as Array<{ text: string }>).map(part => part.text).join('');
}

/** What the companion gets back when she uses the session tool while answering in the app. */
async function lookUpInTheApp(parameters: Record<string, unknown>): Promise<string> {
  world.replyWith({ content: '', toolCall: { name: 'session', arguments: parameters } });
  await world.inTheApp('conversation.interact', { content: 'can you look that up?' });
  return toolAnswerIn(world.wire.at(-1)!);
}

/** What a worker finds that she sends while answering in the app; `meanwhile` happens before it starts. */
async function lookUpByWorker(meanwhile: () => void = () => undefined): Promise<string> {
  const { agent, eventBus, llmClient, sessionStore, config } = world.harness;
  const workers = new SubagentFaculty({
    eventBus, sessionStore, config, llmProvider: llmClient, embeddingService: null, memoryProvider: null,
    parentSystemPrompt: 'You look things up.',
    toolCatalogProvider: () => ({ core: [createSessionToolOfWorld()], extended: [] }),
  });
  agent.registerTool(withCapabilityRequirement({
    name: 'send_worker', label: 'send_worker', description: 'Sends a worker.', parameters: Type.Object({}),
    execute: async () => {
      meanwhile();
      const { content } = await workers.execute({
        name: 'look up', task: 'Find the lighthouse.', capabilities: ['identity.read'], workSpec: buildSubagentWorkSpec(),
      });
      return textResult(content);
    },
  }, NO_CAPABILITY_REQUIREMENT), 'core');
  const before = world.wire.length;
  world.replyWith({ content: '', toolCall: { name: 'send_worker', arguments: {} } });
  world.replyWith({ content: '', toolCall: { name: 'session', arguments: { action: 'search', limit: 20, query: 'lighthouse' } } });
  await world.inTheApp('conversation.interact', { content: 'can somebody look that up?' });
  // She sends the worker, it searches and answers, and she passes the answer on.
  expect(world.wire).toHaveLength(before + 4);
  return toolAnswerIn(world.wire[before + 2]!);
}

describe('what the companion can look up while a trusted person is in the app', () => {
  it.each(['search', 'grep'])('finds with %s also what they said in private, and nothing else', async action => {
    const found = async (): Promise<string[]> => {
      const { hits } = JSON.parse(await lookUpInTheApp({
        action, limit: 20, query: 'lighthouse', pattern: 'lighthouse',
      })) as { hits: Array<{ snippet: string }> };
      // The index keeps the newest lines of a long conversation under two ids.
      return [...new Set(hits.map(hit => hit.snippet))].sort();
    };

    await everybodySpoke(false);
    const apart = await found();
    world.dispose();
    await everybodySpoke(true);
    const together = await found();

    expect(apart).toEqual(['lighthouse between companions', 'lighthouse in the room']);
    expect(together).toEqual([
      ...apart, 'lighthouse in the app', 'lighthouse of last month', 'lighthouse of today',
    ].sort());
  });

  it('finds what they said a month ago in private messages they have not written since', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-11-01T12:00:00Z') });
    world = await createTwoChannelWorld({ trust: 'trusted' });
    world.harness.agent.registerTool(createSessionToolOfWorld(), 'core');
    await world.contacts.setChannelBonding(world.robin.contactId, 'discord', ROBIN_ON_DISCORD, true);
    await world.onDiscord('lighthouse of last month');
    vi.setSystemTime(Date.parse('2026-12-01T12:00:00Z'));
    // The list of a person's last lines anywhere holds twenty.
    for (let line = 1; line <= 25; line += 1) {
      await world.inTheApp('conversation.interact', { content: `line ${line}` });
    }

    const { hits } = JSON.parse(await lookUpInTheApp({ action: 'search', query: 'lighthouse' })) as {
      hits: Array<{ snippet: string }>;
    };
    expect(hits.map(hit => hit.snippet)).toEqual(['lighthouse of last month']);
    // The timeline itself goes back a week.
    expect(JSON.stringify(world.wire.at(-2)!.messages)).not.toContain('of last month');
  });

  it('lists the session of today of their private messages, not the one the owner has reset', async () => {
    const listed = async (): Promise<string[]> => {
      const { sessions } = JSON.parse(await lookUpInTheApp({ action: 'list', limit: 20 })) as {
        sessions: Array<{ sessionId: string }>;
      };
      return sessions.map(session => session.sessionId).sort();
    };

    await everybodySpoke(false);
    const apart = await listed();
    world.dispose();
    const { today } = await everybodySpoke(true);
    const together = await listed();

    expect(apart).toEqual([COMPANION_DM, ROBINS_THREAD, ROOM].sort());
    const archives = world.harness.sessionManager.getJournalSessionGroup(today).sessionIds.filter(id => id !== today);
    expect(archives).toHaveLength(2);
    expect(together).toEqual([...apart, ...archives].sort());
  });

  it('may open the session of today of their private messages, not the one the owner has reset', async () => {
    const { today } = await everybodySpoke(true);
    const open = (sessionId: string): Promise<string> => lookUpInTheApp({ action: 'resume', sessionId });

    // Readable, but only an api session can be made the active one.
    expect(await open(today)).toContain('cannot become the active session');
    expect(await open(ROBINS_MESSAGES)).toContain('is not readable from this conversation');
    expect(await open(SAMS_MESSAGES)).toContain('is not readable from this conversation');
  });

  it.each([
    { ownerResets: false, inPrivate: ['lighthouse in the app', 'lighthouse of last month', 'lighthouse of today'] },
    { ownerResets: true, inPrivate: [] },
  ])('can be looked up by a worker she sends, unless it was reset since: $ownerResets', async ({ ownerResets, inPrivate }) => {
    await everybodySpoke(true);
    const { hits } = JSON.parse(await lookUpByWorker(() => {
      if (!ownerResets) return;
      world.harness.sessionManager.resetSourceChannelSession({ sourceChannelId: ROBINS_MESSAGES, reason: 'once more' });
    })) as { hits: Array<{ snippet: string }> };

    expect([...new Set(hits.map(hit => hit.snippet))].sort()).toEqual([
      'lighthouse between companions', 'lighthouse in the room', ...inPrivate,
    ].sort());
  });
});
