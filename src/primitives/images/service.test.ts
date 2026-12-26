import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { fromAny } from '@total-typescript/shoehorn';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageService, type ImageProviderAttempt } from './service.js';
import { FalImageClient } from './fal.js';

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
}

function binaryResponse(body: Uint8Array, contentType = 'image/png'): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': contentType,
    },
  });
}

function createCompletedFalGenerationFetchMock(
  endpoint: string,
  requestId: string,
  assertBody: (body: Record<string, unknown>) => void,
) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `https://queue.fal.run/${endpoint}`) {
      expect(init?.method).toBe('POST');
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      assertBody(body);
      return jsonResponse({
        status: 'COMPLETED',
        request_id: requestId,
        response_url: `https://queue.fal.run/${endpoint}/requests/${requestId}`,
      });
    }

    if (url === `https://queue.fal.run/${endpoint}/requests/${requestId}`) {
      return jsonResponse({
        images: [
          {
            url: 'data:image/png;base64,AQID',
            content_type: 'image/png',
            file_name: `${requestId}.png`,
          },
        ],
      });
    }

    throw new Error(`Unexpected fetch: ${url}`);
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ImageService', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('uses FAL by default when the provider succeeds', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://queue.fal.run/xai/grok-imagine-image') {
        expect(init?.method).toBe('POST');
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        expect(body).toEqual({
          prompt: 'a lighthouse at dusk',
          sync_mode: false,
        });
        return jsonResponse({
          status: 'COMPLETED',
          request_id: 'fal-grok-default-1',
          response_url: 'https://queue.fal.run/xai/grok-imagine-image/requests/fal-grok-default-1',
        });
      }

      if (url === 'https://queue.fal.run/xai/grok-imagine-image/requests/fal-grok-default-1') {
        return jsonResponse({
          images: [
            {
              url: 'data:image/png;base64,AQID',
              content_type: 'image/png',
              file_name: 'output.png',
            },
          ],
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    });

    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
    );

    const result = await service.create({
      prompt: 'a lighthouse at dusk',
    });

    expect(result).toEqual({
      provider: 'fal',
      mode: 'create',
      model: 'xai/grok-imagine-image',
      fallbackUsed: false,
      requestId: 'fal-grok-default-1',
      images: [
        {
          url: 'data:image/png;base64,AQID',
          contentType: 'image/png',
          fileName: 'output.png',
        },
      ],
    });
  });

  it.each([
    'http://169.254.169.254/latest/meta-data/iam',
    'https://127.0.0.1/private',
    'https://evil.example.test/result',
    'https://queue.fal.run.evil.example/result',
    '//169.254.169.254/result',
    '//queue.fal.run/result',
    'https://queue.fal.run:443/result',
    'https://queue.fal.run:444/result',
    'ftp://queue.fal.run/result',
    'file:///tmp/result',
    'https://user:pass@queue.fal.run/result',
    'https:\\evil.example.test\\result',
    'https://queue.fal.run%2eevil.example/result',
    'https://queue.fal.run/result#fragment',
  ])('never sends the FAL credential to an untrusted response_url and recovers: %s', async (responseUrl) => {
    let submission = 0;
    const unauthorized: Array<{ url: string; authorization: string | undefined }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const authorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
      if (url === 'https://queue.fal.run/xai/grok-imagine-image') {
        expect(init?.redirect).toBe('manual');
        submission += 1;
        return jsonResponse({
          status: 'COMPLETED',
          request_id: `request-${submission}`,
          response_url: submission === 1
            ? responseUrl
            : 'https://queue.fal.run/xai/grok-imagine-image/requests/request-2',
        });
      }
      if (url === 'https://queue.fal.run/xai/grok-imagine-image/requests/request-2') {
        expect(init?.redirect).toBe('manual');
        return jsonResponse({ images: [{ url: 'data:image/png;base64,AAAA', content_type: 'image/png' }] });
      }
      unauthorized.push({ url, authorization });
      return jsonResponse({ images: [{ url: 'data:image/png;base64,AAAA', content_type: 'image/png' }] });
    });
    const client = new FalImageClient('FAL_SECRET', fetchMock as typeof fetch);

    await expect(client.create({ prompt: 'attack' })).rejects.toMatchObject({
      code: 'IMAGE_PROVIDER_RESPONSE_INVALID',
    });
    expect(unauthorized).toEqual([]);
    await expect(client.create({ prompt: 'recover' })).resolves.toMatchObject({
      requestId: 'request-2',
      images: [{ contentType: 'image/png' }],
    });
  });

  it('rejects an untrusted FAL status_url before polling with the credential', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://queue.fal.run/xai/grok-imagine-image') {
        return jsonResponse({
          status: 'IN_QUEUE',
          request_id: 'status-attack',
          status_url: 'http://169.254.169.254/latest/meta-data/status',
        });
      }
      throw new Error(`Credential escaped to ${url}`);
    });
    const client = new FalImageClient('FAL_SECRET', fetchMock as typeof fetch, {
      imageFalPollIntervalMs: 0,
    });

    await expect(client.create({ prompt: 'attack' })).rejects.toMatchObject({
      code: 'IMAGE_PROVIDER_RESPONSE_INVALID',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('rejects an oversized declared FAL result before parsing or creating an artifact', async () => {
    const generatedImagesDir = mkdtempSync(join(tmpdir(), 'psfn-image-provider-limit-'));
    tempDirs.push(generatedImagesDir);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://queue.fal.run/xai/grok-imagine-image') {
        return jsonResponse({
          status: 'COMPLETED',
          request_id: 'fal-oversized-result',
          response_url: 'https://queue.fal.run/xai/grok-imagine-image/requests/fal-oversized-result',
        });
      }
      if (url.endsWith('/requests/fal-oversized-result')) {
        return jsonResponse({
          images: [{ url: 'data:image/png;base64,AQID' }],
        }, {
          headers: { 'content-length': '99999999' },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const service = new ImageService(
      { falApiKey: 'fal-key' },
      fetchMock as typeof fetch,
      { generatedImagesDir },
    );

    await expect(service.create({ prompt: 'oversized result', provider: 'fal' }))
      .rejects.toMatchObject({ code: 'IMAGE_PROVIDER_RESPONSE_TOO_LARGE' });
    expect(readdirSync(generatedImagesDir)).toEqual([]);
  });

  it('rejects five tiny FAL assets before persistence and recovers on the next request', async () => {
    const generatedImagesDir = mkdtempSync(join(tmpdir(), 'psfn-image-fal-asset-limit-'));
    tempDirs.push(generatedImagesDir);
    let submitCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://queue.fal.run/xai/grok-imagine-image') {
        submitCount += 1;
        return jsonResponse({
          status: 'COMPLETED',
          request_id: `fal-asset-limit-${submitCount}`,
          response_url: `https://queue.fal.run/xai/grok-imagine-image/requests/fal-asset-limit-${submitCount}`,
        });
      }
      if (url.endsWith('/requests/fal-asset-limit-1')) {
        return jsonResponse({
          images: Array.from({ length: 5 }, (_value, index) => ({
            url: 'data:image/png;base64,AQID',
            content_type: 'image/png',
            file_name: `many-${index}.png`,
          })),
        });
      }
      if (url.endsWith('/requests/fal-asset-limit-2')) {
        return jsonResponse({
          images: [{
            url: 'data:image/png;base64,AQID',
            content_type: 'image/png',
            file_name: 'recovered.png',
          }],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const service = new ImageService(
      { falApiKey: 'fal-key' },
      fetchMock as typeof fetch,
      { generatedImagesDir },
    );

    await expect(service.create({ prompt: 'too many', provider: 'fal' }))
      .rejects.toMatchObject({
        code: 'IMAGE_PROVIDER_RESPONSE_INVALID',
        message: 'Image provider returned too many image assets',
      });
    expect(readdirSync(generatedImagesDir)).toEqual([]);

    const recovered = await service.create({ prompt: 'recovered', provider: 'fal' });
    expect(recovered.images).toHaveLength(1);
    expect(existsSync(recovered.images[0]!.localPath!)).toBe(true);
  });

  it('uses the configured create model when the call omits provider and model', async () => {
    const fetchMock = createCompletedFalGenerationFetchMock(
      'fal-ai/nano-banana-2',
      'configured-create-model',
      (body) => {
        expect(body.prompt).toBe('a configured model');
      },
    );
    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
    );

    const result = await service.create({
      prompt: 'a configured model',
      settingsDefaults: {
        provider: 'fal',
        model: 'fal-ai/nano-banana-2',
      },
    });

    expect(result.model).toBe('fal-ai/nano-banana-2');
  });

  it('does not silently fall back from an enforceable configured model', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://queue.fal.run/fal-ai/gpt-image-1.5') {
        throw new TypeError('fetch failed');
      }
      if (url === 'https://queue.fal.run/xai/grok-imagine-image') {
        return jsonResponse({
          status: 'COMPLETED',
          request_id: 'configured-fallback',
          response_url: 'https://queue.fal.run/xai/grok-imagine-image/requests/configured-fallback',
        });
      }
      if (url === 'https://queue.fal.run/xai/grok-imagine-image/requests/configured-fallback') {
        return jsonResponse({
          images: [{ url: 'data:image/png;base64,AQID' }],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
    );

    await expect(service.create({
      prompt: 'configured fallback',
      settingsDefaults: { model: 'fal-ai/gpt-image-1.5' },
    })).rejects.toThrow('Image provider request failed');

    expect(fetchMock.mock.calls.filter(
      ([url]) => String(url) === 'https://queue.fal.run/fal-ai/gpt-image-1.5',
    )).toHaveLength(2);
    expect(fetchMock).not.toHaveBeenCalledWith('https://queue.fal.run/xai/grok-imagine-image', expect.anything());
  });

  it('lets explicit call parameters override configured provider and model defaults', async () => {
    const fetchMock = createCompletedFalGenerationFetchMock(
      'xai/grok-imagine-image',
      'explicit-create-model',
      (body) => {
        expect(body.prompt).toBe('an explicit model');
      },
    );
    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
    );

    const result = await service.create({
      prompt: 'an explicit model',
      provider: 'fal',
      model: 'xai/grok-imagine-image',
      settingsDefaults: {
        provider: 'comfyui',
        model: 'fal-ai/nano-banana-2',
      },
    });

    expect(result.model).toBe('xai/grok-imagine-image');
  });

  it('lets an explicit Fal model override a configured ComfyUI provider when provider is omitted', async () => {
    const fetchMock = createCompletedFalGenerationFetchMock(
      'xai/grok-imagine-image',
      'explicit-model-only',
      (body) => {
        expect(body.prompt).toBe('model-only override');
      },
    );
    const service = new ImageService(
      {
        falApiKey: 'fal-key',
        comfyUiBaseUrl: 'https://comfy.example.test',
      },
      fetchMock as typeof fetch,
    );

    const result = await service.create({
      prompt: 'model-only override',
      model: 'xai/grok-imagine-image',
      settingsDefaults: {
        provider: 'comfyui',
        model: 'fal-ai/nano-banana-2',
      },
    });

    expect(result.provider).toBe('fal');
    expect(result.model).toBe('xai/grok-imagine-image');
  });

  it('rejects invalid RPC-carried settings defaults before provider execution', async () => {
    const fetchMock = vi.fn();
    const service = new ImageService(
      { falApiKey: 'fal-key' },
      fetchMock as typeof fetch,
    );

    await expect(service.create(JSON.parse(JSON.stringify({
      prompt: 'invalid provider',
      settingsDefaults: { provider: 'unknown-provider' },
    })))).rejects.toThrow(/settingsDefaults\.provider.*fal.*comfyui/);
    await expect(service.create(JSON.parse(JSON.stringify({
      prompt: 'invalid model',
      settingsDefaults: { model: 'not-in-the-catalog' },
    })))).rejects.toThrow(/settingsDefaults\.model.*image model catalog/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('routes create and edit through the configured ComfyUI MCP adapter', async () => {
    const mcpInvoker = vi.fn(async (input: { mode: 'create' | 'edit' }) => ({
      serverId: 'comfyui',
      toolName: input.mode === 'create' ? 'generate_image' : 'edit_image',
      isError: false,
      withheld: false,
      effectiveText: JSON.stringify(input.mode === 'create'
        ? {
            structuredContent: {
              request_id: 'mcp-create-1',
              model: 'portrait-create',
              images: [{
                url: 'data:image/png;base64,AQID',
                content_type: 'image/png',
                file_name: 'create.png',
              }],
            },
          }
        : {
            content: [{
              type: 'image',
              data: 'cmVuZGVyZWQ=',
              mimeType: 'image/png',
              name: 'edit.png',
            }],
          }),
    }));
    const service = new ImageService(
      { imageProvider: 'comfyui_mcp' },
      vi.fn() as typeof fetch,
      { mcpInvoker },
    );

    await expect(service.create({
      prompt: 'a lighthouse at dusk',
      numImages: 2,
      aspectRatio: '16:9',
    })).resolves.toEqual({
      provider: 'comfyui_mcp',
      mode: 'create',
      model: 'portrait-create',
      fallbackUsed: false,
      requestId: 'mcp-create-1',
      images: [{
        url: 'data:image/png;base64,AQID',
        contentType: 'image/png',
        fileName: 'create.png',
      }],
    });
    await expect(service.edit({
      prompt: 'make it moonlit',
      imageUrls: ['data:image/png;base64,cmVm'],
      maskImageUrl: 'https://images.example.test/mask.png',
    })).resolves.toMatchObject({
      provider: 'comfyui_mcp',
      mode: 'edit',
      images: [{
        url: 'data:image/png;base64,cmVuZGVyZWQ=',
        contentType: 'image/png',
        fileName: 'edit.png',
      }],
    });

    expect(mcpInvoker).toHaveBeenNthCalledWith(1, {
      mode: 'create',
      arguments: {
        prompt: 'a lighthouse at dusk',
        num_images: 2,
        aspect_ratio: '16:9',
      },
    });
    expect(mcpInvoker).toHaveBeenNthCalledWith(2, {
      mode: 'edit',
      arguments: {
        prompt: 'make it moonlit',
        input_urls: ['data:image/png;base64,cmVm'],
        mask_image_url: 'https://images.example.test/mask.png',
      },
    });
  });

  it('rejects five tiny ComfyUI MCP assets before persistence and recovers', async () => {
    const generatedImagesDir = mkdtempSync(join(tmpdir(), 'psfn-image-mcp-asset-limit-'));
    tempDirs.push(generatedImagesDir);
    let invocationCount = 0;
    const mcpInvoker = vi.fn(async () => {
      invocationCount += 1;
      const count = invocationCount === 1 ? 5 : 1;
      return {
        serverId: 'comfyui',
        toolName: 'generate_image',
        isError: false,
        withheld: false,
        effectiveText: JSON.stringify({
          structuredContent: {
            images: Array.from({ length: count }, (_value, index) => ({
              url: 'data:image/png;base64,AQID',
              content_type: 'image/png',
              file_name: `mcp-${index}.png`,
            })),
          },
        }),
      };
    });
    const service = new ImageService(
      { imageProvider: 'comfyui_mcp' },
      vi.fn() as typeof fetch,
      { generatedImagesDir, mcpInvoker },
    );

    await expect(service.create({ prompt: 'too many' })).rejects.toMatchObject({
      name: 'ComfyUiMcpAdapterError',
      code: 'IMAGE_MCP_INVALID_RESULT',
      message: 'ComfyUI MCP returned too many image assets',
    });
    expect(readdirSync(generatedImagesDir)).toEqual([]);

    const recovered = await service.create({ prompt: 'recovered' });
    expect(recovered.images).toHaveLength(1);
    expect(existsSync(recovered.images[0]!.localPath!)).toBe(true);
  });

  it('rejects five protocol image blocks before converting ComfyUI MCP assets', async () => {
    const service = new ImageService(
      { imageProvider: 'comfyui_mcp' },
      vi.fn() as typeof fetch,
      {
        mcpInvoker: vi.fn(async () => ({
          serverId: 'comfyui',
          toolName: 'generate_image',
          isError: false,
          withheld: false,
          effectiveText: JSON.stringify({
            content: Array.from({ length: 5 }, () => ({
              type: 'image',
              data: 'AQID',
              mimeType: 'image/png',
            })),
          }),
        })),
      },
    );

    await expect(service.create({ prompt: 'too many protocol images' }))
      .rejects.toMatchObject({
        name: 'ComfyUiMcpAdapterError',
        code: 'IMAGE_MCP_INVALID_RESULT',
      });
  });

  it('rejects unsafe structured and protocol MCP MIME claims without storage, then recovers', async () => {
    const settledAttempts: ImageProviderAttempt[] = [];
    let invocationCount = 0;
    const mcpInvoker = vi.fn(async () => {
      invocationCount += 1;
      const payload = invocationCount === 1
        ? {
            structuredContent: {
              images: [{
                url: 'data:text/html;base64,PGh0bWw+',
                content_type: 'image/png',
              }],
            },
          }
        : invocationCount === 2
          ? {
              content: [{
                type: 'image',
                data: 'PHN2Zy8+',
                mimeType: 'image/svg+xml',
              }],
            }
          : {
              structuredContent: {
                images: [{
                  url: 'data:image/png;base64,AQID',
                  content_type: 'image/png',
                }],
              },
            };
      return {
        serverId: 'comfyui',
        toolName: 'generate_image',
        isError: false,
        withheld: false,
        effectiveText: JSON.stringify(payload),
      };
    });
    const service = new ImageService(
      { imageProvider: 'comfyui_mcp' },
      vi.fn() as typeof fetch,
      {
        mcpInvoker,
        onProviderAttempt: attempt => { settledAttempts.push(attempt); },
      },
    );

    for (const prompt of ['mislabeled html', 'unsupported svg']) {
      await expect(service.create({ prompt })).rejects.toMatchObject({
        code: 'IMAGE_PROVIDER_RESPONSE_INVALID',
        message: 'Image provider returned an invalid image asset',
      });
    }
    const recovered = await service.create({ prompt: 'valid raster' });
    expect(recovered.images).toHaveLength(1);
    expect(settledAttempts.map(attempt => attempt.status)).toEqual(['failure', 'failure', 'success']);
    expect(JSON.stringify(settledAttempts)).not.toMatch(/data:text\/html|svg\+xml/u);
  });

  it('validates remote MCP bytes before success without storage and returns an immutable result', async () => {
    const settledAttempts: ImageProviderAttempt[] = [];
    let invocationCount = 0;
    const mcpInvoker = vi.fn(async () => {
      invocationCount += 1;
      return {
        serverId: 'comfyui',
        toolName: 'generate_image',
        isError: false,
        withheld: false,
        effectiveText: JSON.stringify({
          structuredContent: {
            request_id: `mcp-remote-${invocationCount}`,
            images: [{
              url: `https://images.example.test/render-${invocationCount}.png`,
              content_type: 'image/png',
            }],
          },
        }),
      };
    });
    const fetchImpl = vi.fn(async () => invocationCount === 1
      ? new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } })
      : binaryResponse(Uint8Array.from([1, 2, 3]), 'image/png'));
    const service = new ImageService(
      {
        imageProvider: 'comfyui_mcp',
        webFetchDnsResolver: async () => ({ address: '93.184.216.34', family: 4 }),
      },
      fetchImpl as typeof fetch,
      {
        mcpInvoker,
        onProviderAttempt: attempt => { settledAttempts.push(attempt); },
      },
    );

    await expect(service.create({ prompt: 'mislabeled remote SVG' }))
      .rejects.toMatchObject({ message: 'Remote image fetch returned an unsupported image content type' });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(settledAttempts.map(attempt => attempt.status)).toEqual(['failure']);

    const recovered = await service.create({ prompt: 'valid remote PNG' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(settledAttempts.map(attempt => attempt.status)).toEqual(['failure', 'success']);
    expect(recovered.images).toEqual([{
      url: 'data:image/png;base64,AQID',
      contentType: 'image/png',
    }]);
    expect(Object.isFrozen(recovered.images[0])).toBe(true);
  });

  it('aborts sibling image preparation and awaits its cleanup before failure settlement', async () => {
    const events: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/invalid.png')) {
        return new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } });
      }
      events.push('sibling-started');
      return await new Promise<Response>((resolve, reject) => {
        const fallback = setTimeout(() => {
          events.push('sibling-finished-without-abort');
          resolve(binaryResponse(Uint8Array.from([1, 2, 3])));
        }, 50);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(fallback);
          events.push('sibling-aborted');
          setTimeout(() => {
            events.push('sibling-cleaned');
            reject(init.signal?.reason);
          }, 10);
        }, { once: true });
      });
    });
    const service = new ImageService(
      {
        imageProvider: 'comfyui_mcp',
        webFetchDnsResolver: async () => ({ address: '93.184.216.34', family: 4 }),
      },
      fetchImpl as typeof fetch,
      {
        onProviderAttempt: attempt => { events.push(`settled-${attempt.status}`); },
        mcpInvoker: vi.fn(async () => ({
          serverId: 'comfyui',
          toolName: 'generate_image',
          isError: false,
          withheld: false,
          effectiveText: JSON.stringify({
            structuredContent: {
              images: [
                { url: 'https://images.example.test/invalid.png', content_type: 'image/png' },
                { url: 'https://images.example.test/slow.png', content_type: 'image/png' },
              ],
            },
          }),
        })),
      },
    );

    await expect(service.create({ prompt: 'cancel the sibling' }))
      .rejects.toThrow('unsupported image content type');
    expect(events).toEqual([
      'sibling-started',
      'sibling-aborted',
      'sibling-cleaned',
      'settled-failure',
    ]);
  });

  it('retains ownership of a cancellation-ignoring sibling until it finishes', async () => {
    const events: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/invalid.png')) {
        return new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } });
      }
      events.push('sibling-started');
      return await new Promise<Response>(resolve => {
        setTimeout(() => {
          events.push('sibling-finished');
          resolve(binaryResponse(Uint8Array.from([1, 2, 3])));
        }, 20);
      });
    });
    const service = new ImageService(
      {
        imageProvider: 'comfyui_mcp',
        webFetchDnsResolver: async () => ({ address: '93.184.216.34', family: 4 }),
      },
      fetchImpl as typeof fetch,
      {
        onProviderAttempt: attempt => { events.push(`settled-${attempt.status}`); },
        mcpInvoker: vi.fn(async () => ({
          serverId: 'comfyui',
          toolName: 'generate_image',
          isError: false,
          withheld: false,
          effectiveText: JSON.stringify({
            structuredContent: {
              images: [
                { url: 'https://images.example.test/invalid.png', content_type: 'image/png' },
                { url: 'https://images.example.test/ignores-abort.png', content_type: 'image/png' },
              ],
            },
          }),
        })),
      },
    );

    await expect(service.create({ prompt: 'own every sibling' }))
      .rejects.toThrow('unsupported image content type');
    expect(events).toEqual([
      'sibling-started',
      'sibling-finished',
      'settled-failure',
    ]);
  });

  it('settles a stored remote MCP asset only after validation and persists the prepared bytes once', async () => {
    const generatedImagesDir = mkdtempSync(join(tmpdir(), 'psfn-image-mcp-prepared-'));
    tempDirs.push(generatedImagesDir);
    const settledAttempts: ImageProviderAttempt[] = [];
    let invocationCount = 0;
    const fetchImpl = vi.fn(async () => {
      if (invocationCount === 1) {
        return new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } });
      }
      return binaryResponse(Buffer.from('prepared-png'), 'image/png');
    });
    const service = new ImageService(
      {
        imageProvider: 'comfyui_mcp',
        webFetchDnsResolver: async () => ({ address: '93.184.216.34', family: 4 }),
      },
      fetchImpl as typeof fetch,
      {
        generatedImagesDir,
        onProviderAttempt: attempt => { settledAttempts.push(attempt); },
        mcpInvoker: vi.fn(async () => {
          invocationCount += 1;
          return {
            serverId: 'comfyui',
            toolName: 'generate_image',
            isError: false,
            withheld: false,
            effectiveText: JSON.stringify({
              structuredContent: {
                request_id: `stored-${invocationCount}`,
                images: [{
                  url: `https://images.example.test/stored-${invocationCount}.png`,
                  content_type: 'image/png',
                }],
              },
            }),
          };
        }),
      },
    );

    await expect(service.create({ prompt: 'invalid stored asset' }))
      .rejects.toThrow('unsupported image content type');
    expect(settledAttempts.map(attempt => attempt.status)).toEqual(['failure']);
    expect(readdirSync(generatedImagesDir)).toEqual([]);

    const recovered = await service.create({ prompt: 'valid stored asset' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(settledAttempts.map(attempt => attempt.status)).toEqual(['failure', 'success']);
    expect(readFileSync(recovered.images[0]!.localPath!)).toEqual(Buffer.from('prepared-png'));
    expect(recovered.images[0]!.url).toMatch(/^file:/u);
  });

  it('settles a persistence failure as failure without first emitting success', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'psfn-image-write-failure-'));
    tempDirs.push(tempRoot);
    const storageFile = join(tempRoot, 'not-a-directory');
    writeFileSync(storageFile, 'occupied');
    const settledAttempts: ImageProviderAttempt[] = [];
    const service = new ImageService(
      { imageProvider: 'comfyui_mcp' },
      vi.fn() as typeof fetch,
      {
        generatedImagesDir: storageFile,
        onProviderAttempt: attempt => { settledAttempts.push(attempt); },
        mcpInvoker: vi.fn(async () => ({
          serverId: 'comfyui',
          toolName: 'generate_image',
          isError: false,
          withheld: false,
          effectiveText: JSON.stringify({
            structuredContent: {
              request_id: 'write-failure',
              images: [{ url: 'data:image/png;base64,AQID', content_type: 'image/png' }],
            },
          }),
        })),
      },
    );

    await expect(service.create({ prompt: 'cannot persist' })).rejects.toThrow();
    expect(settledAttempts.map(attempt => attempt.status)).toEqual(['failure']);
  });

  it('rolls back an image when its metadata sidecar path is too long', async () => {
    const generatedImagesDir = mkdtempSync(join(tmpdir(), 'psfn-image-sidecar-rollback-'));
    tempDirs.push(generatedImagesDir);
    const settledAttempts: ImageProviderAttempt[] = [];
    const service = new ImageService(
      { imageProvider: 'comfyui_mcp' },
      vi.fn() as typeof fetch,
      {
        generatedImagesDir,
        onProviderAttempt: attempt => { settledAttempts.push(attempt); },
        mcpInvoker: vi.fn(async () => ({
          serverId: 'comfyui',
          toolName: 'generate_image',
          isError: false,
          withheld: false,
          effectiveText: JSON.stringify({
            structuredContent: {
              request_id: 'sidecar-too-long',
              images: [{
                url: 'data:image/png;base64,AQID',
                content_type: 'image/png',
                file_name: `${'a'.repeat(235)}.png`,
              }],
            },
          }),
        })),
      },
    );

    await expect(service.create({ prompt: 'sidecar must be atomic' }))
      .rejects.toMatchObject({ code: 'ENAMETOOLONG' });
    expect(settledAttempts.map(attempt => attempt.status)).toEqual(['failure']);
    expect(readdirSync(generatedImagesDir, { recursive: true })).toEqual([]);
  });

  it('rolls back every image when a later asset cannot be staged', async () => {
    const generatedImagesDir = mkdtempSync(join(tmpdir(), 'psfn-image-attempt-rollback-'));
    tempDirs.push(generatedImagesDir);
    const settledAttempts: ImageProviderAttempt[] = [];
    const service = new ImageService(
      { imageProvider: 'comfyui_mcp' },
      vi.fn() as typeof fetch,
      {
        generatedImagesDir,
        onProviderAttempt: attempt => { settledAttempts.push(attempt); },
        mcpInvoker: vi.fn(async () => ({
          serverId: 'comfyui',
          toolName: 'generate_image',
          isError: false,
          withheld: false,
          effectiveText: JSON.stringify({
            structuredContent: {
              request_id: 'multi-asset-rollback',
              images: [
                {
                  url: 'data:image/png;base64,AQID',
                  content_type: 'image/png',
                  file_name: 'first.png',
                },
                {
                  url: 'data:image/png;base64,AQID',
                  content_type: 'image/png',
                  file_name: `${'b'.repeat(300)}.png`,
                },
              ],
            },
          }),
        })),
      },
    );

    await expect(service.create({ prompt: 'all images or none' }))
      .rejects.toMatchObject({ code: 'ENAMETOOLONG' });
    expect(settledAttempts.map(attempt => attempt.status)).toEqual(['failure']);
    expect(readdirSync(generatedImagesDir, { recursive: true })).toEqual([]);
  });

  it('rejects MIME-conflicting data URLs and unsupported declared remote MIME', async () => {
    let invocationCount = 0;
    const service = new ImageService(
      { imageProvider: 'comfyui_mcp' },
      vi.fn() as typeof fetch,
      {
        mcpInvoker: vi.fn(async () => {
          invocationCount += 1;
          return {
            serverId: 'comfyui',
            toolName: 'generate_image',
            isError: false,
            withheld: false,
            effectiveText: JSON.stringify({
              structuredContent: {
                images: [invocationCount === 1
                  ? {
                      url: 'data:image/jpeg;base64,AQID',
                      content_type: 'image/png',
                    }
                  : {
                      url: 'https://images.example.test/vector.svg',
                      content_type: 'image/svg+xml',
                    }],
              },
            }),
          };
        }),
      },
    );

    await expect(service.create({ prompt: 'conflicting MIME' }))
      .rejects.toMatchObject({ code: 'IMAGE_PROVIDER_RESPONSE_INVALID' });
    await expect(service.create({ prompt: 'unsupported declared MIME' }))
      .rejects.toMatchObject({ code: 'IMAGE_PROVIDER_RESPONSE_INVALID' });
  });

  it('accepts a standard MCP resource link without optional MIME metadata', async () => {
    const service = new ImageService(
      {
        imageProvider: 'comfyui_mcp',
        webFetchDnsResolver: async () => ({ address: '93.184.216.34', family: 4 }),
      },
      vi.fn(async () => binaryResponse(Uint8Array.from([1, 2, 3]))) as typeof fetch,
      {
        mcpInvoker: vi.fn(async () => ({
          serverId: 'comfyui',
          toolName: 'generate_image',
          isError: false,
          withheld: false,
          effectiveText: JSON.stringify({
            content: [{
              type: 'resource_link',
              name: 'render.png',
              uri: 'https://comfy.example.test/render.png',
            }],
          }),
        })),
      },
    );

    await expect(service.create({ prompt: 'linked render' })).resolves.toMatchObject({
      provider: 'comfyui_mcp',
      images: [{
        url: 'data:image/png;base64,AQID',
        fileName: 'render.png',
        contentType: 'image/png',
      }],
    });
  });

  it('fails with typed ComfyUI MCP configuration and result errors', async () => {
    const serviceWithoutAdapter = new ImageService({ imageProvider: 'comfyui_mcp' });
    await expect(serviceWithoutAdapter.create({ prompt: 'missing adapter' })).rejects.toMatchObject({
      name: 'ComfyUiMcpAdapterError',
      code: 'IMAGE_MCP_NOT_CONFIGURED',
    });

    const serviceWithWithheldResult = new ImageService(
      { imageProvider: 'comfyui_mcp' },
      vi.fn() as typeof fetch,
      {
        mcpInvoker: vi.fn(async () => ({
          serverId: 'comfyui',
          toolName: 'generate_image',
          isError: false,
          withheld: true,
          effectiveText: '[withheld]',
        })),
      },
    );
    await expect(serviceWithWithheldResult.create({ prompt: 'withheld output' })).rejects.toMatchObject({
      name: 'ComfyUiMcpAdapterError',
      code: 'IMAGE_MCP_OUTPUT_WITHHELD',
    });

    const serviceWithMalformedResult = new ImageService(
      { imageProvider: 'comfyui_mcp' },
      vi.fn() as typeof fetch,
      {
        mcpInvoker: vi.fn(async () => ({
          serverId: 'comfyui',
          toolName: 'generate_image',
          isError: false,
          withheld: false,
          effectiveText: JSON.stringify({ structuredContent: { images: [] } }),
        })),
      },
    );
    await expect(serviceWithMalformedResult.create({ prompt: 'empty output' })).rejects.toMatchObject({
      name: 'ComfyUiMcpAdapterError',
      code: 'IMAGE_MCP_INVALID_RESULT',
    });
  });

  it('retries transient FAL fetch failures once before surfacing an image failure', async () => {
    const settledAttempts: ImageProviderAttempt[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://queue.fal.run/xai/grok-imagine-image') {
        if (fetchMock.mock.calls.filter(([calledUrl]) => String(calledUrl) === url).length === 1) {
          throw new TypeError('fetch failed');
        }
        return jsonResponse({
          status: 'COMPLETED',
          request_id: 'fal-retry-1',
          response_url: 'https://queue.fal.run/xai/grok-imagine-image/requests/fal-retry-1',
        });
      }

      if (url === 'https://queue.fal.run/xai/grok-imagine-image/requests/fal-retry-1') {
        return jsonResponse({
          images: [
            {
                  url: 'data:image/png;base64,AQID',
              content_type: 'image/png',
              file_name: 'retry.png',
            },
          ],
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    });

    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
      {
        onProviderAttempt: async attempt => {
          settledAttempts.push(attempt);
        },
      },
    );

    const result = await service.create({
      prompt: 'a lighthouse at dusk',
    });

    expect(result.requestId).toBe('fal-retry-1');
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === 'https://queue.fal.run/xai/grok-imagine-image')).toHaveLength(2);
    expect(settledAttempts).toMatchObject([
      {
        attempt: 1,
        provider: 'fal',
        model: 'xai/grok-imagine-image',
        status: 'failure',
        error: expect.any(Error),
      },
      {
        attempt: 2,
        provider: 'fal',
        model: 'xai/grok-imagine-image',
        status: 'success',
        result: { requestId: 'fal-retry-1' },
      },
    ]);
  });

  it('does not retry a successful FAL provider call when attempt settlement fails', async () => {
    const settlementFailure = new Error('connect ECONNREFUSED while recording image usage');
    const fetchMock = createCompletedFalGenerationFetchMock(
      'xai/grok-imagine-image',
      'fal-settlement-failure-1',
      () => {},
    );
    const recordAttempt = vi.fn(async (_attempt: ImageProviderAttempt) => {
      throw settlementFailure;
    });
    const service = new ImageService(
      { falApiKey: 'fal-key' },
      fetchMock as typeof fetch,
      { onProviderAttempt: recordAttempt },
    );

    await expect(service.create({ prompt: 'a lighthouse at dusk' })).rejects.toMatchObject({
      name: 'ImageProviderAttemptSettlementError',
      cause: settlementFailure,
      attempt: {
        attempt: 1,
        provider: 'fal',
        status: 'success',
      },
    });

    expect(recordAttempt).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === 'https://queue.fal.run/xai/grok-imagine-image')).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('fal-ai/nano-banana-2'))).toBe(false);
  });

  it('falls back through the configured default FAL create model chain in auto mode', async () => {
    const settledAttempts: ImageProviderAttempt[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://queue.fal.run/xai/grok-imagine-image') {
        throw new TypeError('fetch failed');
      }

      if (url === 'https://queue.fal.run/fal-ai/nano-banana-2') {
        throw new TypeError('fetch failed');
      }

      if (url === 'https://queue.fal.run/fal-ai/gpt-image-1.5') {
        return jsonResponse({
          status: 'COMPLETED',
          request_id: 'fal-fallback-1',
          response_url: 'https://queue.fal.run/fal-ai/gpt-image-1.5/requests/fal-fallback-1',
        });
      }

      if (url === 'https://queue.fal.run/fal-ai/gpt-image-1.5/requests/fal-fallback-1') {
        return jsonResponse({
          images: [
            {
                  url: 'data:image/png;base64,AQID',
              content_type: 'image/png',
              file_name: 'fallback.png',
            },
          ],
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    });

    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
      {
        onProviderAttempt: async attempt => {
          settledAttempts.push(attempt);
        },
      },
    );

    const result = await service.create({
      prompt: 'a lighthouse at dusk',
    });

    expect(result.model).toBe('fal-ai/gpt-image-1.5');
    expect(result.fallbackUsed).toBe(true);
    expect(result.fallbackReason).toBe('fal_transient_model_fallback');
    expect(settledAttempts.at(-1)).toMatchObject({
      provider: 'fal',
      status: 'success',
      result: {
        model: 'fal-ai/gpt-image-1.5',
        fallbackUsed: true,
        fallbackReason: 'fal_transient_model_fallback',
      },
    });
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === 'https://queue.fal.run/xai/grok-imagine-image')).toHaveLength(2);
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === 'https://queue.fal.run/fal-ai/nano-banana-2')).toHaveLength(2);
  });

  it('persists generated outputs into the companion images directory when companion storage is configured', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-image-service-'));
    tempDirs.push(companionDataDir);
    const imageBytes = Uint8Array.from([1, 2, 3, 4]);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://queue.fal.run/xai/grok-imagine-image') {
        expect(init?.method).toBe('POST');
        return jsonResponse({
          status: 'COMPLETED',
          request_id: 'fal-req-storage-1',
          response_url: 'https://queue.fal.run/xai/grok-imagine-image/requests/fal-req-storage-1',
        });
      }

      if (url === 'https://queue.fal.run/xai/grok-imagine-image/requests/fal-req-storage-1') {
        return jsonResponse({
          images: [
            {
              url: 'https://cdn.example.test/output-storage.png',
              content_type: 'image/png',
              file_name: 'output-storage.png',
            },
          ],
        });
      }

      if (url === 'https://cdn.example.test/output-storage.png') {
        return binaryResponse(imageBytes);
      }

      throw new Error(`Unexpected fetch: ${url}`);
    });

    const service = new ImageService(
      fromAny({
        falApiKey: 'fal-key',
        companionDataDir,
        systemDataDir: join(companionDataDir, '..', 'system-data'),
        webFetchDnsResolver: async () => ({ address: '93.184.216.34', family: 4 }),
      }),
      fetchMock as typeof fetch,
    );

    const result = await service.create({
      prompt: 'a lighthouse at dusk',
    });

    expect(result.images[0]?.localPath).toBeTruthy();
    expect(existsSync(result.images[0]!.localPath!)).toBe(true);
    expect(readFileSync(result.images[0]!.localPath!)).toEqual(Buffer.from(imageBytes));
  });

  it('does not fetch or persist a provider-supplied private-network image URL', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-image-private-provider-'));
    tempDirs.push(companionDataDir);
    let privateAssetFetches = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://queue.fal.run/xai/grok-imagine-image') {
        return jsonResponse({
          status: 'COMPLETED',
          request_id: 'fal-private-asset',
          response_url: 'https://queue.fal.run/xai/grok-imagine-image/requests/fal-private-asset',
        });
      }
      if (url === 'https://queue.fal.run/xai/grok-imagine-image/requests/fal-private-asset') {
        return jsonResponse({
          images: [{
            url: 'https://127.0.0.1/private.png',
            content_type: 'image/png',
            file_name: 'private.png',
          }],
        });
      }
      if (url === 'https://127.0.0.1/private.png') {
        privateAssetFetches += 1;
        return binaryResponse(Uint8Array.from([1, 2, 3]));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const service = new ImageService(fromAny({
      falApiKey: 'fal-key',
      companionDataDir,
      systemDataDir: join(companionDataDir, '..', 'system-data'),
    }), fetchMock as typeof fetch);

    await expect(service.create({ prompt: 'an inaccessible service' }))
      .rejects.toMatchObject({ code: 'REMOTE_FETCH_BLOCKED' });

    expect(privateAssetFetches).toBe(0);
    expect(readdirSync(companionDataDir)).toEqual([]);
  });

  it('persists generated images under the personal files root when configured', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-image-companion-'));
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-image-personal-'));
    tempDirs.push(companionDataDir, personalFilesDir);
    const imageBytes = Uint8Array.from([137, 80, 78, 71, 2]);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://queue.fal.run/xai/grok-imagine-image') {
        return jsonResponse({ request_id: 'fal-req-personal-1' });
      }
      if (url === 'https://queue.fal.run/xai/grok-imagine-image/requests/fal-req-personal-1/status') {
        return jsonResponse({
          status: 'COMPLETED',
          response_url: 'https://queue.fal.run/xai/grok-imagine-image/requests/fal-req-personal-1',
        });
      }
      if (url === 'https://queue.fal.run/xai/grok-imagine-image/requests/fal-req-personal-1') {
        return jsonResponse({
          images: [
            {
              url: 'https://cdn.example.test/output-personal.png',
              content_type: 'image/png',
              file_name: 'output-personal.png',
            },
          ],
        });
      }
      if (url === 'https://cdn.example.test/output-personal.png') {
        return binaryResponse(imageBytes);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const service = new ImageService(
      fromAny({
        falApiKey: 'fal-key',
        companionDataDir,
        systemDataDir: join(companionDataDir, '..', 'system-data'),
        webFetchDnsResolver: async () => ({ address: '93.184.216.34', family: 4 }),
      }),
      fetchMock as typeof fetch,
      { personalFilesDir },
    );

    const result = await service.create({
      prompt: 'a lighthouse at dusk',
      sourceToolName: 'image_create',
    });

    expect(result.images[0]?.localPath).toContain(join(personalFilesDir, 'images'));
    expect(existsSync(result.images[0]!.localPath!)).toBe(true);
    expect(readFileSync(result.images[0]!.localPath!)).toEqual(Buffer.from(imageBytes));
    const metadata = JSON.parse(readFileSync(`${result.images[0]!.localPath!}.image-meta.json`, 'utf-8')) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      schemaVersion: 1,
      provider: 'fal',
      mode: 'create',
      model: 'xai/grok-imagine-image',
      requestId: 'fal-req-personal-1',
      prompt: 'a lighthouse at dusk',
      sourceToolName: 'image_create',
      sourceImageCount: 0,
    });
  });

  it('stores a PNG the provider labels as JPEG as the PNG it is', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-image-companion-'));
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-image-personal-'));
    tempDirs.push(companionDataDir, personalFilesDir);
    const imageBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2]);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://queue.fal.run/xai/grok-imagine-image') {
        return jsonResponse({ request_id: 'fal-req-label-1' });
      }
      if (url === 'https://queue.fal.run/xai/grok-imagine-image/requests/fal-req-label-1/status') {
        return jsonResponse({
          status: 'COMPLETED',
          response_url: 'https://queue.fal.run/xai/grok-imagine-image/requests/fal-req-label-1',
        });
      }
      if (url === 'https://queue.fal.run/xai/grok-imagine-image/requests/fal-req-label-1') {
        return jsonResponse({
          images: [
            {
              url: 'https://cdn.example.test/output-label.jpg',
              content_type: 'image/jpeg',
              file_name: 'output-label.jpg',
            },
          ],
        });
      }
      if (url === 'https://cdn.example.test/output-label.jpg') {
        return binaryResponse(imageBytes);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const service = new ImageService(
      fromAny({
        falApiKey: 'fal-key',
        companionDataDir,
        systemDataDir: join(companionDataDir, '..', 'system-data'),
        webFetchDnsResolver: async () => ({ address: '93.184.216.34', family: 4 }),
      }),
      fetchMock as typeof fetch,
      { personalFilesDir },
    );

    const result = await service.create({
      prompt: 'a lighthouse at dusk',
      sourceToolName: 'image_create',
    });

    expect(result.images[0]?.contentType).toBe('image/png');
    expect(result.images[0]?.localPath).toContain(join(personalFilesDir, 'images'));
    expect(existsSync(result.images[0]!.localPath!)).toBe(true);
    expect(readFileSync(result.images[0]!.localPath!)).toEqual(Buffer.from(imageBytes));
    const metadata = JSON.parse(readFileSync(`${result.images[0]!.localPath!}.image-meta.json`, 'utf-8')) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      schemaVersion: 1,
      provider: 'fal',
      mode: 'create',
      model: 'xai/grok-imagine-image',
      requestId: 'fal-req-label-1',
      prompt: 'a lighthouse at dusk',
      sourceToolName: 'image_create',
      sourceImageCount: 0,
    });
  });

  it('maps Flux 2 generation options to the FAL payload', async () => {
    const fetchMock = createCompletedFalGenerationFetchMock(
      'fal-ai/flux-2',
      'fal-flux-2',
      (body) => {
        expect(body).toMatchObject({
          prompt: 'cinematic portrait in golden hour light',
          sync_mode: false,
          num_images: 2,
          seed: 7,
          output_format: 'jpeg',
          guidance_scale: 4,
          num_inference_steps: 28,
          acceleration: 'regular',
          enable_prompt_expansion: true,
          enable_safety_checker: false,
        });
        expect(body.image_size).toEqual({
          width: 1536,
          height: 1024,
        });
        expect(body).not.toHaveProperty('aspect_ratio');
      },
    );

    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
    );

    const result = await service.create({
      prompt: 'cinematic portrait in golden hour light',
      model: 'fal-ai/flux-2',
      numImages: 2,
      width: 1536,
      height: 1024,
      outputFormat: 'jpeg',
      seed: 7,
      guidanceScale: 4,
      numInferenceSteps: 28,
      acceleration: 'regular',
      enablePromptExpansion: true,
    });

    expect(result.model).toBe('fal-ai/flux-2');
    expect(result.requestId).toBe('fal-flux-2');
  });

  it('maps Nano Banana Pro generation options to the FAL payload', async () => {
    const fetchMock = createCompletedFalGenerationFetchMock(
      'fal-ai/nano-banana-pro',
      'fal-nano-banana-pro',
      (body) => {
        expect(body).toMatchObject({
          prompt: 'high-fashion portrait with dramatic lighting',
          sync_mode: false,
          num_images: 1,
          output_format: 'png',
          enable_safety_checker: false,
          aspect_ratio: '4:5',
          resolution: '4K',
          safety_tolerance: '6',
        });
      },
    );

    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
    );

    const result = await service.create({
      prompt: 'high-fashion portrait with dramatic lighting',
      model: 'fal-ai/nano-banana-pro',
      numImages: 1,
      aspectRatio: '4:5',
      resolution: '4K',
      outputFormat: 'png',
    });

    expect(result.model).toBe('fal-ai/nano-banana-pro');
    expect(result.requestId).toBe('fal-nano-banana-pro');
  });

  it('filters unsupported options from Flux 2 Pro generation payloads', async () => {
    const fetchMock = createCompletedFalGenerationFetchMock(
      'fal-ai/flux-2-pro',
      'fal-flux-2-pro',
      (body) => {
        expect(body).toMatchObject({
          prompt: 'editorial product shot on marble',
          sync_mode: false,
          seed: 11,
          output_format: 'png',
          enable_safety_checker: true,
          image_size: 'landscape_16_9',
        });
        expect(body).not.toHaveProperty('guidance_scale');
        expect(body).not.toHaveProperty('num_inference_steps');
        expect(body).not.toHaveProperty('acceleration');
        expect(body).not.toHaveProperty('enable_prompt_expansion');
      },
    );

    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
    );

    const result = await service.create({
      prompt: 'editorial product shot on marble',
      model: 'fal-ai/flux-2-pro',
      aspectRatio: '16:9',
      outputFormat: 'png',
      seed: 11,
      guidanceScale: 5,
      numInferenceSteps: 20,
      acceleration: 'regular',
      enablePromptExpansion: true,
      enableSafetyChecker: true,
    });

    expect(result.model).toBe('fal-ai/flux-2-pro');
    expect(result.requestId).toBe('fal-flux-2-pro');
  });

  it('maps Z-Image Base generation options to the FAL payload', async () => {
    const fetchMock = createCompletedFalGenerationFetchMock(
      'fal-ai/z-image/base',
      'fal-z-image-base',
      (body) => {
        expect(body).toMatchObject({
          prompt: 'minimal poster with bold geometric forms',
          sync_mode: false,
          num_images: 1,
          guidance_scale: 6,
          num_inference_steps: 24,
          acceleration: 'regular',
          negative_prompt: 'text, watermark',
          enable_safety_checker: false,
          image_size: 'square_hd',
        });
      },
    );

    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
    );

    const result = await service.create({
      prompt: 'minimal poster with bold geometric forms',
      model: 'fal-ai/z-image/base',
      numImages: 1,
      aspectRatio: '1:1',
      guidanceScale: 6,
      numInferenceSteps: 24,
      acceleration: 'regular',
      negativePrompt: 'text, watermark',
    });

    expect(result.model).toBe('fal-ai/z-image/base');
    expect(result.requestId).toBe('fal-z-image-base');
  });

  it('maps Qwen Image 2 generation options to the FAL payload', async () => {
    const fetchMock = createCompletedFalGenerationFetchMock(
      'fal-ai/qwen-image-2/text-to-image',
      'fal-qwen-image-2',
      (body) => {
        expect(body).toMatchObject({
          prompt: 'clean anime-style character sheet',
          sync_mode: false,
          num_images: 3,
          seed: 19,
          output_format: 'png',
          enable_prompt_expansion: true,
          enable_safety_checker: true,
          negative_prompt: 'blurry, low detail',
          image_size: 'portrait_4_3',
        });
        expect(body).not.toHaveProperty('guidance_scale');
        expect(body).not.toHaveProperty('num_inference_steps');
        expect(body).not.toHaveProperty('use_turbo');
      },
    );

    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
    );

    const result = await service.create({
      prompt: 'clean anime-style character sheet',
      model: 'fal-ai/qwen-image-2/text-to-image',
      numImages: 3,
      aspectRatio: '3:4',
      outputFormat: 'png',
      seed: 19,
      negativePrompt: 'blurry, low detail',
      enablePromptExpansion: true,
      enableSafetyChecker: true,
      guidanceScale: 8,
      numInferenceSteps: 30,
      useTurbo: true,
    });

    expect(result.model).toBe('fal-ai/qwen-image-2/text-to-image');
    expect(result.requestId).toBe('fal-qwen-image-2');
  });

  it('maps Grok Imagine generation options to the FAL payload', async () => {
    const fetchMock = createCompletedFalGenerationFetchMock(
      'xai/grok-imagine-image',
      'fal-grok-imagine',
      (body) => {
        expect(body).toMatchObject({
          prompt: 'surreal fashion editorial with chrome accents',
          sync_mode: false,
          num_images: 1,
          output_format: 'webp',
          aspect_ratio: '9:16',
        });
        expect(body).not.toHaveProperty('image_size');
        expect(body).not.toHaveProperty('enable_safety_checker');
      },
    );

    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
    );

    const result = await service.create({
      prompt: 'surreal fashion editorial with chrome accents',
      model: 'xai/grok-imagine-image',
      numImages: 1,
      aspectRatio: '9:16',
      outputFormat: 'webp',
    });

    expect(result.model).toBe('xai/grok-imagine-image');
    expect(result.requestId).toBe('fal-grok-imagine');
  });

  it('defaults FAL edits to Grok Imagine quality edit', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://queue.fal.run/xai/grok-imagine-image/quality/edit') {
        expect(init?.method).toBe('POST');
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        expect(body).toMatchObject({
          prompt: 'turn this into a sunset selfie',
          image_urls: ['https://example.test/source.png'],
          sync_mode: false,
          resolution: '2k',
        });
        expect(body).not.toHaveProperty('enable_safety_checker');
        expect(body).not.toHaveProperty('safety_tolerance');
        expect(body).not.toHaveProperty('limit_generations');
        expect(body).not.toHaveProperty('image_size');
        expect(body).not.toHaveProperty('input_fidelity');
        return jsonResponse({
          status: 'COMPLETED',
          request_id: 'fal-edit-req-1',
          response_url: 'https://queue.fal.run/xai/grok-imagine-image/quality/edit/requests/fal-edit-req-1',
        });
      }

      if (url === 'https://queue.fal.run/xai/grok-imagine-image/quality/edit/requests/fal-edit-req-1') {
        return jsonResponse({
          images: [
            {
                  url: 'data:image/png;base64,AQID',
              content_type: 'image/png',
              file_name: 'edited.png',
            },
          ],
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    });

    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
    );

    const result = await service.edit({
      prompt: 'turn this into a sunset selfie',
      imageUrls: ['https://example.test/source.png'],
    });

    expect(result).toEqual({
      provider: 'fal',
      mode: 'edit',
      model: 'xai/grok-imagine-image/quality/edit',
      fallbackUsed: false,
      requestId: 'fal-edit-req-1',
      images: [
        {
          url: 'data:image/png;base64,AQID',
          contentType: 'image/png',
          fileName: 'edited.png',
        },
      ],
    });
  });

  it('does not send nano-banana edit fields to GPT image edits', async () => {
    const fetchMock = createCompletedFalGenerationFetchMock(
      'fal-ai/gpt-image-1.5/edit',
      'fal-gpt-edit-1',
      (body) => {
        expect(body).toEqual({
          prompt: 'add a blue scarf',
          image_urls: ['https://example.test/source.png'],
          sync_mode: false,
          image_size: '1024x1024',
          background: 'auto',
          input_fidelity: 'high',
          output_format: 'png',
          mask_image_url: 'https://example.test/mask.png',
          num_images: 1,
        });
      },
    );

    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
    );

    const result = await service.edit({
      prompt: 'add a blue scarf',
      imageUrls: ['https://example.test/source.png'],
      model: 'fal-ai/gpt-image-1.5/edit',
      imageSize: '1024x1024',
      background: 'auto',
      inputFidelity: 'high',
      outputFormat: 'png',
      maskImageUrl: 'https://example.test/mask.png',
      numImages: 1,
      seed: 123,
      aspectRatio: '1:1',
      resolution: '2K',
    });

    expect(result.model).toBe('fal-ai/gpt-image-1.5/edit');
    expect(result.requestId).toBe('fal-gpt-edit-1');
  });

  it('maps Grok Imagine quality edit options to the FAL payload', async () => {
    const fetchMock = createCompletedFalGenerationFetchMock(
      'xai/grok-imagine-image/quality/edit',
      'fal-grok-edit-1',
      (body) => {
        expect(body).toEqual({
          prompt: 'same person at the beach in a one-piece swimsuit',
          image_urls: ['data:image/png;base64,cmVm'],
          sync_mode: false,
          num_images: 1,
          aspect_ratio: '3:4',
          resolution: '2k',
        });
      },
    );

    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
    );

    const result = await service.edit({
      prompt: 'same person at the beach in a one-piece swimsuit',
      imageUrls: ['data:image/png;base64,cmVm'],
      model: 'xai/grok-imagine-image/quality/edit',
      numImages: 1,
      aspectRatio: '3:4',
      resolution: '2K',
      imageSize: '1024x1024',
      inputFidelity: 'high',
      seed: 7,
    });

    expect(result.model).toBe('xai/grok-imagine-image/quality/edit');
    expect(result.requestId).toBe('fal-grok-edit-1');
  });

  it('omits aspect ratios Grok Imagine edit does not support', async () => {
    const fetchMock = createCompletedFalGenerationFetchMock(
      'xai/grok-imagine-image/edit',
      'fal-grok-edit-2',
      (body) => {
        expect(body).not.toHaveProperty('aspect_ratio');
        expect(body).toMatchObject({ resolution: '2k' });
      },
    );

    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
    );

    const result = await service.edit({
      prompt: 'wider crop of the same portrait',
      imageUrls: ['data:image/png;base64,cmVm'],
      model: 'xai/grok-imagine-image/edit',
      aspectRatio: '21:9',
    });

    expect(result.requestId).toBe('fal-grok-edit-2');
  });

  it('waits longer than two minutes for slow FAL queue image results', async () => {
    vi.useFakeTimers();

    let statusCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://queue.fal.run/openai/gpt-image-2/edit') {
        return jsonResponse({ request_id: 'fal-slow-edit-1' });
      }
      if (url === 'https://queue.fal.run/openai/gpt-image-2/edit/requests/fal-slow-edit-1/status') {
        statusCalls += 1;
        return jsonResponse({
          status: statusCalls < 84 ? 'IN_PROGRESS' : 'COMPLETED',
          response_url: 'https://queue.fal.run/openai/gpt-image-2/edit/requests/fal-slow-edit-1',
        });
      }
      if (url === 'https://queue.fal.run/openai/gpt-image-2/edit/requests/fal-slow-edit-1') {
        return jsonResponse({
          images: [
            {
              url: 'data:image/png;base64,AQID',
              content_type: 'image/png',
              file_name: 'slow-edit.png',
            },
          ],
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    });

    const service = new ImageService(
      {
        falApiKey: 'fal-key',
      },
      fetchMock as typeof fetch,
    );

    const resultPromise = service.edit({
      prompt: 'slow morning selfie',
      imageUrls: ['data:image/png;base64,cmVm'],
      model: 'openai/gpt-image-2/edit',
    });

    await vi.advanceTimersByTimeAsync(126_000);
    const result = await resultPromise;

    expect(result.requestId).toBe('fal-slow-edit-1');
    expect(result.images[0]?.url).toBe('data:image/png;base64,AQID');
    expect(statusCalls).toBe(84);
  });

  it('falls back to a configured ComfyUI create workflow on FAL content-policy failures', async () => {
    vi.useFakeTimers();

    const settledAttempts: ImageProviderAttempt[] = [];
    let comfyPromptBody: string | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://comfy.example.test/')) {
        expect(init?.redirect).toBe('manual');
      }
      if (url === 'https://queue.fal.run/xai/grok-imagine-image') {
        return jsonResponse(
          {
            detail: [{
              type: 'content_policy_violation',
              msg: 'The content could not be processed because it contained material flagged by a content checker.',
              untrusted_detail: 'PROVIDER_BODY_PROMPT_INJECTION_SENTINEL',
            }],
          },
          { status: 422 },
        );
      }

      if (url === 'https://comfy.example.test/prompt') {
        comfyPromptBody = String(init?.body ?? '');
        return jsonResponse({ prompt_id: 'comfy-1' });
      }

      if (url === 'https://comfy.example.test/history/comfy-1') {
        return jsonResponse({
          'comfy-1': {
            status: {
              status_str: 'success',
              completed: true,
            },
            outputs: {
              '9': {
                images: [
                  {
                    filename: 'fallback.png',
                    subfolder: '',
                    type: 'output',
                  },
                ],
              },
            },
          },
        });
      }

      if (url.startsWith('https://comfy.example.test/view?')) {
        return binaryResponse(Uint8Array.from([1, 2, 3]));
      }

      throw new Error(`Unexpected fetch: ${url}`);
    });

    const service = new ImageService(
      {
        falApiKey: 'fal-key',
        comfyUiBaseUrl: 'https://comfy.example.test',
        webFetchDnsResolver: async () => ({ address: '93.184.216.34', family: 4 }),
        imageWorkflows: {
          comfyUi: {
            create: {
              workflow: {
                '1': {
                  class_type: 'PromptEcho',
                  inputs: {
                    text: '{{prompt}}',
                  },
                },
              },
            },
          },
        },
      },
      fetchMock as typeof fetch,
      {
        onProviderAttempt: async attempt => {
          settledAttempts.push(attempt);
        },
      },
    );

    const resultPromise = service.create({
      prompt: 'forbidden lighthouse',
    });
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(comfyPromptBody).toContain('forbidden lighthouse');
    expect(result).toEqual({
      provider: 'comfyui',
      mode: 'create',
      model: 'configured:create',
      fallbackUsed: true,
      fallbackReason: 'fal_content_policy_422',
      requestId: 'comfy-1',
      images: [
        {
          url: 'data:image/png;base64,AQID',
          contentType: 'image/png',
          fileName: 'fallback.png',
        },
      ],
    });
    expect(settledAttempts.at(-1)).toMatchObject({
      provider: 'comfyui',
      status: 'success',
      result: {
        fallbackUsed: true,
        fallbackReason: 'fal_content_policy_422',
      },
    });
    expect(JSON.stringify(settledAttempts)).not.toContain('PROVIDER_BODY_PROMPT_INJECTION_SENTINEL');
  });

  it('renders configured ComfyUI edit workflows with uploaded input images', async () => {
    vi.useFakeTimers();

    let submitBody = '';
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);

      if (url === 'https://example.test/input.png') {
        return binaryResponse(new Uint8Array([1, 2, 3, 4]));
      }

      if (url === 'https://comfy.example.test/upload/image') {
        return jsonResponse({
          name: 'uploaded-input.png',
          subfolder: '',
          type: 'input',
        });
      }

      if (url === 'https://comfy.example.test/prompt') {
        submitBody = String(init?.body ?? '');
        return jsonResponse({ prompt_id: 'comfy-edit-1' });
      }

      if (url === 'https://comfy.example.test/history/comfy-edit-1') {
        return jsonResponse({
          'comfy-edit-1': {
            status: {
              status_str: 'success',
              completed: true,
            },
            outputs: {
              '4': {
                images: [
                  {
                    filename: 'edited.png',
                    subfolder: '',
                    type: 'output',
                  },
                ],
              },
            },
          },
        });
      }

      if (url.startsWith('https://comfy.example.test/view?')) {
        return binaryResponse(Uint8Array.from([1, 2, 3]));
      }

      throw new Error(`Unexpected fetch: ${url}`);
    });

    const service = new ImageService(
      {
        comfyUiBaseUrl: 'https://comfy.example.test',
        webFetchDnsResolver: vi.fn(async () => ({ address: '93.184.216.34', family: 4 })),
        imageWorkflows: {
          comfyUi: {
            edit: {
              workflow: {
                '1': {
                  class_type: 'LoadImage',
                  inputs: {
                    image: '{{input_image_1}}',
                  },
                },
                '2': {
                  class_type: 'TextEncode',
                  inputs: {
                    text: '{{prompt}}',
                    width: '{{width}}',
                    height: '{{height}}',
                    resolution: '{{resolution}}',
                  },
                },
              },
            },
          },
        },
      },
      fetchMock as typeof fetch,
    );

    const resultPromise = service.edit({
      provider: 'comfyui',
      prompt: 'turn the chair blue',
      imageUrls: ['https://example.test/input.png'],
    });
    await vi.runAllTimersAsync();
    const result = await resultPromise;

    expect(submitBody).toContain('uploaded-input.png');
    expect(submitBody).toContain('turn the chair blue');
    expect(submitBody).toContain('"width":2048');
    expect(submitBody).toContain('"height":2048');
    expect(submitBody).toContain('"resolution":"2K"');
    expect(result.provider).toBe('comfyui');
    expect(result.images[0]?.url).toBe('data:image/png;base64,AQID');
  });

  it('rejects five aggregate ComfyUI outputs before persistence and recovers', async () => {
    vi.useFakeTimers();
    const generatedImagesDir = mkdtempSync(join(tmpdir(), 'psfn-image-comfy-asset-limit-'));
    tempDirs.push(generatedImagesDir);
    let submitCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://comfy.example.test/prompt') {
        submitCount += 1;
        return jsonResponse({ prompt_id: `comfy-asset-limit-${submitCount}` });
      }
      if (url === 'https://comfy.example.test/history/comfy-asset-limit-1') {
        return jsonResponse({
          'comfy-asset-limit-1': {
            status: { status_str: 'success', completed: true },
            outputs: {
              first: {
                images: Array.from({ length: 3 }, (_value, index) => ({
                  filename: `many-a-${index}.png`,
                  type: 'output',
                })),
              },
              second: {
                images: Array.from({ length: 2 }, (_value, index) => ({
                  filename: `many-b-${index}.png`,
                  type: 'output',
                })),
              },
            },
          },
        });
      }
      if (url === 'https://comfy.example.test/history/comfy-asset-limit-2') {
        return jsonResponse({
          'comfy-asset-limit-2': {
            status: { status_str: 'success', completed: true },
            outputs: {
              recovered: {
                images: [{ filename: 'recovered.png', type: 'output' }],
              },
            },
          },
        });
      }
      if (url.startsWith('https://comfy.example.test/view?')) {
        return binaryResponse(Uint8Array.from([1, 2, 3]));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const service = new ImageService(
      {
        comfyUiBaseUrl: 'https://comfy.example.test',
        webFetchDnsResolver: async () => ({ address: '93.184.216.34', family: 4 }),
        imageWorkflows: {
          comfyUi: {
            create: { workflow: { node: { class_type: 'Test', inputs: {} } } },
          },
        },
      },
      fetchMock as typeof fetch,
      { generatedImagesDir },
    );

    const rejected = service.create({ prompt: 'too many', provider: 'comfyui' });
    const rejectedAssertion = expect(rejected).rejects.toMatchObject({
      code: 'IMAGE_PROVIDER_RESPONSE_INVALID',
      message: 'Image provider returned too many image assets',
    });
    await vi.runAllTimersAsync();
    await rejectedAssertion;
    expect(readdirSync(generatedImagesDir)).toEqual([]);

    const recovery = service.create({ prompt: 'recovered', provider: 'comfyui' });
    await vi.runAllTimersAsync();
    const recovered = await recovery;
    expect(recovered.images).toHaveLength(1);
    expect(existsSync(recovered.images[0]!.localPath!)).toBe(true);
  });

  it('fails closed on unsupported remote ComfyUI MIME without leaving artifacts and recovers', async () => {
    vi.useFakeTimers();
    const generatedImagesDir = mkdtempSync(join(tmpdir(), 'psfn-image-comfy-mime-'));
    tempDirs.push(generatedImagesDir);
    let submitCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://comfy.example.test/prompt') {
        submitCount += 1;
        return jsonResponse({ prompt_id: `comfy-mime-${submitCount}` });
      }
      if (url.startsWith('https://comfy.example.test/history/comfy-mime-')) {
        const promptId = url.split('/').at(-1)!;
        return jsonResponse({
          [promptId]: {
            status: { status_str: 'success', completed: true },
            outputs: {
              image: { images: [{ filename: `${promptId}.png`, type: 'output' }] },
            },
          },
        });
      }
      if (url.includes('filename=comfy-mime-1.png')) {
        return new Response('<svg/>', {
          status: 200,
          headers: { 'content-type': 'image/svg+xml' },
        });
      }
      if (url.includes('filename=comfy-mime-2.png')) {
        return binaryResponse(Uint8Array.from([1, 2, 3]));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const service = new ImageService(
      {
        comfyUiBaseUrl: 'https://comfy.example.test',
        webFetchDnsResolver: async () => ({ address: '93.184.216.34', family: 4 }),
        imageWorkflows: {
          comfyUi: {
            create: { workflow: { node: { class_type: 'Test', inputs: {} } } },
          },
        },
      },
      fetchMock as typeof fetch,
      { generatedImagesDir },
    );

    const invalid = service.create({ prompt: 'unsupported remote MIME', provider: 'comfyui' });
    const invalidAssertion = expect(invalid)
      .rejects.toThrow('Remote image fetch returned an unsupported image content type');
    await vi.runAllTimersAsync();
    await invalidAssertion;
    expect(readdirSync(generatedImagesDir)).toEqual([]);

    const recovery = service.create({ prompt: 'valid raster', provider: 'comfyui' });
    await vi.runAllTimersAsync();
    const recovered = await recovery;
    expect(recovered.images).toHaveLength(1);
    expect(existsSync(recovered.images[0]!.localPath!)).toBe(true);
  });

  it('blocks ComfyUI remote image downloads that resolve to private IPs before fetching', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('fetch should not be called for a blocked private IP');
    });

    const service = new ImageService(
      {
        comfyUiBaseUrl: 'https://comfy.example.test',
        imageWorkflows: {
          comfyUi: {
            edit: {
              workflow: {
                '1': {
                  class_type: 'LoadImage',
                  inputs: {
                    image: '{{input_image_1}}',
                  },
                },
              },
            },
          },
        },
        webFetchDnsResolver: vi.fn(async () => ({ address: '127.0.0.1', family: 4 })),
      },
      fetchMock as typeof fetch,
    );

    await expect(service.edit({
      provider: 'comfyui',
      prompt: 'turn the chair blue',
      imageUrls: ['https://example.test/input.png'],
    })).rejects.toThrow('Remote fetch blocked by policy');

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('blocks ComfyUI remote image redirects to private IPs', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://example.test/input.png') {
        return new Response(null, {
          status: 302,
          headers: {
            location: 'https://127.0.0.1/blocked.png',
          },
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    });

    const service = new ImageService(
      {
        comfyUiBaseUrl: 'https://comfy.example.test',
        imageWorkflows: {
          comfyUi: {
            edit: {
              workflow: {
                '1': {
                  class_type: 'LoadImage',
                  inputs: {
                    image: '{{input_image_1}}',
                  },
                },
              },
            },
          },
        },
        webFetchDnsResolver: vi.fn(async (hostname: string) => {
          if (hostname === 'example.test') {
            return { address: '93.184.216.34', family: 4 };
          }
          return { address: '127.0.0.1', family: 4 };
        }),
      },
      fetchMock as typeof fetch,
    );

    await expect(service.edit({
      provider: 'comfyui',
      prompt: 'turn the chair blue',
      imageUrls: ['https://example.test/input.png'],
    })).rejects.toThrow('Remote fetch blocked by policy');

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects oversized ComfyUI remote image downloads before buffering the body', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://example.test/input.png') {
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'content-length': '99999999',
          },
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    });

    const service = new ImageService(
      {
        comfyUiBaseUrl: 'https://comfy.example.test',
        imageWorkflows: {
          comfyUi: {
            edit: {
              workflow: {
                '1': {
                  class_type: 'LoadImage',
                  inputs: {
                    image: '{{input_image_1}}',
                  },
                },
              },
            },
          },
        },
        webFetchDnsResolver: vi.fn(async () => ({ address: '93.184.216.34', family: 4 })),
      },
      fetchMock as typeof fetch,
    );

    await expect(service.edit({
      provider: 'comfyui',
      prompt: 'turn the chair blue',
      imageUrls: ['https://example.test/input.png'],
    })).rejects.toThrow('Remote fetch body too large: exceeded 8388608 bytes');
  });

  it('rejects ComfyUI remote image downloads with non-image content types', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://example.test/input.png') {
        return new Response('<html>not an image</html>', {
          status: 200,
          headers: {
            'content-type': 'text/html',
          },
        });
      }

      throw new Error(`Unexpected fetch: ${url}`);
    });

    const service = new ImageService(
      {
        comfyUiBaseUrl: 'https://comfy.example.test',
        imageWorkflows: {
          comfyUi: {
            edit: {
              workflow: {
                '1': {
                  class_type: 'LoadImage',
                  inputs: {
                    image: '{{input_image_1}}',
                  },
                },
              },
            },
          },
        },
        webFetchDnsResolver: vi.fn(async () => ({ address: '93.184.216.34', family: 4 })),
      },
      fetchMock as typeof fetch,
    );

    await expect(service.edit({
      provider: 'comfyui',
      prompt: 'turn the chair blue',
      imageUrls: ['https://example.test/input.png'],
    })).rejects.toThrow('Remote image fetch returned a non-image content type');
  });
});
