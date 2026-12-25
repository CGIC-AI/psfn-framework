import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDmConversationScope } from '../../../core/session/conversation-scope.js';
import { getRequestContext, runWithRequestContext } from '../../../primitives/llm/request-context.js';
import { logger } from '../../../shared/logger.js';
import { InMemoryMemoryStore } from '../../../test-support/in-memory-memory-store.js';
import { MemoryRetriever } from '../retrieval.js';
import type { MemoryStorePort } from '../memory-store-port.js';
import type { PurrMemory } from '../types.js';

const EMBEDDING = new Float32Array([1, 0, 0, 0]);
const LONG_AGO = 1_700_000_000_000;

function memory(id: string, contactId: string, overrides: Partial<PurrMemory> = {}): PurrMemory {
  return {
    id,
    text: `Tea note ${id}`,
    type: 'semantic',
    importance: 0.8,
    confidence: 0.9,
    emotionalValence: 0,
    salience: 0.8,
    sourceRef: 'test:access-recording',
    extractedAt: Date.now(),
    lastAccessed: LONG_AGO,
    accessCount: 0,
    tags: [],
    sensitivity: 'public',
    consentFlags: {},
    contactId,
    provenance: { subjectContactId: contactId },
    ...overrides,
  };
}

function storeWith(...memories: PurrMemory[]): MemoryStorePort {
  const store = new InMemoryMemoryStore();
  for (const entry of memories) store.insertMemory(entry, EMBEDDING);
  return store.asPort();
}

/** Replaces every method that could write a counter. */
function replaceCounterWrites(store: MemoryStorePort, write: () => Promise<never>): void {
  Object.assign(store, {
    updateMemory: write,
    mutateAuthorizedMemorySubjects: write,
    recordMemoryAccess: write,
    recordAuthorizedMemoryAccess: write,
  });
}

/** Wired like production: subject authorization is enforced. */
function retrieverFor(store: MemoryStorePort): MemoryRetriever {
  return new MemoryRetriever(
    store,
    { embed: async () => EMBEDDING, embedBatch: async texts => texts.map(() => EMBEDDING), dims: 4 },
    {},
    undefined, null, null, null, null,
    true,
  );
}

async function search(retriever: MemoryRetriever, contactId = 'contact-a'): Promise<string> {
  const channelId = `api:${contactId}`;
  return await retriever.retrieve(
    'tea note', channelId, 'regular', { isDirectMessage: true }, contactId,
    undefined, undefined, undefined, undefined, undefined, undefined,
    createDmConversationScope({ channelId, contact: { contactId } }),
  );
}

/** The lines this recorder wrote, without the ones of the search. */
function captureAccessLog(): () => Array<Record<string, unknown>> {
  const written = vi.spyOn(logger, 'write');
  return () => written.mock.calls
    .map(([info]) => info as Record<string, unknown>)
    .filter(info => String(info.message).includes('access to recalled memories'));
}

/** Runs `work` and returns the rejections nobody handled. */
async function unhandledRejectionsDuring(work: () => Promise<void>): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const note = (reason: unknown): void => { unhandled.push(reason); };
  process.on('unhandledRejection', note);
  try {
    await work();
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', note);
  }
  return unhandled;
}

