import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { createMaintenanceEmbeddingProvider } from './maintenance-embedding-provider.js';

const CONFIG = {
  embeddingProvider: 'ollama',
  embeddingOllamaUrl: 'http://embeddings.test',
  embeddingModel: 'embedding-model',
  embeddingDims: 4,
} as unknown as SubstrateConfig;

describe('createMaintenanceEmbeddingProvider for a dry run', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('names the provider and refuses to embed before anything is sent to it', async () => {
    const fetch = vi.fn(async () => Response.json({ embeddings: [[1, 2, 3, 4]] }));
    vi.stubGlobal('fetch', fetch);

    const provider = createMaintenanceEmbeddingProvider(CONFIG, 'report');

    expect(provider).toMatchObject({ kind: 'ollama', model: 'embedding-model', dims: 4 });
    await expect(provider.embed('a line')).rejects.toThrow('must not call the embedding provider');
    await expect(provider.embedBatch(['a line'])).rejects.toThrow('must not call the embedding provider');
    expect(fetch).not.toHaveBeenCalled();
  });
});
