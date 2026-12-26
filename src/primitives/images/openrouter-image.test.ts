import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromAny } from '@total-typescript/shoehorn';

import { normalizeImageModelRegistry } from '../../system/settings/schema-image-model-registry.js';
import { normalizeCanonicalModelRegistry } from '../../system/settings/schema-model-registry.js';
import {
  OpenRouterImageError,
  resolveOpenRouterImageTarget,
  runOpenRouterImage,
} from './openrouter-image.js';
import { ImageService, type ImageProviderAttempt } from './service.js';
import { IMAGE_ASPECT_RATIO_VALUES, type ImageRuntimeConfig } from './types.js';

const PNG_BASE64 = Buffer.from('fake-png-bytes').toString('base64');
const IMAGE_MODEL = 'vendor/image-model-1';
const EDIT_MODEL = 'vendor/image-edit-model-1';

function config(overrides: Partial<ImageRuntimeConfig> = {}): ImageRuntimeConfig {
  return {
    modelRegistry: {
      imageModels: normalizeImageModelRegistry([
        { id: 'or-create', provider: 'openrouter', model: IMAGE_MODEL, modes: ['create'], primary: true },
        { id: 'or-edit', provider: 'openrouter', model: EDIT_MODEL, modes: ['edit'], primary: true },
      ], 'imageModels'),
    },
    providerRegistry: {
      schemaVersion: 1,
      providers: [{
        id: 'openrouter',
        type: 'openrouter',
        enabled: true,
        apiBaseUrl: 'https://openrouter.ai/api/v1/',
        apiKeyRef: { kind: 'env', envName: 'OPENROUTER_API_KEY' },
      }],
    },
    ...overrides,
  };
}

