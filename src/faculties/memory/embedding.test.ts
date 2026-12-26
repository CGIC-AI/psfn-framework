import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { createEnvCredentialVault, envCredential } from '../../boundary/custody/credential-vault.js';
import {
  DEFAULT_PROJECT_TRANSFORMERS_CACHE_DIR,
  STARTUP_EMBEDDING_WARMUP_TEXT,
  OllamaEmbeddingProvider,
  ApiEmbeddingProvider,
  TransformersEmbeddingProvider,
  createEmbeddingProviderFromConfig,
  createEmbeddingProviderFromEnv,
  warmupEmbeddingProvider,
} from './embedding.js';

const fetchMock = vi.fn();
const originalEnv = { ...process.env };

// The model in its thread: what it is started with and what it is asked.
const startModel = vi.fn();
const askModel = vi.fn();

vi.mock('../../shared/model-thread.js', () => ({
  createModelThread: (options: unknown) => {
    startModel(options);
    return askModel;
  },
}));

function vectorOutput(...numbers: number[]): { data: Float32Array; dims: number[] } {
  return { data: Float32Array.from(numbers), dims: [1, numbers.length] };
}

function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) {
      delete process.env[key];
    }
  }

  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function okJson(payload: unknown, headers: Record<string, string> = {}) {
  return {
    ok: true,
    status: 200,
    headers: new Headers(headers),
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

describe('embedding providers', () => {
  beforeEach(() => {
    restoreEnv();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    startModel.mockReset();
    askModel.mockReset();
  });

  afterEach(() => {
    restoreEnv();
    vi.unstubAllGlobals();
  });

  it('fails closed when EMBEDDING_PROVIDER is unset instead of silently defaulting', () => {
    delete process.env.EMBEDDING_PROVIDER;
    process.env.TRANSFORMERS_MODEL = 'seed-default-transformers';
    process.env.TRANSFORMERS_EMBEDDING_DIMS = '2';

    expect(() => createEmbeddingProviderFromEnv()).toThrow(
      /embeddingProvider is required in settings\.json/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('OllamaEmbeddingProvider embeds with explicit config', async () => {
    fetchMock.mockResolvedValue(okJson({
      embeddings: [
        [1, 2],
        [3, 4],
      ],
    }));

    const provider = new OllamaEmbeddingProvider({
      ollamaUrl: 'http://ollama.local:11434',
      model: 'legacy-model',
      dims: 2,
    });

    const vectors = await provider.embedBatch(['one', 'two']);
    expect(vectors).toEqual([
      new Float32Array([1, 2]),
      new Float32Array([3, 4]),
    ]);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://ollama.local:11434/api/embed');
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'legacy-model',
      input: ['one', 'two'],
    });
  });

  it('selects the transformers provider and computes in this process', async () => {
    process.env.EMBEDDING_PROVIDER = 'transformers';
    process.env.TRANSFORMERS_MODEL = 'Xenova/all-MiniLM-L6-v2';
    process.env.TRANSFORMERS_EMBEDDING_DIMS = '2';
    delete process.env.TRANSFORMERS_CACHE_DIR;
    askModel.mockResolvedValueOnce(vectorOutput(0.5, 0.6)).mockResolvedValueOnce(vectorOutput(0.7, 0.8));

    const provider = createEmbeddingProviderFromEnv();

    expect(provider.kind).toBe('transformers');
    expect(provider.dims).toBe(2);
    await expect(provider.embedBatch(['alpha', 'beta'])).resolves.toEqual([
      Float32Array.of(0.5, 0.6), Float32Array.of(0.7, 0.8),
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(startModel).toHaveBeenCalledExactlyOnceWith({
      task: 'feature-extraction', model: 'Xenova/all-MiniLM-L6-v2', dtype: 'fp32',
      cacheDir: DEFAULT_PROJECT_TRANSFORMERS_CACHE_DIR,
    });
    expect(askModel.mock.calls).toEqual([
      ['alpha', { pooling: 'mean', normalize: true }],
      ['beta', { pooling: 'mean', normalize: true }],
    ]);
  });

  it('lets a message wait for one text of a batch, not for the whole batch', async () => {
    const asked: Array<PromiseWithResolvers<unknown>> = [];
    askModel.mockImplementation(async () => {
      const text = Promise.withResolvers<unknown>();
      asked.push(text);
      return await text.promise;
    });
    const provider = new TransformersEmbeddingProvider({ dims: 1 });

    const batch = provider.embedBatch(['one', 'two', 'three']);
    const message = provider.embed('a message');
    expect(askModel.mock.calls.map(([text]) => text)).toEqual(['one', 'a message']);

    asked[1]!.resolve(vectorOutput(9));
    await expect(message).resolves.toEqual(Float32Array.of(9));
    asked[0]!.resolve(vectorOutput(1));
    await vi.waitFor(() => { expect(asked).toHaveLength(3); });
    asked[2]!.resolve(vectorOutput(2));
    await vi.waitFor(() => { expect(asked).toHaveLength(4); });
    asked[3]!.resolve(vectorOutput(3));
    await expect(batch).resolves.toEqual([Float32Array.of(1), Float32Array.of(2), Float32Array.of(3)]);
  });

  it('computes no further text of a batch whose caller has gone', async () => {
    const controller = new AbortController();
    askModel.mockImplementation(async () => {
      controller.abort();
      return vectorOutput(1);
    });
    const provider = new TransformersEmbeddingProvider({ dims: 1 });

    await expect(provider.embedBatch(['one', 'two'], { signal: controller.signal }))
      .rejects.toThrow('Embedding aborted');
    expect(askModel).toHaveBeenCalledTimes(1);
  });

  it('refuses an answer of the model that is not one vector', async () => {
    askModel.mockResolvedValue({ data: Float32Array.of(1, 2, 3, 4), dims: [2, 2] });
    const provider = new TransformersEmbeddingProvider({ dims: 2 });

    await expect(provider.embed('one')).rejects.toThrow(/shape \[2, 2\]/);
  });

  it('uses TRANSFORMERS_MODEL env var for model name', () => {
    process.env.EMBEDDING_PROVIDER = 'transformers';
    process.env.TRANSFORMERS_MODEL = 'custom/my-embedding-model';

    createEmbeddingProviderFromEnv();

    expect(startModel).toHaveBeenCalledWith(expect.objectContaining({ model: 'custom/my-embedding-model' }));
  });

  it.each([
    ['takes cacheDir from TRANSFORMERS_CACHE_DIR', '/tmp/hf-cache', '/tmp/hf-cache'],
    ['defaults cacheDir to the project-local models directory', undefined, DEFAULT_PROJECT_TRANSFORMERS_CACHE_DIR],
    ['resolves a relative TRANSFORMERS_CACHE_DIR to an absolute project-local path',
      'models/custom-transformers-cache', path.resolve(process.cwd(), 'models/custom-transformers-cache')],
  ])('%s', (_name, configured, expected) => {
    process.env.EMBEDDING_PROVIDER = 'transformers';
    delete process.env.TRANSFORMERS_CACHE_DIR;
    if (configured) process.env.TRANSFORMERS_CACHE_DIR = configured;

    createEmbeddingProviderFromEnv();

    expect(startModel).toHaveBeenCalledWith(expect.objectContaining({ cacheDir: expected }));
  });

  it('accepts HUGGINGFACE_HUB_TOKEN as an HF auth token alias', async () => {
    process.env.EMBEDDING_PROVIDER = 'transformers';
    delete process.env.HF_TOKEN;
    process.env.HUGGINGFACE_HUB_TOKEN = 'hf_alias_token';
    // The thread takes over the environment as it is when the first text starts it.
    let found: string | undefined;
    askModel.mockImplementation(async () => {
      found = process.env.HF_TOKEN;
      return vectorOutput(1);
    });

    await createEmbeddingProviderFromEnv().embed('test');

    expect(found).toBe('hf_alias_token');
  });

  it('returns empty array for empty batch', async () => {
    const provider = new TransformersEmbeddingProvider({ dims: 3 });
    const result = await provider.embedBatch([]);
    expect(result).toEqual([]);
    expect(askModel).not.toHaveBeenCalled();
  });

  it('throws on AbortSignal already aborted', async () => {
    const provider = new TransformersEmbeddingProvider({ dims: 3 });
    const controller = new AbortController();
    controller.abort();

    await expect(provider.embed('test', { signal: controller.signal }))
      .rejects.toThrow('Embedding aborted');
  });

  it('selects api provider and parses openai-style responses', async () => {
    process.env.EMBEDDING_PROVIDER = 'api';
    process.env.EMBEDDING_API_URL = 'https://embeddings.example/v1/embeddings';
    process.env.EMBEDDING_API_MODEL = 'text-embedding-3-small';
    process.env.EMBEDDING_API_DIMS = '3';
    process.env.EMBEDDING_API_KEY = 'api-key';
    fetchMock.mockResolvedValue(okJson({
      data: [
        { index: 0, embedding: [1, 2, 3] },
        { index: 1, embedding: [4, 5, 6] },
      ],
    }));

    const provider = createEmbeddingProviderFromEnv();

    expect(provider.kind).toBe('api');
    expect(provider.dims).toBe(3);

    const vectors = await provider.embedBatch(['first', 'second']);
    expect(vectors).toEqual([
      new Float32Array([1, 2, 3]),
      new Float32Array([4, 5, 6]),
    ]);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://embeddings.example/v1/embeddings');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer api-key');
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'text-embedding-3-small',
      input: ['first', 'second'],
    });
  });

  it('preserves provider token and cost usage alongside API embedding vectors', async () => {
    fetchMock.mockResolvedValue(okJson({
      data: [{ index: 0, embedding: [1, 2, 3] }],
      usage: {
        prompt_tokens: 11,
        total_tokens: 11,
        cost: {
          input: 0.0000011,
          total: 0.0000011,
          currency: 'usd',
        },
      },
    }));
    const provider = new ApiEmbeddingProvider({
      endpoint: 'https://embeddings.example/v1/embeddings',
      model: 'text-embedding-3-small',
      dims: 3,
    });

    const result = await provider.embedBatchWithUsage(['first']);

    expect(result.embeddings).toEqual([new Float32Array([1, 2, 3])]);
    expect(result.usageDetails).toMatchObject({
      input: 11,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 11,
      cost: {
        input: 0.0000011,
        total: 0.0000011,
        currency: 'USD',
      },
    });
  });

  it('captures LiteLLM embedding cost headers as bounded provider evidence', async () => {
    fetchMock.mockResolvedValue(okJson({
      data: [{ index: 0, embedding: [1, 2, 3] }],
      usage: {
        prompt_tokens: 11,
        total_tokens: 11,
      },
    }, {
      'x-litellm-response-cost': '0.0000011',
    }));
    const provider = new ApiEmbeddingProvider({
      endpoint: 'https://embeddings.example/v1/embeddings',
      model: 'text-embedding-3-small',
      dims: 3,
    });

    const result = await provider.embedBatchWithUsage(['first']);

    expect(result.usageDetails).toMatchObject({
      input: 11,
      totalTokens: 11,
      cost: { total: 0.0000011, currency: 'USD' },
      raw: {
        providerCostEvidence: {
          'header.x-litellm-response-cost': { total: 0.0000011, currency: 'USD' },
        },
      },
    });
  });

  it('quarantines contradictory embedding body and header cost evidence', async () => {
    fetchMock.mockResolvedValue(okJson({
      data: [{ index: 0, embedding: [1, 2, 3] }],
      usage: {
        prompt_tokens: 11,
        total_tokens: 11,
        cost: { total: 0.0000011, currency: 'USD' },
      },
    }, {
      'x-litellm-response-cost': '0.0000022',
    }));
    const provider = new ApiEmbeddingProvider({
      endpoint: 'https://embeddings.example/v1/embeddings',
      model: 'text-embedding-3-small',
      dims: 3,
    });

    const result = await provider.embedBatchWithUsage(['first']);

    expect(result.usageDetails?.cost).toBeUndefined();
    expect(result.usageDetails?.raw).toMatchObject({
      providerCostEvidence: {
        bodyUsage: { total: 0.0000011, currency: 'USD' },
        'header.x-litellm-response-cost': { total: 0.0000022, currency: 'USD' },
      },
      providerCostEvidenceConflict: {
        fields: ['total'],
      },
    });
  });

  it('captures top-level embedding provider cost as bounded provider evidence', async () => {
    fetchMock.mockResolvedValue(okJson({
      data: [{ index: 0, embedding: [1, 2, 3] }],
      usage: {
        prompt_tokens: 11,
        total_tokens: 11,
      },
      cost: 0.0000011,
    }));
    const provider = new ApiEmbeddingProvider({
      endpoint: 'https://embeddings.example/v1/embeddings',
      model: 'text-embedding-3-small',
      dims: 3,
    });

    const result = await provider.embedBatchWithUsage(['first']);

    expect(result.usageDetails).toMatchObject({
      input: 11,
      totalTokens: 11,
      cost: { total: 0.0000011, currency: 'USD' },
      raw: {
        providerCostEvidence: {
          'body.cost': { total: 0.0000011, currency: 'USD' },
        },
      },
    });
  });

  it('no longer derives the api endpoint from LITELLM_BASE_URL when EMBEDDING_API_URL is unset', () => {
    process.env.EMBEDDING_PROVIDER = 'api';
    process.env.LITELLM_BASE_URL = 'http://localhost:4000/v1';
    process.env.EMBEDDING_MODEL = 'snowflake-arctic-embed2';
    process.env.EMBEDDING_DIMS = '2';

    expect(() => createEmbeddingProviderFromEnv()).toThrow(
      'EMBEDDING_API_URL must be set when EMBEDDING_PROVIDER=api',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses the credential vault for api embeddings loaded from runtime config', async () => {
    fetchMock.mockResolvedValue(okJson({ embeddings: [[9, 8]] }));

    const provider = createEmbeddingProviderFromConfig({
      embeddingProvider: 'api',
      embeddingApiUrl: 'https://embeddings.example/v1/embeddings',
      embeddingApiModel: 'text-embedding-3-small',
      embeddingApiDims: 2,
      credentialVault: createEnvCredentialVault({
        EMBEDDING_API_KEY: 'vault-api-key',
      }),
    });

    await provider.embed('vault-backed');

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer vault-api-key');
  });

  it('resolves an explicit generic endpoint apiKeyRef through the vault for api embeddings', async () => {
    fetchMock.mockResolvedValue(okJson({ embeddings: [[9, 8]] }));

    const provider = createEmbeddingProviderFromConfig({
      embeddingProvider: 'api',
      embeddingApiUrl: 'https://embeddings.example/v1/embeddings',
      embeddingApiModel: 'text-embedding-3-small',
      embeddingApiDims: 2,
      embeddingApiKeyRef: envCredential('EMBEDDING_ENDPOINT_API_KEY'),
      credentialVault: createEnvCredentialVault({
        EMBEDDING_ENDPOINT_API_KEY: 'explicit-ref-secret',
      }),
    });

    await provider.embed('explicit-ref');

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer explicit-ref-secret');
  });

  it('requires an explicit embeddingApiUrl from runtime config without a LiteLLM fallback', () => {
    expect(() => createEmbeddingProviderFromConfig({
      embeddingProvider: 'api',
      embeddingApiModel: 'text-embedding-3-small',
      embeddingApiDims: 2,
      embeddingApiKeyRef: envCredential('EMBEDDING_ENDPOINT_API_KEY'),
      credentialVault: createEnvCredentialVault({
        EMBEDDING_ENDPOINT_API_KEY: 'explicit-ref-secret',
      }),
    })).toThrow(
      'API embeddings require embeddingApiUrl, embeddingApiModel (or embeddingModel), and embeddingApiDims in settings.json',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws for unsupported provider names', () => {
    process.env.EMBEDDING_PROVIDER = 'unknown-provider';
    expect(() => createEmbeddingProviderFromEnv()).toThrow(
      'Unsupported EMBEDDING_PROVIDER',
    );
  });

  it('requires EMBEDDING_API_URL for api provider when no fallback is available', () => {
    process.env.EMBEDDING_PROVIDER = 'api';
    delete process.env.EMBEDDING_API_URL;
    delete process.env.LITELLM_BASE_URL;

    expect(() => createEmbeddingProviderFromEnv()).toThrow(
      'EMBEDDING_API_URL must be set when EMBEDDING_PROVIDER=api',
    );
  });

  it('does not fall back to LITELLM_API_KEY for the api embedding credential', async () => {
    process.env.EMBEDDING_PROVIDER = 'api';
    process.env.EMBEDDING_API_URL = 'https://embeddings.example/v1/embeddings';
    process.env.EMBEDDING_API_MODEL = 'text-embedding-3-small';
    process.env.EMBEDDING_API_DIMS = '3';
    delete process.env.EMBEDDING_API_KEY;
    delete process.env.OPENAI_API_KEY;
    process.env.LITELLM_API_KEY = 'leaked-litellm-key';
    fetchMock.mockResolvedValue(okJson({ data: [{ index: 0, embedding: [1, 2, 3] }] }));

    const provider = createEmbeddingProviderFromEnv();

    expect(provider.kind).toBe('api');
    await provider.embed('no-litellm-fallback');

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    // No Authorization header: the leaked LITELLM_API_KEY is never used.
    expect(headers.Authorization).toBeUndefined();
  });

  it('warms the embedding service with the startup probe text', async () => {
    const embeddingService = {
      dims: 3,
      embedBatch: vi.fn(),
      embed: vi.fn().mockResolvedValue(new Float32Array([1, 2, 3])),
    };

    await warmupEmbeddingProvider(embeddingService);

    expect(embeddingService.embed).toHaveBeenCalledWith(
      STARTUP_EMBEDDING_WARMUP_TEXT,
      {
        usageProvenance: {
          callType: 'scheduled',
          purpose: 'embedding.bootstrap.warmup',
          originType: 'scheduled',
          originStage: 'embedding.bootstrap.warmup',
          service: 'startup',
          process: 'embedding-warmup',
          runtimeLaneClass: 'maintenance_reflection',
          workloadType: 'embedding_bootstrap',
          workloadId: 'startup-warmup',
        },
      },
    );
  });

  it('fails closed when warmup returns the wrong embedding dimensions', async () => {
    const embeddingService = {
      dims: 3,
      embedBatch: vi.fn(),
      embed: vi.fn().mockResolvedValue(new Float32Array([1, 2])),
    };

    await expect(warmupEmbeddingProvider(embeddingService)).rejects.toThrow(
      'embedding provider startup warmup failed: embedding warmup dimension mismatch: expected 3, got 2',
    );
  });
});
