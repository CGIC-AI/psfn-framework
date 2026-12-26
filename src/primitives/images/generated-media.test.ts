import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fromAny } from '@total-typescript/shoehorn';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  collectGeneratedImageAttachments as collectGeneratedImageAttachmentsImpl,
  mergeChargedImageDeliverableSummaries,
  readGeneratedImageSensitivityClassifications,
  summarizeChargedImageDeliverables,
  summarizePendingPaidImageDeliverables,
} from './generated-media.js';
import { resolvePersonalImagesDir } from '../../persistence/layout.js';
import { createGeneratedImageAssetPreparer } from './asset-preparation.js';
import { ImageService } from './service.js';
import type { ImageGenerationResult, ImageRuntimeConfig } from './types.js';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]);

type CollectParams = Omit<Parameters<typeof collectGeneratedImageAttachmentsImpl>[0], 'prepareAssets'> & {
  fetchImpl?: typeof fetch;
  imageRuntimeConfig?: ImageRuntimeConfig;
};

/** Exercise core collection through the real host-owned asset preparer. */
async function collectGeneratedImageAttachments(
  params: CollectParams,
): ReturnType<typeof collectGeneratedImageAttachmentsImpl> {
  const { fetchImpl, imageRuntimeConfig, ...rest } = params;
  return await collectGeneratedImageAttachmentsImpl({
    ...rest,
    prepareAssets: createGeneratedImageAssetPreparer(
      imageRuntimeConfig ?? {
        webFetchDnsResolver: async () => ({ address: '93.184.216.34', family: 4 }),
      },
      fetchImpl ?? fetch,
    ),
  });
}