describe('access recording after a memory search', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('hands the memories over while the counter write never settles', async () => {
    const store = storeWith(memory('oolong', 'contact-a'), memory('sencha', 'contact-a'));
    replaceCounterWrites(store, () => new Promise<never>(() => undefined));

    const found = await search(retrieverFor(store));

    expect(found).toContain('Tea note oolong');
    expect(found).toContain('Tea note sencha');
  });

  it('keeps the search, reports one line and goes on counting when a counter write fails', async () => {
    const store = storeWith(memory('oolong', 'contact-a'), memory('sencha', 'contact-a'));
    const count = vi.spyOn(store, 'recordAuthorizedMemoryAccess')
      .mockRejectedValueOnce(new Error('simulated failure while counting "Tea note oolong"'));
    const accessLog = captureAccessLog();
    const retriever = retrieverFor(store);

    const unhandled = await unhandledRejectionsDuring(async () => {
      expect(await search(retriever)).toContain('Tea note oolong');
      expect(await search(retriever)).toContain('Tea note oolong');
      await retriever.drainAccessRecording({ timeoutMs: 1_000 });
    });

    expect(unhandled).toEqual([]);
    expect(count).toHaveBeenCalledTimes(2);
    expect(accessLog()).toEqual([
      expect.objectContaining({ level: 'error', selected: 2, durationMs: expect.any(Number) }),
      expect.objectContaining({ level: 'info', selected: 2, counted: 2, skipped: 0 }),
    ]);
    expect(JSON.stringify(accessLog())).not.toMatch(/Tea note|oolong|sencha/u);
    expect((await store.getById('oolong'))?.accessCount).toBe(1);
  });

  it('goes on counting when the log refuses its lines', async () => {
    const store = storeWith(memory('oolong', 'contact-a'));
    vi.spyOn(store, 'recordAuthorizedMemoryAccess').mockRejectedValueOnce(new Error('simulated failure'));
    const write = logger.write.bind(logger);
    const refused: string[] = [];
    // Like a full log volume, right after the search has written its own line.
    vi.spyOn(logger, 'write').mockImplementation(((info: { level: string; message: string }) => {
      if (refused.length < 2 && info.message.includes('access to recalled memories')) {
        refused.push(info.level);
        throw new Error('simulated full log volume');
      }
      return write(info);
    }) as typeof logger.write);
    const retriever = retrieverFor(store);

    const unhandled = await unhandledRejectionsDuring(async () => {
      for (let searches = 0; searches < 3; searches += 1) await search(retriever);
      expect(await retriever.drainAccessRecording({ timeoutMs: 1_000 })).toBe(true);
    });

    expect(unhandled).toEqual([]);
    expect(refused).toEqual(['error', 'info']);
    expect((await store.getById('oolong'))?.accessCount).toBe(2);
  });

  it('has written the counters once it was waited for, and adds up searches at the same time', async () => {
    const store = storeWith(memory('oolong', 'contact-a'));
    const retriever = retrieverFor(store);

    await Promise.all([search(retriever), search(retriever)]);

    expect(await retriever.drainAccessRecording({ timeoutMs: 1_000 })).toBe(true);
    const counted = await store.getById('oolong');
    expect(counted?.accessCount).toBe(2);
    expect(counted?.lastAccessed).toBeGreaterThan(LONG_AGO);
  });

  it('writes with the authorization and the context of the turn that searched, also after its end', async () => {
    const store = storeWith(memory('oolong', 'contact-a'), memory('sencha', 'contact-b'));
    const firstWrite = Promise.withResolvers<number>();
    const writes: unknown[] = [];
    vi.spyOn(store, 'recordAuthorizedMemoryAccess').mockImplementation(async (access) => {
      writes.push({
        viewers: access.authorization.viewerContactIds,
        memoryIds: access.memoryIds,
        turn: getRequestContext()?.requestId,
      });
      return writes.length === 1 ? await firstWrite.promise : access.memoryIds.length;
    });
    const retriever = retrieverFor(store);

    await runWithRequestContext({ requestId: 'turn-a' }, () => search(retriever, 'contact-a'));
    await runWithRequestContext({ requestId: 'turn-b' }, () => search(retriever, 'contact-b'));
    // Both turns are over; the second write has not even begun.
    expect(writes).toHaveLength(1);
    firstWrite.resolve(1);
    await retriever.drainAccessRecording({ timeoutMs: 1_000 });

    expect(writes).toEqual([
      { viewers: ['contact-a'], memoryIds: ['oolong'], turn: 'turn-a' },
      { viewers: ['contact-b'], memoryIds: ['sencha'], turn: 'turn-b' },
    ]);
  });

  it('counts what the subject may update and reports the rest as skipped', async () => {
    const store = storeWith(
      memory('oolong', 'contact-a'),
      // A note of the companion itself: recallable for this contact, but not theirs.
      memory('own-note', 'contact-a', {
        contactId: undefined,
        provenance: { subjectScope: 'companion_internal' },
      }),
    );
    const accessLog = captureAccessLog();
    const retriever = retrieverFor(store);

    const found = await search(retriever);
    await retriever.drainAccessRecording({ timeoutMs: 1_000 });

    expect(found).toContain('Tea note oolong');
    expect(found).toContain('Tea note own-note');
    expect((await store.getById('oolong'))?.accessCount).toBe(1);
    expect((await store.getById('own-note'))?.accessCount).toBe(0);
    expect(accessLog()).toEqual([
      expect.objectContaining({ level: 'info', selected: 2, counted: 1, skipped: 1 }),
    ]);
  });

  it('leaves no timer behind after waiting, and gives up on a write that hangs', async () => {
    const store = storeWith(memory('oolong', 'contact-a'));
    replaceCounterWrites(store, () => new Promise<never>(() => undefined));
    const retriever = retrieverFor(store);
    vi.useFakeTimers();
    expect(await retriever.drainAccessRecording({ timeoutMs: 1_000 })).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await search(retriever);

    const drained = retriever.drainAccessRecording({ timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(await drained).toBe(false);
  });
});
