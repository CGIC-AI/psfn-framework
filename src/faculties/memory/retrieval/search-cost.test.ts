import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EmbeddingProviderPort } from '../../../shared/contracts/embedding-provider.js';
import { InMemoryMemoryStore } from '../../../test-support/in-memory-memory-store.js';
import { MemoryRetriever } from '../retrieval.js';
import type { MemoryType, PurrMemory } from '../types.js';

const NOW = Date.UTC(2026, 6, 15, 12, 0, 0);

const embeddingService: EmbeddingProviderPort = {
  dims: 2,
  embed: async () => new Float32Array([1, 0]),
  embedBatch: async texts => texts.map(() => new Float32Array([1, 0])),
};

function insertMemories(store: InMemoryMemoryStore, count: number): void {
  const types: MemoryType[] = ['semantic', 'boundary', 'emotional'];
  for (let index = 0; index < count; index += 1) {
    const memory: PurrMemory = {
      id: `memory-${String(index).padStart(3, '0')}`,
      text: `The lighthouse keeper prefers lantern number ${index} in the harbour`,
      type: types[index % types.length]!,
      importance: 0.8,
      confidence: 0.9,
      emotionalValence: 0,
      salience: 0.8,
      sourceRef: `test:${index}`,
      extractedAt: NOW - index,
      lastAccessed: NOW - index,
      accessCount: 1,
      tags: ['preference', 'durable'],
      sensitivity: 'public',
    };
    store.insertMemory(memory, new Float32Array([1, 0]));
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('cost of one memory search', () => {
  it('splits the conversation into words equally often for few and for many memories', async () => {
    const contextText = 'which lantern does the lighthouse keeper like best in the harbour';
    const splits = async (memoryCount: number): Promise<number> => {
      const store = new InMemoryMemoryStore();
      insertMemories(store, memoryCount);
      // The text search of the test store lowers the case of the query for every memory itself.
      vi.spyOn(store, 'searchByText').mockReturnValue([]);
      const retriever = new MemoryRetriever(store.asPort(), embeddingService, { retrievalThreshold: 0.1 });
      const lowerCased = vi.spyOn(String.prototype, 'toLowerCase');
      const block = await retriever.retrieve(contextText, 'api:test', 'regular', { isDirectMessage: true });
      const count = lowerCased.mock.contexts.filter(text => String(text) === contextText).length;
      lowerCased.mockRestore();
      expect(block).toContain('lantern number');
      return count;
    };

    expect(await splits(36)).toBe(await splits(3));
  });
});