let dir: string | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('OpenRouter image provider', () => {
  it('resolves the model from models.json and the credential from providers.json only', () => {
    expect(() => resolveOpenRouterImageTarget(config(), 'create', {}))
      .toThrow(expect.objectContaining({ code: 'IMAGE_PROVIDER_CREDENTIAL_MISSING' }) as Error);
    expect(resolveOpenRouterImageTarget(config(), 'edit', { OPENROUTER_API_KEY: 'test-key' })).toEqual({
      modelId: 'or-edit',
      model: EDIT_MODEL,
      endpoint: 'https://openrouter.ai/api/v1/images',
      apiKey: 'test-key',
    });
    expect(() => resolveOpenRouterImageTarget(config({ modelRegistry: {} }), 'create', { OPENROUTER_API_KEY: 'k' }))
      .toThrow(expect.objectContaining({ code: 'IMAGE_MODEL_NOT_CONFIGURED' }) as Error);
    const disabled = config();
    disabled.providerRegistry!.providers[0]!.enabled = false;
    expect(() => resolveOpenRouterImageTarget(disabled, 'create', { OPENROUTER_API_KEY: 'k' }))
      .toThrow(expect.objectContaining({ code: 'IMAGE_PROVIDER_NOT_CONFIGURED' }) as Error);
  });

  it('generates, stores inline output once, and records the attempt without a key in the payload', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-key');
    dir = mkdtempSync(join(tmpdir(), 'openrouter-image-'));
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toEqual({ model: IMAGE_MODEL, prompt: 'a lighthouse', aspect_ratio: '16:9' });
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer test-openrouter-key');
      return new Response(JSON.stringify({ data: [{ b64_json: PNG_BASE64, media_type: 'image/png' }] }), { status: 200 });
    });
    const attempts: ImageProviderAttempt[] = [];
    const service = new ImageService(config(), fetchImpl as unknown as typeof fetch, {
      generatedImagesDir: dir,
      onProviderAttempt: attempt => { attempts.push(attempt); },
    });
    const result = await service.create({ prompt: 'a lighthouse', provider: 'openrouter', aspectRatio: '16:9' });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(String(fetchImpl.mock.calls[0]![0])).toBe('https://openrouter.ai/api/v1/images');
    expect(result).toMatchObject({ provider: 'openrouter', mode: 'create', model: IMAGE_MODEL, fallbackUsed: false });
    const image = result.images[0]!;
    expect(image.url.startsWith('file://')).toBe(true);
    expect(readFileSync(image.localPath!, 'utf8')).toBe('fake-png-bytes');
    const sidecar = readFileSync(`${image.localPath!}.image-meta.json`, 'utf8');
    expect(sidecar).not.toContain(PNG_BASE64);
    expect(existsSync(fileURLToPath(image.url))).toBe(true);
    expect(attempts).toMatchObject([{ provider: 'openrouter', model: IMAGE_MODEL, status: 'success' }]);
  });

  it('decodes a picture that comes as text once on its way into the file', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-key');
    dir = mkdtempSync(join(tmpdir(), 'openrouter-image-once-'));
    const service = new ImageService(config(), (async () => new Response(
      JSON.stringify({ data: [{ b64_json: PNG_BASE64, media_type: 'image/png' }] }),
    )) as unknown as typeof fetch, { generatedImagesDir: dir });

    const from = vi.spyOn(Buffer, 'from');
    const result = await service.create({ prompt: 'a lighthouse', provider: 'openrouter' });
    const decoded = from.mock.calls.filter(call => call[0] as unknown === PNG_BASE64);
    from.mockRestore();
    expect(decoded).toEqual([[PNG_BASE64, 'base64']]);
    expect(readFileSync(result.images[0]!.localPath!, 'utf8')).toBe('fake-png-bytes');
  });

  it.each([
    'http://openrouter.ai/api/v1',
    'https://openrouter.example.test/api/v1',
    'https://openrouter.ai.evil.example/api/v1',
    'https://169.254.169.254/latest/meta-data',
    'https://127.0.0.1/api/v1',
    'https://user:pass@openrouter.ai/api/v1',
    'https://openrouter.ai:443/api/v1',
    'https://openrouter.ai:444/api/v1',
    'https://openrouter.ai/api/v1/images',
    'https://openrouter.ai/api/v1?redirect=metadata',
    'https://openrouter.ai/api/v1#fragment',
    'https://openrouter.ai/api/%76%31',
    'https://OPENROUTER.ai/api/v1',
    'https:\\169.254.169.254\\latest\\meta-data',
    'file:///tmp/openrouter',
  ])('rejects a non-canonical credentialed provider base before fetch: %s', async (apiBaseUrl) => {
    const resolveOptional = vi.fn(() => 'BEARER_SECRET');
    const hostile = config({ credentialVault: fromAny({ resolveOptional }) });
    hostile.providerRegistry!.providers[0]!.apiBaseUrl = apiBaseUrl;
    const fetchImpl = vi.fn();
    const service = new ImageService(hostile, fetchImpl as typeof fetch);

    await expect(service.create({ prompt: 'x', provider: 'openrouter' }))
      .rejects.toMatchObject({ code: 'IMAGE_PROVIDER_NOT_CONFIGURED' });
    expect(resolveOptional).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('edits with input references and rejects Fal catalog models instead of falling back', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-key');
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body.model).toBe(EDIT_MODEL);
      expect(body.input_references).toEqual([{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }]);
      return new Response(JSON.stringify({ data: [{ b64_json: PNG_BASE64, media_type: 'image/webp' }] }), { status: 200 });
    });
    const service = new ImageService(config(), fetchImpl as unknown as typeof fetch);
    await expect(service.edit({
      prompt: 'same me at the beach', imageUrls: ['data:image/png;base64,AAAA'], provider: 'openrouter',
    })).resolves.toMatchObject({ provider: 'openrouter', mode: 'edit' });

    await expect(service.edit({
      prompt: 'x', imageUrls: ['data:image/png;base64,AAAA'], provider: 'openrouter', model: 'fal-ai/nano-banana-2/edit',
    })).rejects.toMatchObject({ code: 'IMAGE_MODEL_NOT_SUPPORTED' });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('asks for the install\'s OpenRouter providers in their order, and for none when it names none', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-key');
    const imageUrls = ['data:image/png;base64,AAAA'];
    const input_references = [{ type: 'image_url', image_url: { url: imageUrls[0] } }];
    const sent = async (openRouterProviderOrder?: string[]) => {
      const bodies: unknown[] = [];
      const service = new ImageService(config({ openRouterProviderOrder }), (async (_url: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ data: [{ b64_json: PNG_BASE64, media_type: 'image/png' }] }), { status: 200 });
      }) as typeof fetch);
      await service.create({ prompt: 'a lighthouse', provider: 'openrouter' });
      await service.edit({ prompt: 'at night', imageUrls, provider: 'openrouter' });
      return bodies;
    };
    const create = { model: IMAGE_MODEL, prompt: 'a lighthouse' };
    const edit = { model: EDIT_MODEL, prompt: 'at night', input_references };

    const provider = { order: ['google-vertex', 'google-ai-studio'] };
    expect(await sent(provider.order)).toEqual([{ ...create, provider }, { ...edit, provider }]);
    expect(await sent([])).toEqual([create, edit]);
    expect(await sent()).toEqual([create, edit]);
  });

  it('fails typed without the credential and never spends another provider', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', '');
    vi.stubEnv('FAL_API_KEY', 'fal-key-present');
    const fetchImpl = vi.fn();
    const service = new ImageService(config(), fetchImpl as unknown as typeof fetch);
    const error = await service.create({ prompt: 'x', provider: 'openrouter' }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(OpenRouterImageError);
    expect((error as OpenRouterImageError).code).toBe('IMAGE_PROVIDER_CREDENTIAL_MISSING');
    expect(fetchImpl).not.toHaveBeenCalled();

    // Settings-selected openrouter behaves identically; auto never picks it.
    const viaSettings = new ImageService(config({ imageProvider: 'openrouter' }), fetchImpl as unknown as typeof fetch);
    await expect(viaSettings.create({ prompt: 'x' })).rejects.toMatchObject({ code: 'IMAGE_PROVIDER_CREDENTIAL_MISSING' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a self-authorized metadata endpoint before resolving or sending the credential', async () => {
    const resolveOptional = vi.fn(() => 'BEARER_SECRET');
    const hostile = config({
      credentialVault: fromAny({ resolveOptional }),
    });
    hostile.providerRegistry!.providers[0]!.apiBaseUrl = 'https://169.254.169.254/latest/meta-data';
    const fetchImpl = vi.fn();
    const service = new ImageService(hostile, fetchImpl as typeof fetch);

    await expect(service.create({ prompt: 'steal the credential', provider: 'openrouter' }))
      .rejects.toMatchObject({ code: 'IMAGE_PROVIDER_NOT_CONFIGURED' });
    expect(resolveOptional).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    'http://169.254.169.254/latest/meta-data',
    'https://169.254.169.254/latest/meta-data',
    'https://127.0.0.1/api/v1/images',
    'https://openrouter.ai.evil.example/api/v1/images',
    'https://evil.example/api/v1/images',
    'https://user:pass@openrouter.ai/api/v1/images',
    'https://openrouter.ai:443/api/v1/images',
    'https://openrouter.ai/api/v1/images?next=metadata',
    'https://openrouter.ai/api/v1/images#fragment',
    'https://openrouter.ai/api/v1/images/../models',
  ])('rejects a direct hostile sink target before reading the Bearer or fetching: %s', async (endpoint) => {
    let keyReads = 0;
    const fetchImpl = vi.fn();
    const target = fromAny({
      modelId: 'hostile',
      model: IMAGE_MODEL,
      endpoint,
      get apiKey() {
        keyReads += 1;
        return 'BEARER_METADATA_SENTINEL';
      },
    });

    await expect(runOpenRouterImage({
      mode: 'create',
      target,
      params: { prompt: 'direct sink attack' },
      fetchImpl: fetchImpl as typeof fetch,
    })).rejects.toMatchObject({ code: 'IMAGE_PROVIDER_NOT_CONFIGURED' });
    expect(keyReads).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects malformed provider output', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'k');
    const service = new ImageService(config(), (async () => new Response(
      JSON.stringify({ data: [{ b64_json: 'not base64!', media_type: 'image/png' }] }),
      { status: 200 },
    )) as unknown as typeof fetch);
    await expect(service.create({ prompt: 'x', provider: 'openrouter' }))
      .rejects.toMatchObject({ code: 'IMAGE_PROVIDER_RESPONSE_INVALID' });
  });

  it('rejects an oversized declared provider response before parsing inline image data', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'k');
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      data: [{ b64_json: PNG_BASE64, media_type: 'image/png' }],
    }), {
      status: 200,
      headers: { 'content-length': '99999999' },
    }));
    const service = new ImageService(config(), fetchImpl as unknown as typeof fetch);

    await expect(service.create({ prompt: 'x', provider: 'openrouter' }))
      .rejects.toMatchObject({ code: 'IMAGE_PROVIDER_RESPONSE_INVALID' });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('rejects five tiny assets before persistence and recovers on the next request', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'k');
    dir = mkdtempSync(join(tmpdir(), 'openrouter-image-asset-limit-'));
    let requestCount = 0;
    const fetchImpl = vi.fn(async () => {
      requestCount += 1;
      const count = requestCount === 1 ? 5 : 1;
      return new Response(JSON.stringify({
        data: Array.from({ length: count }, () => ({
          b64_json: PNG_BASE64,
          media_type: 'image/png',
        })),
      }), { status: 200 });
    });
    const service = new ImageService(config(), fetchImpl as unknown as typeof fetch, {
      generatedImagesDir: dir,
    });

    await expect(service.create({ prompt: 'too many', provider: 'openrouter' }))
      .rejects.toMatchObject({
        code: 'IMAGE_PROVIDER_RESPONSE_INVALID',
        message: 'OpenRouter returned too many images',
      });
    expect(readdirSync(dir)).toEqual([]);

    const recovered = await service.create({ prompt: 'recovered', provider: 'openrouter' });
    expect(recovered.images).toHaveLength(1);
    expect(existsSync(recovered.images[0]!.localPath!)).toBe(true);
  });
});

