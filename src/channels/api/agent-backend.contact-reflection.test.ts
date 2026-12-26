import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fromPartial } from '@total-typescript/shoehorn';
import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContactStorePort } from '../../core/contacts/contact-store-port.js';
import { createReflectionTemplateRuntime } from '../../core/scheduler/reflection-template-runtime.js';
import { Scheduler } from '../../core/scheduler/scheduler.js';
import { InternalStateComputer } from '../../core/self-model/state.js';
import { PostgresEpisodicStore } from '../../faculties/memory/episodic/postgres-store.js';
import { MemoryExtractor } from '../../faculties/memory/extraction.js';
import { EventBus } from '../../shared/event-bus.js';
import { FakeEpisodicPool } from '../../test-support/fake-postgres-episodic-pool.js';
import { InMemoryMemoryStore } from '../../test-support/in-memory-memory-store.js';
import { createTestPostgresContactStore } from '../../test-support/postgres-contact-store.js';
import { captureWire } from '../../test-support/reasoning-wire.js';
import { createApiTurnHarness } from './agent-backend.test-support.js';

/**
 * A contact record names the channel a person talks on. After `session
 * new|resume` what they say there is stored in the session the companion
 * switched to, next to whatever other people say in it. A reflection about the
 * person reads what came in on their channel (psfn-framework-sjc5b).
 */