describe('collectGeneratedImageAttachments', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('withholds a zero-byte contained local image before delivery', async () => {
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-local-image-zero-'));
    tempDirs.push(personalFilesDir);
    const imagesDir = resolvePersonalImagesDir(personalFilesDir);
    mkdirSync(imagesDir, { recursive: true });
    const localPath = join(imagesDir, 'empty.png');
    writeFileSync(localPath, Buffer.alloc(0));

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: [fromAny({
        role: 'toolResult',
        toolName: 'generate_image',
        content: [],
        details: {
          mediaResult: {
            provider: 'fal',
            mode: 'create',
            fallbackUsed: false,
            images: [{
              url: 'https://images.example.test/empty.png',
              contentType: 'image/png',
              fileName: 'empty.png',
              localPath,
            }],
          },
        },
      })],
      fetchImpl: vi.fn() as typeof fetch,
    });

    expect(attachments).toEqual([]);
    expect(existsSync(`${localPath}.image-meta.json`)).toBe(false);
  });

  it('fails closed without fetching or writing when no host asset preparer is wired', async () => {
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-image-no-preparer-'));
    tempDirs.push(personalFilesDir);
    const fetchImpl = vi.fn();
    vi.stubGlobal('fetch', fetchImpl);
    try {
      const attachments = await collectGeneratedImageAttachmentsImpl({
        personalFilesDir,
        prepareAssets: null,
        turnMessages: [fromAny({
          role: 'toolResult',
          toolName: 'generate_image',
          content: [],
          details: {
            mediaResult: {
              provider: 'fal',
              mode: 'create',
              fallbackUsed: false,
              images: [{ url: 'https://images.example.test/one.png', contentType: 'image/png' }],
            },
          },
        })],
      });

      expect(attachments).toEqual([]);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(existsSync(resolvePersonalImagesDir(personalFilesDir))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('attaches a stored picture as what its bytes are when the provider labelled it differently', async () => {
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-local-image-mime-'));
    tempDirs.push(personalFilesDir);
    const imagesDir = resolvePersonalImagesDir(personalFilesDir);
    mkdirSync(imagesDir, { recursive: true });
    const localPath = join(imagesDir, 'mislabeled.jpg');
    writeFileSync(localPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]));

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: [fromAny({
        role: 'toolResult',
        toolName: 'generate_image',
        content: [],
        details: {
          mediaResult: {
            provider: 'fal',
            mode: 'create',
            fallbackUsed: false,
            images: [{
              url: 'https://images.example.test/mislabeled.jpg',
              contentType: 'image/jpeg',
              fileName: 'mislabeled.jpg',
              localPath,
            }],
          },
        },
      })],
      fetchImpl: vi.fn() as typeof fetch,
    });

    expect(attachments).toMatchObject([{ contentType: 'image/png', name: 'mislabeled.jpg' }]);
    expect(readFileSync(attachments[0]!.localPath!)).toEqual(PNG_BYTES);
  });

  it('withholds a file that is no image, whatever its label says', async () => {
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-local-image-none-'));
    tempDirs.push(personalFilesDir);
    const imagesDir = resolvePersonalImagesDir(personalFilesDir);
    mkdirSync(imagesDir, { recursive: true });
    const localPath = join(imagesDir, 'page.jpg');
    writeFileSync(localPath, '<html></html>');
    const images = [{
      url: 'https://images.example.test/page.jpg', contentType: 'image/jpeg', fileName: 'page.jpg', localPath,
    }];

    expect(await collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: [fromAny({
        role: 'toolResult', toolName: 'selfie_create', content: [],
        details: { imageResult: { provider: 'fal', mode: 'edit', fallbackUsed: false, images } },
      })],
      fetchImpl: vi.fn() as typeof fetch,
    })).toEqual([]);
    expect(existsSync(`${localPath}.image-meta.json`)).toBe(false);
  });

  it('withholds missing and escaping local image paths', async () => {
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-local-image-containment-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'psfn-local-image-outside-'));
    tempDirs.push(personalFilesDir, outsideDir);
    const imagesDir = resolvePersonalImagesDir(personalFilesDir);
    mkdirSync(imagesDir, { recursive: true });
    const outsidePath = join(outsideDir, 'outside.png');
    writeFileSync(outsidePath, PNG_BYTES);

    for (const localPath of [join(imagesDir, 'missing.png'), outsidePath]) {
      const attachments = await collectGeneratedImageAttachments({
        personalFilesDir,
        turnMessages: [fromAny({
          role: 'toolResult',
          toolName: 'generate_image',
          content: [],
          details: {
            mediaResult: {
              provider: 'fal',
              mode: 'create',
              fallbackUsed: false,
              images: [{
                url: 'https://images.example.test/untrusted-local.png',
                contentType: 'image/png',
                localPath,
              }],
            },
          },
        })],
        fetchImpl: vi.fn() as typeof fetch,
      });
      expect(attachments).toEqual([]);
    }

    expect(readFileSync(outsidePath)).toEqual(PNG_BYTES);
    expect(readdirSync(imagesDir)).toEqual([]);
  });

  it('withholds a contained local path that aliases another inode name', async () => {
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-local-image-hardlink-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'psfn-local-image-hardlink-source-'));
    tempDirs.push(personalFilesDir, outsideDir);
    const imagesDir = resolvePersonalImagesDir(personalFilesDir);
    mkdirSync(imagesDir, { recursive: true });
    const outsidePath = join(outsideDir, 'outside.png');
    const aliasPath = join(imagesDir, 'alias.png');
    writeFileSync(outsidePath, PNG_BYTES);
    linkSync(outsidePath, aliasPath);

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: [fromAny({
        role: 'toolResult',
        toolName: 'generate_image',
        content: [],
        details: {
          mediaResult: {
            provider: 'fal',
            mode: 'create',
            fallbackUsed: false,
            images: [{
              url: 'https://images.example.test/alias.png',
              contentType: 'image/png',
              localPath: aliasPath,
            }],
          },
        },
      })],
      fetchImpl: vi.fn() as typeof fetch,
    });

    expect(attachments).toEqual([]);
    expect(readFileSync(outsidePath)).toEqual(PNG_BYTES);
    expect(existsSync(`${aliasPath}.image-meta.json`)).toBe(false);
  });

  it('rolls back every recovered image when a later metadata sidecar cannot be staged', async () => {
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-recovered-image-rollback-'));
    tempDirs.push(personalFilesDir);
    const imagesRoot = resolvePersonalImagesDir(personalFilesDir);

    await expect(collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: [fromAny({
        role: 'toolResult',
        toolName: 'generate_image',
        content: [],
        details: {
          mediaResult: {
            provider: 'fal',
            mode: 'create',
            fallbackUsed: false,
            images: [
              {
                url: 'https://images.example.test/first.png',
                contentType: 'image/png',
                fileName: 'first.png',
              },
              {
                url: 'https://images.example.test/second.png',
                contentType: 'image/png',
                fileName: `${'z'.repeat(235)}.png`,
              },
            ],
          },
        },
      })],
      fetchImpl: vi.fn(async () => new Response(PNG_BYTES, {
        headers: { 'content-type': 'image/png' },
      })) as typeof fetch,
    })).rejects.toMatchObject({ code: 'ENAMETOOLONG' });

    expect(readdirSync(imagesRoot, { recursive: true })).toEqual([]);
  });

  it('persists generated image tool results into companion storage', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-generated-media-'));
    tempDirs.push(companionDataDir);

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir: companionDataDir,
      galleryContext: {
        channelId: 'discord:gallery',
        channelType: 'discord',
        turnId: 'turn-gallery-1',
        requestId: 'turn-request-1',
        sourceMessageId: 'message-gallery-1',
        userSessionEntryId: 42,
        sensitivitySources: [
          { ref: 'turn:turn-gallery-1', sensitivity: 'personal' },
          { ref: 'memory:private-relationship', sensitivity: 'intimate' },
        ],
      },
      turnMessages: [
        fromAny({
          role: 'toolResult',
          toolName: 'selfie_create',
          toolCallId: 'call-gallery-1',
          content: [{
            type: 'text',
            text: JSON.stringify({
              provider: 'fal',
              mode: 'create',
              requestId: 'req-123',
              fallbackUsed: false,
              images: [
                {
                  url: 'https://images.example.test/purr.png',
                  contentType: 'image/png',
                  fileName: 'purr.png',
                },
              ],
            }),
          }],
        }),
      ],
      fetchImpl: async () => (
        new Response(Buffer.from('png-bytes'), {
          status: 200,
          headers: {
            'content-type': 'image/png',
          },
        })
      ) as Response,
    });

    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.url).toBe('https://images.example.test/purr.png');
    expect(attachments[0]?.contentType).toBe('image/png');
    expect(attachments[0]?.name).toBe('purr.png');
    expect(attachments[0]?.localPath).toBeTruthy();
    expect(attachments[0]?.localPath?.startsWith(`${resolvePersonalImagesDir(companionDataDir)}/`)).toBe(true);
    expect(existsSync(attachments[0]!.localPath!)).toBe(true);
    expect(readFileSync(attachments[0]!.localPath!)).toEqual(Buffer.from('png-bytes'));
    const metadata = JSON.parse(readFileSync(`${attachments[0]!.localPath!}.image-meta.json`, 'utf-8')) as {
      sourceToolName: string;
      toolCallId: string;
      requestId: string;
      originalUrl: string;
      conversation: {
        channelId: string;
        turnId: string;
        userSessionEntryId: number;
      };
      artifactRefs: Array<{ kind: string; url: string; localPath: string }>;
      sensitivityClassification: {
        sensitivity: string;
        basis: string;
        sources: Array<{ ref: string; sensitivity: string }>;
      };
    };
    expect(metadata).toMatchObject({
      sourceToolName: 'selfie_create',
      toolCallId: 'call-gallery-1',
      requestId: 'req-123',
      originalUrl: 'https://images.example.test/purr.png',
      conversation: {
        channelId: 'discord:gallery',
        turnId: 'turn-gallery-1',
        userSessionEntryId: 42,
      },
    });
    expect(metadata.artifactRefs).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'shared_image',
        url: 'https://images.example.test/purr.png',
        localPath: attachments[0]!.localPath,
      }),
    ]));
    expect(metadata.sensitivityClassification).toMatchObject({
      sensitivity: 'intimate',
      basis: 'max_input_sensitivity',
      sources: expect.arrayContaining([
        { ref: 'memory:private-relationship', sensitivity: 'intimate' },
        { ref: 'turn:turn-gallery-1', sensitivity: 'personal' },
      ]),
    });
  });

  it('does not fetch or persist a provider-supplied private-network attachment URL', async () => {
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-private-generated-media-'));
    tempDirs.push(personalFilesDir);
    let privateAssetFetches = 0;

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: [fromAny({
        role: 'toolResult',
        toolName: 'generate_image',
        content: [],
        details: {
          mediaResult: {
            provider: 'fal',
            mode: 'create',
            fallbackUsed: false,
            images: [{
              url: 'https://169.254.169.254/latest/meta-data/role.png',
              contentType: 'image/png',
              fileName: 'role.png',
            }],
          },
        },
      })],
      fetchImpl: async () => {
        privateAssetFetches += 1;
        return new Response(Buffer.from('metadata'), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      },
    });

    expect(privateAssetFetches).toBe(0);
    expect(attachments).toEqual([]);
  });

  it('ignores an over-limit recovered provider result before attachment fan-out', async () => {
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-over-limit-generated-media-'));
    tempDirs.push(personalFilesDir);
    const fetchImpl = vi.fn(async () => new Response(Buffer.from('png-bytes'), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    }));

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: [fromAny({
        role: 'toolResult',
        toolName: 'generate_image',
        content: [],
        details: {
          mediaResult: {
            provider: 'fal',
            mode: 'create',
            fallbackUsed: false,
            images: Array.from({ length: 5 }, (_value, index) => ({
              url: `https://images.example.test/many-${index}.png`,
              contentType: 'image/png',
              fileName: `many-${index}.png`,
            })),
          },
        },
      })],
      fetchImpl: fetchImpl as typeof fetch,
    });

    expect(attachments).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();

    const recoveredAttachments = await collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: [],
      paidDeliverables: [{
        surface: 'paidImageGeneration',
        toolName: 'generate_image',
        artifactKind: 'image',
        provider: 'fal',
        artifacts: Array.from({ length: 5 }, (_value, index) => ({
          url: `https://images.example.test/recovered-many-${index}.png`,
          contentType: 'image/png',
          fileName: `recovered-many-${index}.png`,
        })),
      }],
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(recoveredAttachments).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not re-emit invalid recovered assets and later accepts a raster asset', async () => {
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-invalid-recovered-media-'));
    tempDirs.push(personalFilesDir);
    const fetchImpl = vi.fn();

    const transcriptAttachments = await collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: [fromAny({
        role: 'toolResult',
        toolName: 'generate_image',
        content: [],
        details: {
          mediaResult: {
            provider: 'comfyui_mcp',
            mode: 'create',
            fallbackUsed: false,
            images: [{
              url: 'data:text/html;base64,PGh0bWw+',
              contentType: 'image/png',
              fileName: 'mislabeled.png',
            }],
          },
        },
      })],
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(transcriptAttachments).toEqual([]);

    const pendingAttachments = await collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: [],
      paidDeliverables: [{
        surface: 'paidImageGeneration',
        toolName: 'generate_image',
        artifactKind: 'image',
        provider: 'fal',
        artifacts: [{
          url: 'data:image/svg+xml;base64,PHN2Zy8+',
          contentType: 'image/svg+xml',
          fileName: 'vector.svg',
        }],
      }],
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(pendingAttachments).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();

    const recovered = await collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: [fromAny({
        role: 'toolResult',
        toolName: 'generate_image',
        content: [],
        details: {
          mediaResult: {
            provider: 'comfyui_mcp',
            mode: 'create',
            fallbackUsed: false,
            images: [{
              url: 'data:image/png;base64,AQID',
              contentType: 'image/png',
              fileName: 'recovered.png',
            }],
          },
        },
      })],
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(recovered).toHaveLength(1);
    expect(existsSync(recovered[0]!.localPath!)).toBe(true);
  });

  it('withholds a recovered remote MIME mismatch before storage and recovers with prepared bytes', async () => {
    const personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-recovered-remote-mime-'));
    tempDirs.push(personalFilesDir);
    let responseCount = 0;
    const fetchImpl = vi.fn(async () => {
      responseCount += 1;
      return responseCount === 1
        ? new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } })
        : new Response(Buffer.from('recovered-png'), { headers: { 'content-type': 'image/png' } });
    });
    const turnMessages = (url: string) => [fromAny({
      role: 'toolResult',
      toolName: 'generate_image',
      content: [],
      details: {
        mediaResult: {
          provider: 'comfyui_mcp',
          mode: 'create',
          fallbackUsed: false,
          images: [{ url, contentType: 'image/png', fileName: 'recovered.png' }],
        },
      },
    })];

    await expect(collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: turnMessages('https://images.example.test/unsafe.png'),
      fetchImpl: fetchImpl as typeof fetch,
    })).resolves.toEqual([]);
    expect(existsSync(resolvePersonalImagesDir(personalFilesDir))).toBe(false);

    const recovered = await collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: turnMessages('https://images.example.test/safe.png'),
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(readFileSync(recovered[0]!.localPath!)).toEqual(Buffer.from('recovered-png'));
  });

  it('attaches generate_image results from structured tool details', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-generated-media-'));
    tempDirs.push(companionDataDir);

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir: companionDataDir,
      turnMessages: [
        fromAny({
          role: 'toolResult',
          toolName: 'generate_image',
          content: [{ type: 'text', text: 'not-json' }],
          details: {
            mediaResult: {
              provider: 'fal',
              mode: 'create',
              requestId: 'req-456',
              fallbackUsed: false,
              images: [
                {
                  url: 'https://images.example.test/purr-2.png',
                  contentType: 'image/png',
                  fileName: 'purr-2.png',
                },
              ],
            },
          },
        }),
      ],
      fetchImpl: async () => (
        new Response(Buffer.from('png-two'), {
          status: 200,
          headers: {
            'content-type': 'image/png',
          },
        })
      ) as Response,
    });

    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.url).toBe('https://images.example.test/purr-2.png');
    expect(attachments[0]?.name).toBe('purr-2.png');
    expect(readFileSync(attachments[0]!.localPath!)).toEqual(Buffer.from('png-two'));
  });

  it('rejects recovered image results with an unknown provider', async () => {
    let fetchCalled = false;
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-generated-media-unknown-provider-'));
    tempDirs.push(companionDataDir);
    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir: companionDataDir,
      turnMessages: [
        fromAny({
          role: 'toolResult',
          toolName: 'generate_image',
          content: [{
            type: 'text',
            text: JSON.stringify({
              provider: 'unknown-provider',
              mode: 'create',
              fallbackUsed: false,
              images: [{ url: 'https://images.example.test/unknown.png' }],
            }),
          }],
        }),
      ],
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response();
      },
    });

    expect(attachments).toEqual([]);
    expect(fetchCalled).toBe(false);
  });

  it('persists the embodiment-consistency descriptor from the vision review onto the gallery sidecar', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-generated-media-'));
    tempDirs.push(companionDataDir);

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir: companionDataDir,
      turnMessages: [
        fromAny({
          role: 'toolResult',
          toolName: 'selfie_create',
          content: [{ type: 'text', text: 'not-json' }],
          details: {
            mediaResult: {
              provider: 'fal',
              mode: 'create',
              requestId: 'req-embodiment',
              fallbackUsed: false,
              images: [
                { url: 'https://images.example.test/selfie.png', contentType: 'image/png', fileName: 'selfie.png' },
              ],
            },
            visionReview: {
              question: 'review',
              summary: 'Looks like her. EMBODIMENT: same_me — same eyes.',
              model: 'vision-model',
              imageCount: 1,
              embodiment: {
                verdict: 'same_me',
                framing: 'This still reads as me.',
                note: 'same eyes',
                referenceId: 'ref-1',
                referenceDescription: 'default selfie',
              },
            },
          },
        }),
      ],
      fetchImpl: async () => (
        new Response(Buffer.from('png-embodiment'), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })
      ) as Response,
    });

    expect(attachments).toHaveLength(1);
    const metadata = JSON.parse(readFileSync(`${attachments[0]!.localPath!}.image-meta.json`, 'utf-8')) as {
      embodiment?: { verdict: string; framing: string; note: string; referenceId: string; reviewedAt?: string };
    };
    expect(metadata.embodiment).toMatchObject({
      verdict: 'same_me',
      framing: 'This still reads as me.',
      note: 'same eyes',
      referenceId: 'ref-1',
    });
    expect(typeof metadata.embodiment?.reviewedAt).toBe('string');
  });

  it('still attaches legacy media turn-record results (retired name)', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-generated-media-'));
    tempDirs.push(companionDataDir);

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir: companionDataDir,
      turnMessages: [
        fromAny({
          role: 'toolResult',
          toolName: 'media',
          content: [{ type: 'text', text: 'not-json' }],
          details: {
            mediaResult: {
              provider: 'fal',
              mode: 'edit',
              requestId: 'req-789',
              fallbackUsed: false,
              images: [
                {
                  url: 'https://images.example.test/purr-3.png',
                  contentType: 'image/png',
                  fileName: 'purr-3.png',
                },
              ],
            },
          },
        }),
      ],
      fetchImpl: async () => (
        new Response(Buffer.from('png-three'), {
          status: 200,
          headers: {
            'content-type': 'image/png',
          },
        })
      ) as Response,
    });

    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.url).toBe('https://images.example.test/purr-3.png');
    expect(attachments[0]?.name).toBe('purr-3.png');
    expect(readFileSync(attachments[0]!.localPath!)).toEqual(Buffer.from('png-three'));
  });

  it('never turns a stored picture into text', async () => {
    const personalDir = mkdtempSync(join(tmpdir(), 'psfn-personal-images-'));
    tempDirs.push(personalDir);
    const localPath = join(resolvePersonalImagesDir(personalDir), 'lighthouse.png');
    mkdirSync(resolvePersonalImagesDir(personalDir), { recursive: true });
    writeFileSync(localPath, PNG_BYTES);

    const from = vi.spyOn(Buffer, 'from');
    const toString = vi.spyOn(Buffer.prototype, 'toString');
    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir: personalDir,
      turnMessages: [fromAny({
        role: 'toolResult',
        toolName: 'generate_image',
        content: [],
        details: {
          imageResult: {
            provider: 'fal', mode: 'create', images: [{ url: `file://${localPath}`, contentType: 'image/png', localPath }],
          },
        },
      })],
    });
    const base64 = [...from.mock.calls, ...toString.mock.calls].filter(call => (call as unknown[]).includes('base64'));
    from.mockRestore();
    toString.mockRestore();
    expect(attachments).toHaveLength(1);
    expect(base64).toEqual([]);
  });

  it('snapshots existing local image bytes instead of downloading them again', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-generated-media-'));
    const personalDir = mkdtempSync(join(tmpdir(), 'psfn-personal-images-'));
    tempDirs.push(companionDataDir, personalDir);
    const localPath = join(resolvePersonalImagesDir(personalDir), 'purr-existing.png');
    mkdirSync(resolvePersonalImagesDir(personalDir), { recursive: true });
    writeFileSync(localPath, PNG_BYTES);

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir: personalDir,
      turnMessages: [
        fromAny({
          role: 'toolResult',
          toolName: 'media',
          content: [{
            type: 'text',
            text: JSON.stringify({
              provider: 'fal',
              mode: 'create',
              images: [
                {
                  url: 'https://images.example.test/purr-existing.png',
                  contentType: 'image/png',
                  fileName: 'purr-existing.png',
                  localPath,
                },
              ],
            }),
          }],
        }),
      ],
      fetchImpl: async () => {
        throw new Error('fetch should not be called for existing local image paths');
      },
    });

    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      url: 'https://images.example.test/purr-existing.png',
      contentType: 'image/png',
      name: 'purr-existing.png',
    });
    expect(attachments[0]!.localPath).not.toBe(localPath);
    expect(readFileSync(attachments[0]!.localPath!)).toEqual(PNG_BYTES);
    expect(existsSync(resolvePersonalImagesDir(companionDataDir))).toBe(false);
  });

  it('withholds a symlink alias instead of delivering through a mutable path', async () => {
    const personalDir = mkdtempSync(join(tmpdir(), 'psfn-personal-images-'));
    tempDirs.push(personalDir);
    const imagesDir = resolvePersonalImagesDir(personalDir);
    mkdirSync(imagesDir, { recursive: true });
    const canonicalPath = join(imagesDir, 'canonical.png');
    const aliasPath = join(imagesDir, 'alias.png');
    writeFileSync(canonicalPath, PNG_BYTES);
    symlinkSync(canonicalPath, aliasPath);

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir: personalDir,
      turnMessages: [fromAny({
        role: 'toolResult',
        toolName: 'media',
        content: [{
          type: 'text',
          text: JSON.stringify({
            provider: 'fal',
            mode: 'create',
            images: [{
              url: 'https://images.example.test/alias.png',
              contentType: 'image/png',
              localPath: aliasPath,
            }],
          }),
        }],
      })],
      fetchImpl: async () => {
        throw new Error('fetch should not be called for existing local image paths');
      },
    });

    expect(attachments).toEqual([]);
    expect(existsSync(`${canonicalPath}.image-meta.json`)).toBe(false);
  });

  it('withholds a local image when its symlink target mutates during preparation', async () => {
    const personalDir = mkdtempSync(join(tmpdir(), 'psfn-personal-symlink-race-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'psfn-outside-symlink-race-'));
    tempDirs.push(personalDir, outsideDir);
    const imagesDir = resolvePersonalImagesDir(personalDir);
    mkdirSync(imagesDir, { recursive: true });
    const insidePath = join(imagesDir, 'inside.png');
    const outsidePath = join(outsideDir, 'outside.png');
    const aliasPath = join(imagesDir, 'changing.png');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    writeFileSync(insidePath, pngBytes);
    writeFileSync(outsidePath, pngBytes);
    symlinkSync(insidePath, aliasPath);

    const pending = collectGeneratedImageAttachments({
      personalFilesDir: personalDir,
      turnMessages: [fromAny({
        role: 'toolResult',
        toolName: 'generate_image',
        content: [],
        details: {
          mediaResult: {
            provider: 'fal',
            mode: 'create',
            fallbackUsed: false,
            images: [{
              url: 'https://images.example.test/changing.png',
              contentType: 'image/png',
              localPath: aliasPath,
            }],
          },
        },
      })],
      fetchImpl: vi.fn() as typeof fetch,
    });
    rmSync(aliasPath);
    symlinkSync(outsidePath, aliasPath);

    await expect(pending).resolves.toEqual([]);
    expect(existsSync(`${insidePath}.image-meta.json`)).toBe(false);
    expect(existsSync(`${outsidePath}.image-meta.json`)).toBe(false);
  });

  it('recovers paid image attachments from tracked deliverables when turn messages miss the tool result', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-generated-media-'));
    const personalDir = mkdtempSync(join(tmpdir(), 'psfn-personal-images-'));
    tempDirs.push(companionDataDir, personalDir);
    const localPath = join(resolvePersonalImagesDir(personalDir), 'missed-transcript.jpg');
    mkdirSync(resolvePersonalImagesDir(personalDir), { recursive: true });
    writeFileSync(localPath, JPEG_BYTES);

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir: personalDir,
      turnMessages: [],
      paidDeliverables: [{
        surface: 'paidImageGeneration',
        toolName: 'selfie_create',
        toolCallId: 'call-missed-transcript',
        identifier: 'req-missed-transcript',
        artifactCount: 1,
        artifactKind: 'image',
        provider: 'fal',
        mode: 'edit',
        model: 'xai/grok-imagine-image/quality/edit',
        artifacts: [{
          url: 'https://images.example.test/missed-transcript.jpg',
          contentType: 'image/jpeg',
          fileName: 'missed-transcript.jpg',
          localPath,
        }],
      }],
      galleryContext: {
        channelId: 'discord:gallery',
        channelType: 'discord',
        turnId: 'turn-missed-transcript',
        requestId: 'request-missed-transcript',
        sourceMessageId: 'message-missed-transcript',
      },
      fetchImpl: async () => {
        throw new Error('fetch should not be called for tracked local image artifacts');
      },
    });

    expect(attachments).toMatchObject([{
      url: 'https://images.example.test/missed-transcript.jpg',
      contentType: 'image/jpeg',
      name: 'missed-transcript.jpg',
    }]);
    expect(attachments[0]!.localPath).not.toBe(localPath);
    expect(readFileSync(attachments[0]!.localPath!)).toEqual(JPEG_BYTES);
    const metadata = JSON.parse(readFileSync(`${attachments[0]!.localPath!}.image-meta.json`, 'utf-8')) as {
      toolCallId: string;
      requestId: string;
      conversation: { requestId: string; turnId: string };
    };
    expect(metadata).toMatchObject({
      toolCallId: 'call-missed-transcript',
      requestId: 'req-missed-transcript',
      conversation: {
        requestId: 'request-missed-transcript',
        turnId: 'turn-missed-transcript',
      },
    });
  });

  it('dedupes tracked paid deliverables that are already present in turn messages', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-generated-media-'));
    tempDirs.push(companionDataDir);

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir: companionDataDir,
      turnMessages: [
        fromAny({
          role: 'toolResult',
          toolName: 'selfie_create',
          toolCallId: 'call-dedupe',
          details: {
            imageResult: {
              provider: 'fal',
              mode: 'edit',
              requestId: 'req-dedupe',
              fallbackUsed: false,
              images: [{
                url: 'https://images.example.test/dedupe.jpg',
                contentType: 'image/jpeg',
                fileName: 'dedupe.jpg',
              }],
            },
          },
          content: [],
        }),
      ],
      paidDeliverables: [{
        surface: 'paidImageGeneration',
        toolName: 'selfie_create',
        toolCallId: 'call-dedupe',
        identifier: 'req-dedupe',
        artifactCount: 1,
        artifactKind: 'image',
        provider: 'fal',
        mode: 'edit',
        artifacts: [{
          url: 'https://images.example.test/dedupe.jpg',
          contentType: 'image/jpeg',
          fileName: 'dedupe.jpg',
        }],
      }],
      fetchImpl: async () => (
        new Response(Buffer.from('jpg-dedupe'), {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        })
      ) as Response,
    });

    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.name).toBe('dedupe.jpg');
    expect(readFileSync(attachments[0]!.localPath!)).toEqual(Buffer.from('jpg-dedupe'));
  });

  it('delivers only the image fileName referenced by the final reply after quality re-rolls', async () => {
    const personalDir = mkdtempSync(join(tmpdir(), 'psfn-personal-images-'));
    tempDirs.push(personalDir);
    const imagesDir = resolvePersonalImagesDir(personalDir);
    mkdirSync(imagesDir, { recursive: true });
    const localPaths = Array.from({ length: 4 }, (_, index) => {
      const localPath = join(imagesDir, `selfie-${index + 1}.png`);
      writeFileSync(localPath, Buffer.concat([PNG_BYTES, Buffer.from([index + 1])]));
      return localPath;
    });

    const turnMessages = localPaths.flatMap((localPath, index) => (fromAny([
      {
        role: 'assistant',
        content: [{
          type: 'toolCall',
          id: `call-selfie-${index + 1}`,
          name: 'selfie_create',
          arguments: { prompt: `quality attempt ${index + 1}` },
        }],
      },
      {
        role: 'toolResult',
        toolName: 'selfie_create',
        toolCallId: `call-selfie-${index + 1}`,
        content: [],
        details: {
          imageResult: {
            provider: 'fal',
            mode: 'edit',
            requestId: `req-selfie-${index + 1}`,
            fallbackUsed: false,
            images: [{
              url: `https://images.example.test/selfie-${index + 1}.png`,
              contentType: 'image/png',
              fileName: `selfie-${index + 1}.png`,
              localPath,
            }],
          },
        },
      },
    ])));
    turnMessages.push(fromAny({
      role: 'assistant',
      content: [{ type: 'text', text: 'The fourth one finally feels right — selfie-4.png 💜' }],
    }));

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir: personalDir,
      turnMessages: fromAny(turnMessages),
      fetchImpl: async () => {
        throw new Error('fetch should not be called for existing local image paths');
      },
    });

    expect(attachments).toMatchObject([{
      url: 'https://images.example.test/selfie-4.png',
      contentType: 'image/png',
      name: 'selfie-4.png',
    }]);
    expect(attachments[0]!.localPath).not.toBe(localPaths[3]);
    expect(readFileSync(attachments[0]!.localPath!)).toEqual(Buffer.concat([PNG_BYTES, Buffer.from([4])]));
    expect(localPaths.every(existsSync)).toBe(true);
  });

  it('preserves paid-deliverable chronology when an older result is missing from the transcript', async () => {
    const personalDir = mkdtempSync(join(tmpdir(), 'psfn-personal-images-'));
    tempDirs.push(personalDir);

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir: personalDir,
      turnMessages: [
        fromAny({
          role: 'toolResult',
          toolName: 'selfie_create',
          toolCallId: 'call-newer',
          content: [],
          details: {
            imageResult: {
              provider: 'fal',
              mode: 'edit',
              requestId: 'req-newer',
              fallbackUsed: false,
              images: [{
                url: 'https://images.example.test/newer-final.png',
                contentType: 'image/png',
                fileName: 'newer-final.png',
              }],
            },
          },
        }),
        fromAny({
          role: 'assistant',
          content: [{ type: 'text', text: 'This one feels right.' }],
        }),
      ],
      paidDeliverables: [
        {
          surface: 'paidImageGeneration',
          toolName: 'selfie_create',
          toolCallId: 'call-older',
          identifier: 'req-older',
          artifactKind: 'image',
          artifacts: [{
            url: 'https://images.example.test/older-draft.png',
            contentType: 'image/png',
            fileName: 'older-draft.png',
          }],
        },
        {
          surface: 'paidImageGeneration',
          toolName: 'selfie_create',
          toolCallId: 'call-newer',
          identifier: 'req-newer',
          artifactKind: 'image',
          artifacts: [{
            url: 'https://images.example.test/newer-final.png',
            contentType: 'image/png',
            fileName: 'newer-final.png',
          }],
        },
      ],
      fetchImpl: async (url) => (
        new Response(Buffer.from(String(url)), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })
      ) as Response,
    });

    expect(attachments).toHaveLength(1);
    expect(attachments[0]?.name).toBe('newer-final.png');
    expect(attachments[0]?.url).toBe('https://images.example.test/newer-final.png');
  });

  it('ignores non-image tool results and malformed payloads', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-generated-media-'));
    tempDirs.push(companionDataDir);

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir: companionDataDir,
      turnMessages: [
        fromAny({
          role: 'toolResult',
          toolName: 'shell_exec',
          content: [{ type: 'text', text: '{"ok":true}' }],
        }),
        fromAny({
          role: 'toolResult',
          toolName: 'media',
          content: [{ type: 'text', text: 'not json' }],
        }),
      ],
    });

    expect(attachments).toEqual([]);
  });
});