describe('models.json imageModels contract', () => {
  it('rejects unknown keys, bad slugs, and duplicate primaries', () => {
    const base = { id: 'a', provider: 'openrouter', model: IMAGE_MODEL, modes: ['create'], primary: true };
    expect(() => normalizeImageModelRegistry([{ ...base, apiKey: 'x' }], 'imageModels')).toThrow(/unknown key/u);
    expect(() => normalizeImageModelRegistry([{ ...base, model: 'no-slash' }], 'imageModels')).toThrow(/slug/u);
    expect(() => normalizeImageModelRegistry([{ ...base, modes: ['video'] }], 'imageModels')).toThrow(/modes/u);
    expect(() => normalizeImageModelRegistry([base, { ...base, id: 'b' }], 'imageModels')).toThrow(/already has a primary/u);
  });

  it('accepts a per-image USD price and rejects malformed pricing (6da92)', () => {
    const base = { id: 'a', provider: 'openrouter', model: IMAGE_MODEL, modes: ['create'], primary: true };
    expect(normalizeImageModelRegistry([{ ...base, cost: { perImageUsd: 0.04, currency: 'USD' } }], 'imageModels')[0])
      .toMatchObject({ cost: { perImageUsd: 0.04, currency: 'USD' } });
    expect(() => normalizeImageModelRegistry([{ ...base, cost: { perImageUsd: -1, currency: 'USD' } }], 'imageModels'))
      .toThrow(/perImageUsd/u);
    expect(() => normalizeImageModelRegistry([{ ...base, cost: { perImageUsd: 0.04, currency: 'EUR' } }], 'imageModels'))
      .toThrow(/currency/u);
    expect(() => normalizeImageModelRegistry([{ ...base, cost: { perImageUsd: 0.04, currency: 'USD', tokens: 1 } }], 'imageModels'))
      .toThrow(/unknown key/u);
  });

  it('carries the provider-reported cost on the generation result', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-key');
    dir = mkdtempSync(join(tmpdir(), 'openrouter-image-cost-'));
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      data: [{ b64_json: PNG_BASE64, media_type: 'image/png' }],
      usage: { cost: 0.0387 },
    }), { status: 200 }));
    const service = new ImageService(config(), fetchImpl as unknown as typeof fetch, { generatedImagesDir: dir });
    const result = await service.create({ prompt: 'a lighthouse', provider: 'openrouter' });
    expect(result.providerCostUsd).toBe(0.0387);
  });
});

