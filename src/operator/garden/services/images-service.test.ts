import fs, {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import { mkdir } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePersonalImagesDir } from '../../../persistence/layout.js';
import {
  listPinnedDirectory,
  writePinnedFileAtomic,
  type PinnedDirectory,
} from '../../../persistence/pinned-filesystem.js';
import { DEFAULT_REMOTE_IMAGE_MAX_BYTES } from '../../../primitives/images/inline-image.js';
import { contentOf } from '../../../shared/utils/contained-file.js';
import { openFilesBelow } from '../../../test-support/open-files.js';
import { decodeGeneratedImageCursor } from './generated-image-pages.js';
import { AdminImagesDataService } from './images-service.js';
import type {
  AdminGeneratedImageListData,
  AdminGeneratedImageListQuery,
  AdminOpenedGeneratedImage,
} from './types.js';

const tempDirs: string[] = [];

function generatedImageId(relativePath: string): string {
  return Buffer.from(JSON.stringify({ rootKind: 'personal', relativePath }), 'utf8')
    .toString('base64url');
}

async function bytesOf(image: AdminOpenedGeneratedImage | null): Promise<Buffer> {
  try {
    return Buffer.concat(await Array.fromAsync(contentOf(image!.file)));
  } finally {
    await image!.file.handle.close();
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('AdminImagesDataService', () => {
  it('does not expose hidden in-flight image attempt directories', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-images-companion-'));
    const workspacePath = mkdtempSync(join(tmpdir(), 'psfn-images-workspace-'));
    tempDirs.push(companionDataDir, workspacePath);
    const personalImagesDir = resolvePersonalImagesDir(workspacePath);
    const stagingDir = join(personalImagesDir, '.image-stage-in-flight');
    await mkdir(stagingDir, { recursive: true });
    writeFileSync(join(stagingDir, 'partial.png'), Buffer.from([137, 80, 78, 71, 1]));

    const service = new AdminImagesDataService({
      companionDataDir,
      config: fromAny({ workspacePath }),
    });

    expect((await service.listGeneratedImages()).images).toEqual([]);
  });

  it.each([
    '.image-stage-known/partial.png',
    '2026-10-23/.partial.png',
  ])('rejects a forged generated-image id with hidden path components: %s', async (relativePath) => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-images-companion-'));
    const workspacePath = mkdtempSync(join(tmpdir(), 'psfn-images-workspace-'));
    tempDirs.push(companionDataDir, workspacePath);
    const imagePath = join(resolvePersonalImagesDir(workspacePath), relativePath);
    await mkdir(join(imagePath, '..'), { recursive: true });
    writeFileSync(imagePath, Buffer.from('PARTIAL_SENTINEL'));
    const id = generatedImageId(relativePath);
    const service = new AdminImagesDataService({
      companionDataDir,
      config: fromAny({ workspacePath }),
    });

    await expect(service.openGeneratedImage(id)).resolves.toBeNull();
    await expect(service.updateGeneratedImage(id, { favorite: true }))
      .rejects.toThrow('Generated image not found');
    await expect(service.promoteGeneratedImageToReference(id, {
      promotionReason: 'must not promote an incomplete attempt',
    })).rejects.toThrow('Generated image not found');
    expect(existsSync(`${imagePath}.image-meta.json`)).toBe(false);
    expect((await service.listReferencePhotos()).references).toEqual([]);
  });

  it('lists generated images from the personal images root with metadata sidecars', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-images-companion-'));
    const workspacePath = mkdtempSync(join(tmpdir(), 'psfn-images-workspace-'));
    tempDirs.push(companionDataDir, workspacePath);
    const personalImagesDir = join(resolvePersonalImagesDir(workspacePath), '2026-05-24');
    await mkdir(personalImagesDir, { recursive: true });
    const imagePath = join(personalImagesDir, 'portrait.png');
    writeFileSync(imagePath, Buffer.from([137, 80, 78, 71, 1]));
    writeFileSync(`${imagePath}.image-meta.json`, JSON.stringify({
      schemaVersion: 1,
      createdAt: '2026-05-24T10:00:00.000Z',
      provider: 'fal',
      mode: 'edit',
      model: 'openai/gpt-image-2/edit',
      requestId: 'req-gallery-1',
      prompt: 'a portrait grounded by a reference image',
      sourceToolName: 'selfie_create',
      referenceImageIds: ['ref-1'],
      contentType: 'image/png',
      sensitivityClassification: {
        schemaVersion: 1,
        sensitivity: 'intimate',
        basis: 'max_input_sensitivity',
        classifiedAt: '2026-05-24T10:00:00.000Z',
        sources: [{ ref: 'memory:private', sensitivity: 'intimate' }],
        contests: [],
      },
    }));

    const service = new AdminImagesDataService({
      companionDataDir,
      config: fromAny({ workspacePath }),
    });

    const list = await service.listGeneratedImages();
    expect(list.images).toHaveLength(1);
    expect(list.images[0]).toMatchObject({
      rootKind: 'personal',
      fileName: 'portrait.png',
      prompt: 'a portrait grounded by a reference image',
      model: 'openai/gpt-image-2/edit',
      sourceToolName: 'selfie_create',
      referenceImageIds: ['ref-1'],
      sensitivityClassification: expect.objectContaining({
        sensitivity: 'intimate',
        basis: 'max_input_sensitivity',
      }),
    });

    const opened = await service.openGeneratedImage(list.images[0]!.id);
    expect(opened).toMatchObject({ fileName: 'portrait.png', contentType: 'image/png' });
    expect(await bytesOf(opened)).toEqual(readFileSync(imagePath));
  });

  it('refuses a generated-image blob when an enumerated parent is swapped outside its root', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-images-companion-'));
    const workspacePath = mkdtempSync(join(tmpdir(), 'psfn-images-workspace-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'psfn-images-outside-'));
    tempDirs.push(companionDataDir, workspacePath, outsideDir);
    const dateDir = join(resolvePersonalImagesDir(workspacePath), '2026-10-23');
    await mkdir(dateDir, { recursive: true });
    writeFileSync(join(dateDir, 'portrait.png'), Buffer.from('inside-image'));
    writeFileSync(join(outsideDir, 'portrait.png'), Buffer.from('outside-secret'));

    const service = new AdminImagesDataService({
      companionDataDir,
      config: fromAny({ workspacePath }),
    });
    const listed = (await service.listGeneratedImages()).images;
    expect(listed).toHaveLength(1);

    renameSync(dateDir, `${dateDir}.held`);
    symlinkSync(outsideDir, dateDir, 'dir');

    await expect(service.openGeneratedImage(listed[0]!.id)).resolves.toBeNull();
  });

  it('does not update outside metadata when an enumerated parent is swapped', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-images-companion-'));
    const workspacePath = mkdtempSync(join(tmpdir(), 'psfn-images-workspace-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'psfn-images-outside-'));
    tempDirs.push(companionDataDir, workspacePath, outsideDir);
    const dateDir = join(resolvePersonalImagesDir(workspacePath), '2026-10-23');
    await mkdir(dateDir, { recursive: true });
    writeFileSync(join(dateDir, 'portrait.png'), Buffer.from('inside-image'));
    writeFileSync(`${join(dateDir, 'portrait.png')}.image-meta.json`, '{"favorite":false}\n');
    writeFileSync(join(outsideDir, 'portrait.png'), Buffer.from('outside-secret'));
    const outsideSidecar = join(outsideDir, 'portrait.png.image-meta.json');
    writeFileSync(outsideSidecar, '{"favorite":false,"sentinel":"outside"}\n');

    const service = new AdminImagesDataService({
      companionDataDir,
      config: fromAny({ workspacePath }),
    });
    const listed = (await service.listGeneratedImages()).images;
    expect(listed).toHaveLength(1);

    renameSync(dateDir, `${dateDir}.held`);
    symlinkSync(outsideDir, dateDir, 'dir');

    await expect(service.updateGeneratedImage(listed[0]!.id, { favorite: true }))
      .rejects.toThrow('Generated image not found');
    expect(readFileSync(outsideSidecar, 'utf8')).toBe('{"favorite":false,"sentinel":"outside"}\n');
  });

  it('does not promote outside bytes when an enumerated parent is swapped', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-images-companion-'));
    const workspacePath = mkdtempSync(join(tmpdir(), 'psfn-images-workspace-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'psfn-images-outside-'));
    tempDirs.push(companionDataDir, workspacePath, outsideDir);
    const dateDir = join(resolvePersonalImagesDir(workspacePath), '2026-10-23');
    await mkdir(dateDir, { recursive: true });
    writeFileSync(join(dateDir, 'portrait.png'), Buffer.from('inside-image'));
    writeFileSync(join(outsideDir, 'portrait.png'), Buffer.from('outside-secret'));

    const service = new AdminImagesDataService({
      companionDataDir,
      config: fromAny({ workspacePath }),
    });
    const listed = (await service.listGeneratedImages()).images;
    expect(listed).toHaveLength(1);

    renameSync(dateDir, `${dateDir}.held`);
    symlinkSync(outsideDir, dateDir, 'dir');

    await expect(service.promoteGeneratedImageToReference(listed[0]!.id, {
      promotionReason: 'must stay contained',
    })).rejects.toThrow('Generated image not found');
    expect((await service.listReferencePhotos()).references).toEqual([]);
  });

  it('does not enumerate outside images when a listed child directory is swapped', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-images-companion-'));
    const workspacePath = mkdtempSync(join(tmpdir(), 'psfn-images-workspace-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'psfn-images-outside-'));
    tempDirs.push(companionDataDir, workspacePath, outsideDir);
    const imagesRoot = resolvePersonalImagesDir(workspacePath);
    const dateDir = join(imagesRoot, '2026-10-23');
    await mkdir(dateDir, { recursive: true });
    writeFileSync(join(dateDir, 'inside.png'), Buffer.from('inside-image'));
    writeFileSync(join(outsideDir, 'outside.png'), Buffer.from('outside-secret'));
    let swapped = false;

    const service = new AdminImagesDataService(fromAny({
      companionDataDir,
      config: fromAny({ workspacePath }),
      filesystem: {
        listDirectory: (directory: PinnedDirectory) => {
          const entries = listPinnedDirectory(directory);
          if (!swapped && directory.logicalPath === imagesRoot) {
            renameSync(dateDir, `${dateDir}.held`);
            symlinkSync(outsideDir, dateDir, 'dir');
            swapped = true;
          }
          return entries;
        },
      },
    }));

    expect((await service.listGeneratedImages()).images).toEqual([]);
    expect(swapped).toBe(true);
  });

  it('shows nothing from a folder that leaves the gallery while it is read, and everything beside it', async () => {
    const box = mkdtempSync(join(tmpdir(), 'psfn-images-moved-'));
    tempDirs.push(box);
    const imagesRoot = resolvePersonalImagesDir(join(box, 'workspace'));
    for (const day of ['2026-10-22', '2026-10-23', '2026-10-24']) {
      await mkdir(join(imagesRoot, day), { recursive: true });
      writeFileSync(join(imagesRoot, day, `${day}.png`), 'inside-image');
    }
    const moved = join(imagesRoot, '2026-10-23');
    const service = new AdminImagesDataService(fromAny({
      companionDataDir: join(box, 'companion'),
      config: fromAny({ workspacePath: join(box, 'workspace') }),
      filesystem: {
        listDirectory: (directory: PinnedDirectory) => {
          const entries = listPinnedDirectory(directory);
          if (directory.logicalPath === moved) {
            renameSync(moved, join(box, 'outside'));
            mkdirSync(moved);
          }
          return entries;
        },
      },
    }));

    expect((await service.listGeneratedImages()).images.map(({ fileName }) => fileName).sort())
      .toEqual(['2026-10-22.png', '2026-10-24.png']);
  });

  it.each(['outside', 'workspace/images/elsewhere'])(
    'does not open an image whose folder moves to %s after it was found',
    async (target) => {
      const box = mkdtempSync(join(tmpdir(), 'psfn-images-moved-'));
      tempDirs.push(box);
      const dateDir = join(resolvePersonalImagesDir(join(box, 'workspace')), '2026-10-23');
      await mkdir(dateDir, { recursive: true });
      writeFileSync(join(dateDir, 'portrait.png'), 'inside-image');
      const service = new AdminImagesDataService({
        companionDataDir: join(box, 'companion'),
        config: fromAny({ workspacePath: join(box, 'workspace') }),
      });

      const opening = service.openGeneratedImage(generatedImageId('2026-10-23/portrait.png'));
      renameSync(dateDir, join(box, target));

      await expect(opening).resolves.toBeNull();
      expect(openFilesBelow(box)).toBe(0);
    },
  );

  it('finds images in folders of any name, and none behind a link', async () => {
    const box = mkdtempSync(join(tmpdir(), 'psfn-images-odd-'));
    tempDirs.push(box);
    const imagesRoot = resolvePersonalImagesDir(join(box, 'workspace'));
    const outside = join(box, 'outside');
    for (const folder of [outside, join(imagesRoot, 'folder.png'), join(imagesRoot, 'x.png.image-meta.json')]) {
      await mkdir(folder, { recursive: true });
      writeFileSync(join(folder, 'inside.png'), 'an image');
    }
    writeFileSync(join(imagesRoot, 'notes.txt'), 'not an image');
    writeFileSync(join(imagesRoot, 'lost.png.image-meta.json'), '{}');
    symlinkSync(outside, join(imagesRoot, 'linked-folder'), 'dir');
    symlinkSync(join(outside, 'inside.png'), join(imagesRoot, 'linked.png'));
    linkSync(join(outside, 'inside.png'), join(imagesRoot, 'second-name.png'));
    const service = new AdminImagesDataService({
      companionDataDir: join(box, 'companion'),
      config: fromAny({ workspacePath: join(box, 'workspace') }),
    });

    expect((await service.listGeneratedImages()).images.map(({ relativePath }) => relativePath).sort())
      .toEqual(['folder.png/inside.png', 'x.png.image-meta.json/inside.png']);
    await expect(service.openGeneratedImage(generatedImageId('folder.png'))).resolves.toBeNull();
  });

  it('rejects final-leaf symlink and hard-link aliases, then recovers for the original image', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-images-companion-'));
    const workspacePath = mkdtempSync(join(tmpdir(), 'psfn-images-workspace-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'psfn-images-outside-'));
    tempDirs.push(companionDataDir, workspacePath, outsideDir);
    const dateDir = join(resolvePersonalImagesDir(workspacePath), '2026-10-23');
    await mkdir(dateDir, { recursive: true });
    const imagePath = join(dateDir, 'portrait.png');
    const heldPath = join(dateDir, 'portrait.held');
    const outsidePath = join(outsideDir, 'outside.png');
    writeFileSync(imagePath, Buffer.from('inside-image'));
    writeFileSync(outsidePath, Buffer.from('outside-secret'));

    const service = new AdminImagesDataService({
      companionDataDir,
      config: fromAny({ workspacePath }),
    });
    const listed = (await service.listGeneratedImages()).images;
    expect(listed).toHaveLength(1);

    renameSync(imagePath, heldPath);
    symlinkSync(outsidePath, imagePath);
    await expect(service.openGeneratedImage(listed[0]!.id)).resolves.toBeNull();

    unlinkSync(imagePath);
    linkSync(outsidePath, imagePath);
    await expect(service.openGeneratedImage(listed[0]!.id)).resolves.toBeNull();
    expect((await service.listGeneratedImages()).images).toEqual([]);

    unlinkSync(imagePath);
    renameSync(heldPath, imagePath);
    expect(await bytesOf(await service.openGeneratedImage(listed[0]!.id))).toEqual(Buffer.from('inside-image'));
    expect((await service.listGeneratedImages()).images).toHaveLength(1);
  });

  it('rolls back metadata when the image leaf changes during an update', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-images-companion-'));
    const workspacePath = mkdtempSync(join(tmpdir(), 'psfn-images-workspace-'));
    tempDirs.push(companionDataDir, workspacePath);
    const dateDir = join(resolvePersonalImagesDir(workspacePath), '2026-10-23');
    await mkdir(dateDir, { recursive: true });
    const imagePath = join(dateDir, 'portrait.png');
    const sidecarPath = `${imagePath}.image-meta.json`;
    const originalSidecar = '{"favorite":false,"sentinel":"original"}\n';
    writeFileSync(imagePath, Buffer.from('inside-image'));
    writeFileSync(sidecarPath, originalSidecar);
    let metadataWrites = 0;

    const service = new AdminImagesDataService(fromAny({
      companionDataDir,
      config: fromAny({ workspacePath }),
      filesystem: {
        listDirectory: listPinnedDirectory,
        writeMetadata: (
          directory: PinnedDirectory,
          leaf: string,
          content: string | Buffer,
        ): void => {
          writePinnedFileAtomic(directory, leaf, content);
          metadataWrites += 1;
          if (metadataWrites === 1) {
            renameSync(imagePath, `${imagePath}.held`);
            writeFileSync(imagePath, Buffer.from('replacement-image'));
          }
        },
      },
    }));
    const listed = (await service.listGeneratedImages()).images;
    expect(listed).toHaveLength(1);

    await expect(service.updateGeneratedImage(listed[0]!.id, { favorite: true }))
      .rejects.toThrow('Generated image not found');
    expect(readFileSync(sidecarPath, 'utf8')).toBe(originalSidecar);
  });

  it('rolls back metadata when its pinned parent is moved outside during an update', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-images-companion-'));
    const workspacePath = mkdtempSync(join(tmpdir(), 'psfn-images-workspace-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'psfn-images-outside-'));
    tempDirs.push(companionDataDir, workspacePath, outsideDir);
    const dateDir = join(resolvePersonalImagesDir(workspacePath), '2026-10-23');
    const movedDateDir = join(outsideDir, 'moved-date');
    await mkdir(dateDir, { recursive: true });
    const imagePath = join(dateDir, 'portrait.png');
    const originalSidecar = '{"favorite":false,"sentinel":"original"}\n';
    writeFileSync(imagePath, Buffer.from('inside-image'));
    writeFileSync(`${imagePath}.image-meta.json`, originalSidecar);
    let metadataWrites = 0;

    const service = new AdminImagesDataService(fromAny({
      companionDataDir,
      config: fromAny({ workspacePath }),
      filesystem: {
        listDirectory: listPinnedDirectory,
        writeMetadata: (
          directory: PinnedDirectory,
          leaf: string,
          content: string | Buffer,
        ): void => {
          metadataWrites += 1;
          if (metadataWrites === 1) renameSync(dateDir, movedDateDir);
          writePinnedFileAtomic(directory, leaf, content);
        },
      },
    }));
    const listed = (await service.listGeneratedImages()).images;
    expect(listed).toHaveLength(1);

    await expect(service.updateGeneratedImage(listed[0]!.id, { favorite: true }))
      .rejects.toThrow('Generated image not found');
    expect(readFileSync(join(movedDateDir, 'portrait.png.image-meta.json'), 'utf8'))
      .toBe(originalSidecar);
  });

  it('rejects sidecar symlink and hard-link aliases without touching outside metadata', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-images-companion-'));
    const workspacePath = mkdtempSync(join(tmpdir(), 'psfn-images-workspace-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'psfn-images-outside-'));
    tempDirs.push(companionDataDir, workspacePath, outsideDir);
    const dateDir = join(resolvePersonalImagesDir(workspacePath), '2026-10-23');
    await mkdir(dateDir, { recursive: true });
    const imagePath = join(dateDir, 'portrait.png');
    const sidecarPath = `${imagePath}.image-meta.json`;
    const heldSidecarPath = `${sidecarPath}.held`;
    const outsideSidecarPath = join(outsideDir, 'outside.image-meta.json');
    const outsideMetadata = '{"favorite":false,"sentinel":"outside"}\n';
    writeFileSync(imagePath, Buffer.from('inside-image'));
    writeFileSync(sidecarPath, '{"favorite":false}\n');
    writeFileSync(outsideSidecarPath, outsideMetadata);

    const service = new AdminImagesDataService({
      companionDataDir,
      config: fromAny({ workspacePath }),
    });
    const listed = (await service.listGeneratedImages()).images;
    expect(listed).toHaveLength(1);

    renameSync(sidecarPath, heldSidecarPath);
    symlinkSync(outsideSidecarPath, sidecarPath);
    await expect(service.updateGeneratedImage(listed[0]!.id, { favorite: true }))
      .rejects.toThrow('Generated image not found');
    expect(readFileSync(outsideSidecarPath, 'utf8')).toBe(outsideMetadata);

    unlinkSync(sidecarPath);
    linkSync(outsideSidecarPath, sidecarPath);
    await expect(service.promoteGeneratedImageToReference(listed[0]!.id, {
      promotionReason: 'must reject aliased metadata',
    })).rejects.toThrow('Generated image not found');
    expect((await service.listReferencePhotos()).references).toEqual([]);
    expect(readFileSync(outsideSidecarPath, 'utf8')).toBe(outsideMetadata);

    unlinkSync(sidecarPath);
    renameSync(heldSidecarPath, sidecarPath);
    await expect(service.updateGeneratedImage(listed[0]!.id, { favorite: true }))
      .resolves.toMatchObject({ favorite: true });
  });

  it('refuses to allocate an oversized generated-image blob', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-images-companion-'));
    const workspacePath = mkdtempSync(join(tmpdir(), 'psfn-images-workspace-'));
    tempDirs.push(companionDataDir, workspacePath);
    const dateDir = join(resolvePersonalImagesDir(workspacePath), '2026-10-23');
    await mkdir(dateDir, { recursive: true });
    writeFileSync(
      join(dateDir, 'oversized.png'),
      Buffer.alloc(DEFAULT_REMOTE_IMAGE_MAX_BYTES + 1, 0xa5),
    );

    const service = new AdminImagesDataService({
      companionDataDir,
      config: fromAny({ workspacePath }),
    });
    const listed = (await service.listGeneratedImages()).images;
    expect(listed).toHaveLength(1);
    await expect(service.openGeneratedImage(listed[0]!.id)).resolves.toBeNull();
  });

  it('persists gallery favorites, tags, meaningful markers, and filters across service instances', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-images-companion-'));
    const workspacePath = mkdtempSync(join(tmpdir(), 'psfn-images-workspace-'));
    tempDirs.push(companionDataDir, workspacePath);
    const personalImagesDir = join(resolvePersonalImagesDir(workspacePath), '2026-05-25');
    await mkdir(personalImagesDir, { recursive: true });
    const firstPath = join(personalImagesDir, 'first.png');
    const secondPath = join(personalImagesDir, 'second.png');
    writeFileSync(firstPath, Buffer.from([1, 2, 3]));
    writeFileSync(secondPath, Buffer.from([4, 5, 6]));
    writeFileSync(`${firstPath}.image-meta.json`, JSON.stringify({
      schemaVersion: 1,
      createdAt: '2026-05-25T10:00:00.000Z',
      prompt: 'first portrait',
      requestId: 'req-first',
      originalUrl: 'https://images.example.test/first.png',
      sensitivityClassification: {
        schemaVersion: 1,
        sensitivity: 'confidential',
        basis: 'max_input_sensitivity',
        classifiedAt: '2026-05-25T10:00:00.000Z',
        sources: [{ ref: 'memory:relationship-private', sensitivity: 'confidential' }],
        contests: [],
      },
    }));
    writeFileSync(`${secondPath}.image-meta.json`, JSON.stringify({
      schemaVersion: 1,
      createdAt: '2026-05-25T11:00:00.000Z',
      prompt: 'second landscape',
      requestId: 'req-second',
    }));

    const service = new AdminImagesDataService({
      companionDataDir,
      config: fromAny({ workspacePath }),
    });
    const first = (await service.listGeneratedImages()).images.find((image) => image.fileName === 'first.png');
    expect(first).toBeDefined();

    const updated = await service.updateGeneratedImage(first!.id, {
      favorite: true,
      tags: ['Portrait', 'meaningful', 'Portrait'],
      meaningfulMoment: { marked: true, note: 'A warm conversation moment.' },
      conversation: {
        channelId: 'discord:gallery',
        channelType: 'discord',
        turnId: 'turn-gallery-1',
        requestId: 'req-turn-gallery',
        sourceMessageId: 'message-gallery-1',
        userSessionEntryId: 100,
      },
      companionNoteRefs: [{ id: 'wiki:gallery-note', label: 'Gallery note', url: '/wiki/gallery-note' }],
      artifactRefs: [{ kind: 'l0_artifact', refId: 'artifact-gallery-note', label: 'Episode artifact' }],
      sensitivityContest: {
        sensitivity: 'personal',
        reason: 'Morgan reviewed the abstraction and approved the lower boundary.',
      },
    });

    expect(updated.favorite).toBe(true);
    expect(updated.tags).toEqual(['portrait', 'meaningful']);
    expect(updated.meaningfulMoment).toMatchObject({
      marked: true,
      note: 'A warm conversation moment.',
      conversation: {
        channelId: 'discord:gallery',
        turnId: 'turn-gallery-1',
      },
    });
    expect(updated.companionNoteRefs).toEqual([
      { id: 'wiki:gallery-note', label: 'Gallery note', url: '/wiki/gallery-note' },
    ]);
    expect(updated.artifactRefs).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'generated_image', localPath: firstPath }),
      expect.objectContaining({ kind: 'shared_image', url: 'https://images.example.test/first.png' }),
      expect.objectContaining({ kind: 'l0_artifact', refId: 'artifact-gallery-note' }),
    ]));
    expect(updated.sensitivityClassification).toMatchObject({
      sensitivity: 'personal',
      basis: 'contested',
      sources: [{ ref: 'memory:relationship-private', sensitivity: 'confidential' }],
      contests: [{
        actor: 'operator',
        previousSensitivity: 'confidential',
        sensitivity: 'personal',
        reason: 'Morgan reviewed the abstraction and approved the lower boundary.',
      }],
    });

    const persistedMetadata = JSON.parse(readFileSync(`${firstPath}.image-meta.json`, 'utf-8')) as {
      favorite: boolean;
      tags: string[];
      meaningfulMoment: { marked: boolean; note: string };
      companionNoteRefs: Array<{ id: string }>;
    };
    expect(persistedMetadata.favorite).toBe(true);
    expect(persistedMetadata.tags).toEqual(['portrait', 'meaningful']);
    expect(persistedMetadata.meaningfulMoment).toMatchObject({
      marked: true,
      note: 'A warm conversation moment.',
    });
    expect(persistedMetadata.companionNoteRefs).toEqual([expect.objectContaining({ id: 'wiki:gallery-note' })]);

    const reloaded = new AdminImagesDataService({
      companionDataDir,
      config: fromAny({ workspacePath }),
    });
    expect((await reloaded.listGeneratedImages({ favorite: true })).images.map((image) => image.fileName)).toEqual(['first.png']);
    expect((await reloaded.listGeneratedImages({ tags: ['portrait'] })).images.map((image) => image.fileName)).toEqual(['first.png']);
    expect((await reloaded.listGeneratedImages({ meaningful: true, search: 'warm conversation' })).images.map((image) => image.fileName)).toEqual(['first.png']);
    expect((await reloaded.listGeneratedImages({ tags: ['missing'] })).images).toEqual([]);
    expect((await reloaded.listGeneratedImages({ favorite: false })).images.map((image) => image.fileName)).toEqual(['second.png']);
  });

  describe('a list of many images', () => {
    let imagesDir: string;
    let service: AdminImagesDataService;

    beforeEach(() => {
      const box = mkdtempSync(join(tmpdir(), 'psfn-images-many-'));
      tempDirs.push(box);
      imagesDir = resolvePersonalImagesDir(join(box, 'workspace'));
      service = new AdminImagesDataService({
        companionDataDir: join(box, 'companion'),
        config: fromAny({ workspacePath: join(box, 'workspace') }),
      });
    });

    /** One folder per image, as the image service stores them; the higher the number the newer the image. */
    async function store(number: number, metadata: Record<string, unknown> = {}): Promise<string> {
      const directory = join(imagesDir, '2026-12-24', `attempt-${number}`);
      await mkdir(directory, { recursive: true });
      const path = join(directory, `image-${number}.png`);
      writeFileSync(path, `image ${number}`);
      writeFileSync(`${path}.image-meta.json`, JSON.stringify({
        schemaVersion: 1, createdAt: new Date(Date.UTC(2026, 11, 24, 0, number)).toISOString(), ...metadata,
      }));
      return path;
    }

    const numbers = (images: ReadonlyArray<{ fileName: string }>): number[] => (
      images.map(({ fileName }) => Number(/\d+/u.exec(fileName)![0]))
    );
    const next = async (page: AdminGeneratedImageListData, query: AdminGeneratedImageListQuery = {}) => (
      await service.listGeneratedImages({ ...query, after: decodeGeneratedImageCursor(page.nextCursor!)! })
    );

    it('goes on behind the last image it showed, whatever has changed since', async () => {
      const paths: string[] = [];
      for (let number = 0; number < 50; number += 1) paths.push(await store(number, { favorite: true }));
      const first = await service.listGeneratedImages({ favorite: true });
      expect(numbers(first.images)).toEqual(Array.from({ length: 30 }, (_, index) => 49 - index));
      const rest = Array.from({ length: 20 }, (_, index) => 19 - index);

      await store(50, { favorite: true });
      expect(numbers((await next(first, { favorite: true })).images)).toEqual(rest);

      await service.updateGeneratedImage(first.images.at(-1)!.id, { favorite: false });
      expect(numbers((await next(first, { favorite: true })).images)).toEqual(rest);

      rmSync(paths[20]!);
      expect(numbers((await next(first, { favorite: true })).images)).toEqual(rest);
    });

    it('keeps images of the same age in the order of their names', async () => {
      const directory = join(imagesDir, '2026-12-24');
      await mkdir(directory, { recursive: true });
      for (const number of [2, 3, 1, 4]) {
        const path = join(directory, `image-${number}.png`);
        writeFileSync(path, `image ${number}`);
        writeFileSync(`${path}.image-meta.json`, JSON.stringify({ createdAt: '2026-12-24T10:00:00.000Z' }));
      }

      expect(numbers((await service.listGeneratedImages()).images)).toEqual([1, 2, 3, 4]);
    });

    it('lets others work between two images', async () => {
      for (let number = 0; number < 20; number += 1) await store(number);
      let turns = 0;
      let listing = true;
      const count = (): void => {
        turns += 1;
        if (listing) setImmediate(count);
      };
      setImmediate(count);

      await service.listGeneratedImages();
      listing = false;
      expect(turns).toBeGreaterThanOrEqual(20);
    });

    it('opens a handful of files for each image', async () => {
      const opened = async (): Promise<number> => {
        const openSync = vi.spyOn(fs, 'openSync');
        syncBuiltinESMExports();
        try {
          await service.listGeneratedImages();
          return openSync.mock.calls.length;
        } finally {
          openSync.mockRestore();
          syncBuiltinESMExports();
        }
      };
      for (let number = 0; number < 10; number += 1) await store(number);
      const forTen = await opened();
      for (let number = 10; number < 20; number += 1) await store(number);
      expect((await opened() - forTen) / 10).toBeLessThanOrEqual(5);
    });
  });

  it('protects a companion-authored visual autobiography from operator bypass (charter 8.2)', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-autobio-companion-'));
    const workspacePath = mkdtempSync(join(tmpdir(), 'psfn-autobio-workspace-'));
    tempDirs.push(companionDataDir, workspacePath);
    const personalImagesDir = join(resolvePersonalImagesDir(workspacePath), '2026-07-20');
    await mkdir(personalImagesDir, { recursive: true });
    const imagePath = join(personalImagesDir, 'self-portrait.png');
    writeFileSync(imagePath, Buffer.from([1, 2, 3]));
    // Seed a companion-authored sidecar directly: the operator surface can never mint one.
    writeFileSync(`${imagePath}.image-meta.json`, JSON.stringify({
      schemaVersion: 1,
      createdAt: '2026-07-20T00:00:00.000Z',
      prompt: 'a quiet self-portrait',
      autobiography: {
        narrative: 'The first time I saw my own face and felt at home in it.',
        emotionalContext: 'quiet joy',
        milestone: { marked: true, markedAt: '2026-07-20T00:00:00.000Z', label: 'first self-portrait' },
        author: 'companion',
        authoredAt: '2026-07-20T00:00:00.000Z',
        updatedAt: '2026-07-20T00:00:00.000Z',
      },
    }));

    const service = new AdminImagesDataService({ companionDataDir, config: fromAny({ workspacePath }) });
    const image = (await service.listGeneratedImages()).images.find((i) => i.fileName === 'self-portrait.png');
    expect(image).toBeDefined();
    expect(image!.autobiography?.author).toBe('companion');

    // Operator cannot silently overwrite a companion-authored narrative, even if the body
    // tries to forge an author field (which is no longer honored at all).
    await expect(service.updateGeneratedImage(image!.id, {
      autobiography: { narrative: 'operator rewrite', author: 'companion' } as never,
    })).rejects.toThrow('authorship-protected');
    await expect(service.updateGeneratedImage(image!.id, {
      autobiography: { narrative: 'operator rewrite' },
    })).rejects.toThrow('authorship-protected');

    // The operator surface can never create or convert a record to companion authorship.
    const operatorEdit = await service.updateGeneratedImage(image!.id, {
      autobiography: {
        narrative: 'operator rewrite',
        allowOverwriteCompanionAuthored: true,
      },
    });
    expect(operatorEdit.autobiography?.author).toBe('operator');
    expect(operatorEdit.autobiography?.narrative).toBe('operator rewrite');

    // A fresh operator-authored record on another image also cannot be forged to companion.
    const secondImagePath = join(personalImagesDir, 'walk.png');
    writeFileSync(secondImagePath, Buffer.from([4, 5, 6]));
    writeFileSync(`${secondImagePath}.image-meta.json`, JSON.stringify({
      schemaVersion: 1,
      createdAt: '2026-07-20T00:00:00.000Z',
      prompt: 'a walk',
    }));
    const second = (await service.listGeneratedImages()).images.find((i) => i.fileName === 'walk.png');
    const fresh = await service.updateGeneratedImage(second!.id, {
      autobiography: { narrative: 'operator note', author: 'companion' } as never,
    });
    expect(fresh.autobiography?.author).toBe('operator');
  });

  it('preserves companion authorship on operator metadata-only edits and honors the explicit override', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-autobio2-companion-'));
    const workspacePath = mkdtempSync(join(tmpdir(), 'psfn-autobio2-workspace-'));
    tempDirs.push(companionDataDir, workspacePath);
    const personalImagesDir = join(resolvePersonalImagesDir(workspacePath), '2026-07-20');
    await mkdir(personalImagesDir, { recursive: true });
    const imagePath = join(personalImagesDir, 'self-portrait.png');
    writeFileSync(imagePath, Buffer.from([1, 2, 3]));
    writeFileSync(`${imagePath}.image-meta.json`, JSON.stringify({
      schemaVersion: 1,
      createdAt: '2026-07-20T00:00:00.000Z',
      prompt: 'a quiet self-portrait',
      autobiography: {
        narrative: 'The first time I saw my own face and felt at home in it.',
        milestone: { marked: true, markedAt: '2026-07-20T00:00:00.000Z', label: 'first self-portrait' },
        author: 'companion',
        authoredAt: '2026-07-20T00:00:00.000Z',
        updatedAt: '2026-07-20T00:00:00.000Z',
      },
    }));

    const service = new AdminImagesDataService({ companionDataDir, config: fromAny({ workspacePath }) });
    const image = (await service.listGeneratedImages()).images.find((i) => i.fileName === 'self-portrait.png');
    expect(image).toBeDefined();

    // Operator may adjust the milestone without touching the narrative; authorship is preserved.
    const milestoneCleared = await service.updateGeneratedImage(image!.id, {
      autobiography: { milestone: { marked: false } },
    });
    expect(milestoneCleared.autobiography?.author).toBe('companion');
    expect(milestoneCleared.autobiography?.milestone).toBeUndefined();
    expect(milestoneCleared.autobiography?.narrative).toContain('at home in it');

    // Milestone filter surfaces only records with an active milestone.
    const withMilestone = (await service.listGeneratedImages({ milestone: true })).images;
    expect(withMilestone).toEqual([]);

    // Clearing a protected record requires an explicit override.
    await expect(service.updateGeneratedImage(image!.id, {
      autobiography: { clear: true },
    })).rejects.toThrow('authorship-protected');
    const cleared = await service.updateGeneratedImage(image!.id, {
      autobiography: { clear: true, allowOverwriteCompanionAuthored: true },
    });
    expect(cleared.autobiography).toBeUndefined();
  });

  it('promotes a generated image into a reference slot and rolls back the default', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-promote-companion-'));
    const workspacePath = mkdtempSync(join(tmpdir(), 'psfn-promote-workspace-'));
    tempDirs.push(companionDataDir, workspacePath);
    const personalImagesDir = join(resolvePersonalImagesDir(workspacePath), '2026-07-20');
    await mkdir(personalImagesDir, { recursive: true });
    const imagePath = join(personalImagesDir, 'selfie.png');
    writeFileSync(imagePath, Buffer.from([9, 9, 9, 9]));
    writeFileSync(`${imagePath}.image-meta.json`, JSON.stringify({
      schemaVersion: 1,
      createdAt: '2026-07-20T00:00:00.000Z',
      requestId: 'req-promote',
      originalUrl: 'https://images.example.test/selfie.png',
    }));

    const service = new AdminImagesDataService({
      companionDataDir,
      config: fromAny({ workspacePath }),
    });
    const baseline = await service.addReferencePhoto({
      filename: 'base.png',
      contentType: 'image/png',
      data: Buffer.from([1, 2, 3]),
      setDefault: true,
    });
    const generated = (await service.listGeneratedImages()).images.find((image) => image.fileName === 'selfie.png');
    expect(generated).toBeDefined();

    const promoted = await service.promoteGeneratedImageToReference(generated!.id, {
      promotionReason: 'the most me render yet',
      tags: ['keeper'],
    });
    expect(promoted.isDefault).toBe(true);
    expect(promoted.lineage.source).toMatchObject({
      kind: 'promoted_generation',
      generatedImageId: generated!.id,
      requestId: 'req-promote',
      originalUrl: 'https://images.example.test/selfie.png',
    });
    expect(promoted.lineage.previousReferenceId).toBe(baseline.id);

    const lineage = await service.getReferenceLineage(promoted.id);
    expect(lineage.chain.map((entry) => entry.id)).toEqual([baseline.id]);

    const rolledBack = await service.rollbackDefaultReferencePhoto({ reason: 'prefer the original' });
    expect(rolledBack.id).toBe(baseline.id);
    expect((await service.listReferencePhotos()).defaultReferenceId).toBe(baseline.id);

    await expect(
      service.promoteGeneratedImageToReference(generated!.id, { promotionReason: '  ' }),
    ).rejects.toThrow('Promotion reason is required');
  });

  it('stores, updates, defaults, and deletes identity reference photos', async () => {
    const companionDataDir = mkdtempSync(join(tmpdir(), 'psfn-ref-companion-'));
    tempDirs.push(companionDataDir);
    const service = new AdminImagesDataService({
      companionDataDir,
      config: fromPartial<Record<string, unknown>>({}),
    });

    const first = await service.addReferencePhoto({
      filename: 'default.png',
      contentType: 'image/png',
      data: Buffer.from([1, 2, 3]),
      description: 'Default selfie reference',
      tags: ['Default', 'Long Hair'],
      setDefault: true,
    });
    const second = await service.addReferencePhoto({
      filename: 'short-hair.jpg',
      contentType: 'image/jpeg',
      data: Buffer.from([4, 5, 6]),
      description: 'Short hair variant',
      tags: ['short-hair'],
    });

    await service.updateReferencePhoto(second.id, {
      description: 'Short bob variant',
      tags: ['short-hair', 'bob'],
    });
    await service.setDefaultReferencePhoto(second.id);

    const list = await service.listReferencePhotos();
    expect(list.defaultReferenceId).toBe(second.id);
    expect(list.references[0]).toMatchObject({
      id: second.id,
      description: 'Short bob variant',
      tags: ['short-hair', 'bob'],
      isDefault: true,
    });

    const blob = await service.getReferencePhotoBlob(second.id);
    expect(blob?.contentType).toBe('image/jpeg');
    expect(blob?.data).toEqual(Buffer.from([4, 5, 6]));

    await service.deleteReferencePhoto(second.id);
    const afterDelete = await service.listReferencePhotos();
    expect(afterDelete.defaultReferenceId).toBe(first.id);
    expect(afterDelete.references).toHaveLength(1);
    expect(existsSync(join(companionDataDir, 'state', 'identity-assets', 'image-references', `${second.id}.jpg`))).toBe(false);
  });
});