describe('work about a person while the companion is in another session', () => {
  const ALEX = 'operator-key-a';
  const ROBIN = 'operator-key-b';
  const SHARED = 'session-evening';

  let dir: string;
  let harness: ReturnType<typeof createApiTurnHarness>;
  let requests: ReturnType<typeof captureWire>;
  let contacts: ContactStorePort;
  let episodes: PostgresEpisodicStore;
  let memories: InMemoryMemoryStore;

  beforeEach(async () => {
    requests = captureWire({ reply: () => ({ content: 'I hear you.', promptTokens: 3, completionTokens: 1 }) });
    dir = mkdtempSync(join(tmpdir(), 'contact-reflection-'));
    harness = createApiTurnHarness();
    contacts = (await createTestPostgresContactStore(ALEX)).store;
    harness.agent.contactStore = contacts;
    episodes = new PostgresEpisodicStore(fromPartial<Pool>(new FakeEpisodicPool()));
    memories = new InMemoryMemoryStore();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    harness.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  async function say(principal: string, content: string): Promise<void> {
    const recorded = async () => (await harness.sessionStore.getRecentSourceTurnRecords(`api:${principal}`, 100)).length;
    const before = await recorded();
    expect(await harness.backend.runChatCompletion({
      principal: { id: principal, mode: 'api_key' },
      headers: {},
      request: { model: 'test', messages: [{ role: 'user', content }] },
    } as never)).toMatchObject({ ok: true });
    // The record that says which session the turn went to follows the reply.
    await vi.waitUntil(async () => await recorded() > before);
  }

  const contactId = async (principal: string) => (await contacts.getByChannelIdentity('api', principal))!.id;

  /** An episode and a memory of the shared session, about one of the people in it. */
  async function remember(principal: string, what: string): Promise<void> {
    const contact = await contactId(principal);
    const now = new Date().toISOString();
    await episodes.createEpisode({
      id: `episode-${principal}`,
      title: 'An evening',
      landmark: `Episode: ${what}`,
      startedAt: now,
      endedAt: now,
      participantContactIds: [contact],
      salience: { score: 0.5 },
      affect: { labels: [] },
      themes: [],
      spanRefs: [{ spanId: `span-${principal}`, sessionId: SHARED }],
      artifactRefs: [],
      provenanceRefs: [],
    });
    memories.insertMemory({
      id: `memory-${principal}`,
      text: `Memory: ${what}`,
      type: 'semantic',
      importance: 0.5,
      confidence: 0.9,
      emotionalValence: 0,
      salience: 0.5,
      sourceRef: 'source:turn',
      extractedAt: Date.now(),
      lastAccessed: Date.now(),
      accessCount: 0,
      tags: [],
      sensitivity: 'personal',
      contactId: contact,
      provenance: { channelId: SHARED },
    });
  }

  /** What a scheduled daily review about the person is given to read; nothing when it is skipped. */
  async function review(principal: string, memoryExtractor?: MemoryExtractor): Promise<string> {
    const prompts: string[] = [];
    const state = new InternalStateComputer().computeState({
      emotionState: {
        vad: { valence: 0, arousal: 0, dominance: 0 },
        mood: { valence: 0, arousal: 0, dominance: 0 },
        discrete: {},
        confidence: 0.8,
      },
      activeConcerns: [],
      trustLevel: 'trusted',
      contactId: await contactId(principal),
      sessionMetrics: { userMessageText: '', responseText: '', toolCallCount: 0, recentTurnCount: 1 },
    });
    const runtime = createReflectionTemplateRuntime({
      scheduler: new Scheduler(new EventBus(), { tickIntervalMs: 60_000, heartbeatIntervalMs: 1_800_000 }),
      agentLoop: {
        handleMessage: async (message) => {
          prompts.push(message.content);
          return { content: 'It was a full day.' };
        },
        getCurrentInternalState: () => state,
        getCurrentMetacognitiveFlags: () => [],
        ...(memoryExtractor ? { memoryExtractor } : {}),
      },
      dataDir: dir,
      runtimeOptions: {
        eventBus: harness.eventBus,
        sessionManager: harness.sessionManager,
        contactStore: contacts,
        episodicWatermarkStore: episodes,
        episodicReviewStore: episodes,
        memoryMaintenanceStore: memories.asPort(),
        reflectionNoveltyGate: { minNewEntries: 1 },
      },
    });
    await runtime.runDeferredTemplate('daily-review', { requestedSource: 'scheduled' });
    // The next message is newer than the review, also on a fast machine.
    const reviewedAt = Date.now();
    await vi.waitUntil(() => Date.now() > reviewedAt);
    return prompts.join('\n');
  }

  it('reviews the day when the person goes on talking, and covers what they say now', async () => {
    await say(ALEX, 'The harbour was foggy.');
    expect(await review(ALEX)).toContain('The harbour was foggy.');
    expect(await review(ALEX)).toBe('');

    harness.sessionManager.setActiveContextSession(SHARED);
    await say(ALEX, 'The telescope arrived.');
    await remember(ALEX, 'the telescope');

    const prompt = await review(ALEX);
    expect(prompt).toContain('2 recorded conversation messages');
    expect(prompt).toContain('The telescope arrived.');
    expect(prompt).toContain('Episode: the telescope');
    expect(prompt).toContain('Memory: the telescope');
    expect(prompt).not.toContain('[Daily Evidence Grounding Degraded]');
  });

  it('never reads what someone else says in the session they share', async () => {
    await say(ALEX, 'The harbour was foggy.');
    await say(ROBIN, 'Good evening.');
    harness.sessionManager.setActiveContextSession(SHARED);
    await say(ROBIN, 'Keep my surprise a secret.');
    await remember(ROBIN, 'the surprise');

    // Nothing has come in on this channel since the switch.
    const before = await review(ALEX);
    expect(before).toContain('The harbour was foggy.');
    expect(before).not.toContain('surprise');

    await say(ALEX, 'The telescope arrived.');
    for (let line = 0; line < 7; line += 1) await say(ROBIN, `The surprise needs a ribbon, part ${line}.`);
    // Where the companion has gone since does not matter either.
    harness.sessionManager.setActiveContextSession('session-night');

    const after = await review(ALEX);
    expect(after).toContain('The telescope arrived.');
    expect(after).not.toContain('surprise');
    expect(after).not.toContain('[Daily Evidence Grounding Degraded]');
  });

  it('waits for the memories of what the person just said', async () => {
    await say(ALEX, 'The harbour was foggy.');
    harness.sessionManager.setActiveContextSession(SHARED);
    await say(ALEX, 'The telescope arrived.');
    const waits: unknown[] = [];
    harness.eventBus.on('memory.extraction.flush', (event) => { waits.push(event); });
    let finish = (): void => {};
    const answered = new Promise<void>((resolve) => { finish = resolve; });
    const extractor = new MemoryExtractor(
      fromPartial({
        complete: async () => {
          await answered;
          return { content: '<response></response>', model: 'test', inputTokens: 1, outputTokens: 1, toolCalls: [], stopReason: 'end_turn' };
        },
      }),
      harness.sessionManager,
      memories.asPort(),
      fromPartial({ embed: async () => new Float32Array(8), embedBatch: async () => [], dims: 8 }),
      harness.eventBus,
      { extractionInterval: 1 } as never,
      undefined,
      harness.sessionStore,
    );
    // The job after a turn extracts from the session the turn was recorded in.
    const extraction = extractor.maybeExtract(SHARED);
    const asked = vi.spyOn(extractor, 'getPendingExtractionPromise');

    const reviewing = review(ALEX, extractor);
    await vi.waitUntil(() => asked.mock.calls.length > 0);
    finish();
    await Promise.all([extraction, reviewing]);

    expect(waits).toMatchObject([{ phase: 'completed', channelId: SHARED }]);
  });

  it('leaves a note for the person where they are talking now', async () => {
    harness.sessionManager.setActiveContextSession(SHARED);
    await say(ALEX, 'The telescope arrived.');

    // The return note of a free-time block is addressed like this (free-time-lane.ts).
    harness.sessionManager.appendContextSystemNote(
      await harness.sessionManager.resolveSessionOfSourceChannel(`api:${ALEX}`),
      'I finished the drawing of the harbour.',
      'free_time_return',
    );

    await say(ALEX, 'Anything new?');
    expect(JSON.stringify(requests.at(-1))).toContain('I finished the drawing of the harbour.');
  });

  it('covers a conversation the operator reset, and nothing from before', async () => {
    const reset = (sourceChannelId: string) => harness.sessionManager.resetSourceChannelSession({
      sourceChannelId, reason: 'fresh start',
    });
    await say(ALEX, 'The harbour was foggy.');
    const { newLogicalSessionId } = reset(`api:${ALEX}`);
    expect(await review(ALEX)).toBe('');

    await say(ALEX, 'The telescope arrived.');
    // A reminder is addressed to the session itself, so its text names no other origin.
    harness.sessionManager.recordAssistantMessage(newLogicalSessionId, 'Remember the tripod.');
    const prompt = await review(ALEX);
    expect(prompt).toContain('3 recorded conversation messages');
    expect(prompt).toContain('The telescope arrived.');
    expect(prompt).toContain('Remember the tripod.');
    expect(prompt).not.toContain('harbour');

    // The session a person shares can be retired as well.
    harness.sessionManager.setActiveContextSession(SHARED);
    await say(ROBIN, 'Keep my surprise a secret.');
    reset(SHARED);
    expect(await review(ROBIN)).toBe('');
  });
});