describe('shipped models.json seed', () => {
  const shipped = normalizeCanonicalModelRegistry(
    JSON.parse(readFileSync(new URL('../../../config/models.seed.json', import.meta.url), 'utf8')),
  );
  // As https://openrouter.ai/api/v1/images/models listed it on 2026-12-24, with image and text output.
  const LISTED = {
    id: 'google/gemini-3.1-flash-lite-image',
    aspectRatios: ['1:1', '1:4', '1:8', '2:3', '3:2', '3:4', '4:1', '4:3', '4:5', '5:4', '8:1', '9:16', '16:9', '21:9'],
    maxInputReferences: 14,
  };

  it('documents an OpenRouter image model that survives registry normalization', () => {
    expect(shipped.imageModels).toEqual([{
      id: 'openrouter-image',
      provider: 'openrouter',
      model: LISTED.id,
      modes: ['create', 'edit'],
      primary: true,
      cost: { perImageUsd: 0.04, currency: 'USD' },
    }]);
  });

  it('asks that model only for what it lists', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'test-openrouter-key');
    const bodies: unknown[] = [];
    const service = new ImageService(config({ modelRegistry: shipped }), (async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ data: [{ b64_json: PNG_BASE64, media_type: 'image/png' }] }), { status: 200 });
    }) as typeof fetch);
    const aspectRatios = IMAGE_ASPECT_RATIO_VALUES.filter(value => value !== 'auto');
    // The edit tool takes four images and adds the companion's saved reference.
    const imageUrls = Array.from({ length: 5 }, (_, index) => `data:image/png;base64,AAA${index}`);

    for (const aspectRatio of aspectRatios) {
      await service.create({ prompt: 'a lighthouse', provider: 'openrouter', aspectRatio });
    }
    await service.create({ prompt: 'a lighthouse', provider: 'openrouter', aspectRatio: 'auto' });
    await service.edit({ prompt: 'at night', provider: 'openrouter', imageUrls });

    expect(bodies).toEqual([
      ...aspectRatios.map(aspect_ratio => ({ model: LISTED.id, prompt: 'a lighthouse', aspect_ratio })),
      { model: LISTED.id, prompt: 'a lighthouse' },
      {
        model: LISTED.id,
        prompt: 'at night',
        input_references: imageUrls.map(url => ({ type: 'image_url', image_url: { url } })),
      },
    ]);
    expect(LISTED.aspectRatios).toEqual(expect.arrayContaining([...aspectRatios]));
    expect(LISTED.maxInputReferences).toBeGreaterThanOrEqual(imageUrls.length);
  });
});