describe('a picture that the gateway has already stored', () => {
  let personalFilesDir: string;

  beforeEach(() => {
    personalFilesDir = mkdtempSync(join(tmpdir(), 'psfn-stored-picture-'));
  });

  afterEach(() => {
    rmSync(personalFilesDir, { recursive: true, force: true });
  });

  /** Stored and described by the gateway's own code, as its answer to the agent. */
  async function storedByTheGateway(requestId: string): Promise<ImageGenerationResult> {
    const service = new ImageService({ imageProvider: 'comfyui_mcp' }, vi.fn() as typeof fetch, {
      personalFilesDir,
      mcpInvoker: async () => ({
        serverId: 'comfyui',
        toolName: 'generate_image',
        isError: false,
        withheld: false,
        effectiveText: JSON.stringify({
          structuredContent: {
            request_id: requestId,
            images: [{
              url: `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
              content_type: 'image/png',
              file_name: `${requestId}.png`,
            }],
          },
        }),
      }),
    });
    return await service.create({
      prompt: 'a lighthouse at dusk',
      sourceToolName: 'generate_image',
      referenceImageIds: ['reference-1'],
    });
  }

  const toolResult = (result: unknown, toolCallId: string) => fromAny<never, unknown>({
    role: 'toolResult',
    toolName: 'generate_image',
    toolCallId,
    content: [],
    details: { mediaResult: result },
  });
  const descriptionOf = (path: string) => `${path}.image-meta.json`;
  const described = (path: string) => JSON.parse(readFileSync(descriptionOf(path), 'utf-8')) as Record<string, unknown>;
  const storedFiles = () => readdirSync(personalFilesDir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
    .sort();
  const galleryContext = {
    channelId: 'discord:harbour',
    channelType: 'discord',
    turnId: 'turn-lighthouse',
    requestId: 'request-lighthouse',
    sourceMessageId: 'message-lighthouse',
    sensitivitySources: [],
  };

  it('completes the description beside it and stores nothing a second time', async () => {
    const result = await storedByTheGateway('lighthouse');
    const stored = result.images[0]!.localPath!;
    const fromTheGateway = described(stored);
    const before = statSync(stored);

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: [toolResult(result, 'call-lighthouse')],
      galleryContext,
    });

    expect(attachments).toEqual([
      { url: result.images[0]!.url, contentType: 'image/png', name: 'lighthouse.png', localPath: stored },
    ]);
    expect(storedFiles()).toEqual([stored, descriptionOf(stored)]);
    const { ino, size, mtimeMs, ctimeMs } = statSync(stored);
    expect({ ino, size, mtimeMs, ctimeMs }).toEqual({
      ino: before.ino, size: before.size, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs,
    });
    const { sensitivitySources: _sources, ...conversation } = galleryContext;
    expect(fromTheGateway).toMatchObject({ prompt: 'a lighthouse at dusk', referenceImageIds: ['reference-1'] });
    expect(described(stored)).toEqual({
      ...fromTheGateway,
      toolCallId: 'call-lighthouse',
      conversation,
      sensitivityClassification: expect.any(Object),
    });
    await expect(readGeneratedImageSensitivityClassifications(attachments))
      .resolves.toEqual([described(stored).sensitivityClassification]);
  });

  it('can still be completed after the agent died between the two, and is not shared before', async () => {
    const result = await storedByTheGateway('lighthouse');
    const stored = result.images[0]!.localPath!;
    await expect(readGeneratedImageSensitivityClassifications([
      { url: result.images[0]!.url, contentType: 'image/png', name: 'lighthouse.png', localPath: stored },
    ])).rejects.toThrow('missing or invalid');

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: [],
      paidDeliverables: [{
        surface: 'paidImageGeneration',
        toolName: 'generate_image',
        toolCallId: 'call-lighthouse',
        identifier: 'lighthouse',
        artifactCount: 1,
        artifactKind: 'image',
        provider: 'fal',
        mode: 'create',
        artifacts: result.images,
      }],
      galleryContext,
    });

    expect(attachments.map(({ localPath }) => localPath)).toEqual([stored]);
    expect(storedFiles()).toEqual([stored, descriptionOf(stored)]);
    await expect(readGeneratedImageSensitivityClassifications(attachments)).resolves.toHaveLength(1);
  });

  it('keeps what somebody wrote into the description in the meantime', async () => {
    const result = await storedByTheGateway('lighthouse');
    const stored = result.images[0]!.localPath!;
    const marks = { favorite: true, tags: ['harbour'], updatedAt: '2026-12-25T10:00:00.000Z' };
    writeFileSync(descriptionOf(stored), JSON.stringify({ ...described(stored), ...marks }));

    await collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: [toolResult(result, 'call-lighthouse')],
      galleryContext,
    });

    expect(described(stored)).toMatchObject({ ...marks, prompt: 'a lighthouse at dusk', toolCallId: 'call-lighthouse' });
  });

  it.each<[string, (description: string) => void]>([
    ['there is no description', description => rmSync(description)],
    ['the description cannot be read', description => writeFileSync(description, '{"schemaVersion": 1,')],
    ['the description is not one', description => writeFileSync(description, '[]')],
    ['the description is of a later kind', description => writeFileSync(description, '{"schemaVersion": 2}')],
    ['the description has a second name', description => linkSync(description, join(personalFilesDir, 'second-name'))],
    ['an earlier turn has already completed it', description => writeFileSync(description, JSON.stringify({
      schemaVersion: 1, sensitivityClassification: { sensitivity: 'intimate' },
    }))],
  ])('leaves it alone and keeps a copy of its own when %s', async (_reason, change) => {
    const result = await storedByTheGateway('lighthouse');
    const stored = result.images[0]!.localPath!;
    change(descriptionOf(stored));
    const left = existsSync(descriptionOf(stored)) ? readFileSync(descriptionOf(stored), 'utf-8') : null;

    const [attachment] = await collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: [toolResult(result, 'call-lighthouse')],
      galleryContext,
    });

    expect(attachment!.localPath).not.toBe(stored);
    expect(readFileSync(attachment!.localPath!)).toEqual(PNG_BYTES);
    expect(described(attachment!.localPath!)).toMatchObject({
      toolCallId: 'call-lighthouse', sensitivityClassification: expect.any(Object),
    });
    expect(existsSync(descriptionOf(stored)) ? readFileSync(descriptionOf(stored), 'utf-8') : null).toBe(left);
  });

  it.skipIf(process.getuid?.() === 0)('keeps a copy of its own when it may only read what the gateway wrote', async () => {
    const result = await storedByTheGateway('lighthouse');
    const stored = result.images[0]!.localPath!;
    chmodSync(dirname(stored), 0o500);
    try {
      const [attachment] = await collectGeneratedImageAttachments({
        personalFilesDir,
        turnMessages: [toolResult(result, 'call-lighthouse')],
        galleryContext,
      });

      expect(attachment!.localPath).not.toBe(stored);
      expect(described(attachment!.localPath!)).toMatchObject({ toolCallId: 'call-lighthouse' });
      expect(described(stored)).not.toHaveProperty('toolCallId');
    } finally {
      chmodSync(dirname(stored), 0o700);
    }
  });

  it('withholds it when the gateway stores on a volume the agent does not see', async () => {
    const result = await storedByTheGateway('lighthouse');
    const agentFilesDir = mkdtempSync(join(tmpdir(), 'psfn-other-volume-'));
    try {
      await expect(collectGeneratedImageAttachments({
        personalFilesDir: agentFilesDir,
        turnMessages: [toolResult(result, 'call-lighthouse')],
        galleryContext,
      })).resolves.toEqual([]);
      expect(readdirSync(agentFilesDir)).toEqual([]);
      expect(described(result.images[0]!.localPath!)).not.toHaveProperty('toolCallId');
    } finally {
      rmSync(agentFilesDir, { recursive: true, force: true });
    }
  });

  it('delivers in the order in which the pictures were made, completed and copied ones alike', async () => {
    const first = await storedByTheGateway('first');
    const second = await storedByTheGateway('second');
    const third = await storedByTheGateway('third');
    rmSync(descriptionOf(second.images[0]!.localPath!));

    const attachments = await collectGeneratedImageAttachments({
      personalFilesDir,
      turnMessages: [
        toolResult({ ...first, images: [first, second, third].flatMap(({ images }) => images) }, 'call-three'),
      ],
      galleryContext,
    });

    expect(attachments.map(({ name }) => name)).toEqual(['first.png', 'second.png', 'third.png']);
    expect(attachments[0]!.localPath).toBe(first.images[0]!.localPath);
    expect(attachments[1]!.localPath).not.toBe(second.images[0]!.localPath);
    expect(attachments[2]!.localPath).toBe(third.images[0]!.localPath);
  });
});

describe('summarizeChargedImageDeliverables', () => {
  it('summarizes paid fal image tool results', () => {
    const summaries = summarizeChargedImageDeliverables([
      fromAny({
        role: 'toolResult',
        toolName: 'selfie_create',
        toolCallId: 'call-paid-1',
        isError: false,
        details: {
          imageResult: {
            provider: 'fal',
            mode: 'create',
            requestId: 'req-paid-1',
            fallbackUsed: false,
            images: [
              { url: 'https://images.example.test/a.png', fileName: 'a.png' },
              { url: 'https://images.example.test/b.png', fileName: 'b.png' },
            ],
          },
        },
      }),
    ]);

    expect(summaries).toEqual([{
      toolName: 'selfie_create',
      toolCallId: 'call-paid-1',
      requestId: 'req-paid-1',
      imageCount: 2,
    }]);
  });

  it('summarizes tracked paid image deliverables and merges them with transcript summaries', () => {
    const pendingSummaries = summarizePendingPaidImageDeliverables([{
      surface: 'paidImageGeneration',
      toolName: 'selfie_create',
      toolCallId: 'call-tracked',
      identifier: 'req-tracked',
      artifactCount: 1,
      artifactKind: 'image',
      provider: 'fal',
      mode: 'edit',
      artifacts: [{
        url: 'https://images.example.test/tracked.jpg',
        fileName: 'tracked.jpg',
      }],
    }]);

    expect(pendingSummaries).toEqual([{
      toolName: 'selfie_create',
      toolCallId: 'call-tracked',
      requestId: 'req-tracked',
      imageCount: 1,
    }]);
    expect(mergeChargedImageDeliverableSummaries(
      [{ toolName: 'selfie_create', toolCallId: 'call-tracked', requestId: 'req-tracked', imageCount: 1 }],
      pendingSummaries,
    )).toEqual([{
      toolName: 'selfie_create',
      toolCallId: 'call-tracked',
      requestId: 'req-tracked',
      imageCount: 1,
    }]);
  });

  it('excludes free comfyui, errored, and non-image results', () => {
    const summaries = summarizeChargedImageDeliverables([
      fromAny({
        role: 'toolResult',
        toolName: 'media',
        toolCallId: 'call-free',
        isError: false,
        details: {
          mediaResult: {
            provider: 'comfyui',
            mode: 'create',
            fallbackUsed: false,
            images: [{ url: 'https://images.example.test/free.png', fileName: 'free.png' }],
          },
        },
      }),
      fromAny({
        role: 'toolResult',
        toolName: 'selfie_create',
        toolCallId: 'call-errored',
        isError: true,
        details: {
          imageResult: {
            provider: 'fal',
            mode: 'create',
            fallbackUsed: false,
            images: [{ url: 'https://images.example.test/errored.png', fileName: 'errored.png' }],
          },
        },
      }),
      fromAny({
        role: 'toolResult',
        toolName: 'scratchpad',
        toolCallId: 'call-other',
        isError: false,
        content: [{ type: 'text', text: 'unrelated' }],
      }),
    ]);

    expect(summaries).toEqual([]);
  });
});
