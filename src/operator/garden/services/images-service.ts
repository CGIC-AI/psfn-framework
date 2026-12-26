import type { Dirent, Stats } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import {
  resolveGeneratedImagesDir,
  resolvePersonalImagesDir,
} from '../../../persistence/layout.js';
import {
  assertFilesystemIdentity,
  assertPinnedDirectoryAtLogicalPath,
  closePinnedDirectory,
  listPinnedDirectory,
  pinAbsoluteDirectory,
  pinnedLeafPath,
  pinRelativeDirectory,
  readPinnedRegularFile,
  statPinnedRegularFile,
  unlinkPinnedLeaf,
  writePinnedFileAtomic,
  type PinnedDirectory,
  type PinnedRegularFileStat,
  type ReadPinnedFile,
} from '../../../persistence/pinned-filesystem.js';
import { DEFAULT_REMOTE_IMAGE_MAX_BYTES } from '../../../primitives/images/inline-image.js';
import { openContainedFile } from '../../../shared/utils/contained-file.js';
import { isRecord } from '../../../shared/utils/types.js';
import {
  ImageReferenceStore,
  type ImageReferenceLineageView,
  type ImageReferenceListData,
  type ImageReferencePhoto,
  type ImageReferenceUpdateInput,
  type ImageReferenceUploadInput,
} from '../../../primitives/images/reference-store.js';
import type { SubstrateConfig } from '../../../system/config/runtime-config-contracts.js';
import type {
  AdminGeneratedImageArtifactRef,
  AdminGeneratedImageAutobiography,
  AdminGeneratedImageAutobiographyMilestone,
  AdminGeneratedImageCompanionNoteRef,
  AdminGeneratedImageConversationLink,
  AdminGeneratedImageEmbodiment,
  AdminGeneratedImageListData,
  AdminGeneratedImageListQuery,
  AdminGeneratedImageMeaningfulMoment,
  AdminGeneratedImageRootView,
  AdminGeneratedImageUpdateInput,
  AdminGeneratedImageView,
  AdminImagesService,
  AdminOpenedGeneratedImage,
  AdminPromoteReferenceInput,
  AutobiographyEditorPrincipal,
} from './types.js';
import {
  contestArtifactSensitivity,
  parseArtifactSensitivityClassification,
} from '../../../shared/contracts/artifact-sensitivity.js';
import { pageOfGeneratedImages } from './generated-image-pages.js';

const GENERATED_IMAGE_META_SUFFIX = '.image-meta.json';
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tiff']);
const MAX_GALLERY_TAGS = 32;
const MAX_GALLERY_TAG_CHARS = 64;
const MAX_GALLERY_NOTE_CHARS = 2_000;
const MAX_GALLERY_REF_CHARS = 512;

interface GeneratedImageRoot {
  kind: 'personal' | 'companion';
  path: string;
}

interface GeneratedImageId {
  rootKind: 'personal' | 'companion';
  relativePath: string;
}

interface ResolvedGeneratedImagePath {
  root: GeneratedImageRoot;
  imagePath: string;
  relativePath: string;
}

interface PinnedGeneratedImagePath extends ResolvedGeneratedImagePath {
  directory: PinnedDirectory;
  fileName: string;
}

interface AdminImagesFilesystem {
  listDirectory: (directory: PinnedDirectory) => Dirent[];
  writeMetadata: (
    directory: PinnedDirectory,
    leaf: string,
    content: string | Buffer,
  ) => void;
  removeMetadata: (directory: PinnedDirectory, leaf: string) => void;
}

const DEFAULT_ADMIN_IMAGES_FILESYSTEM: AdminImagesFilesystem = {
  listDirectory: listPinnedDirectory,
  writeMetadata: (directory, leaf, content) => {
    writePinnedFileAtomic(directory, leaf, content, {
      encoding: 'utf8',
    });
  },
  removeMetadata: (directory, leaf) => {
    try {
      unlinkPinnedLeaf(directory, leaf);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  },
};

interface PinnedGeneratedImageMetadata {
  metadata: Record<string, unknown>;
  raw: Buffer | null;
}

function contentTypeForPath(path: string): string {
  switch (extname(path).toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.bmp':
      return 'image/bmp';
    case '.tif':
    case '.tiff':
      return 'image/tiff';
    default:
      return 'image/png';
  }
}

function encodeGeneratedImageId(value: GeneratedImageId): string {
  return Buffer.from(JSON.stringify(value), 'utf-8').toString('base64url');
}

function decodeGeneratedImageId(id: string): GeneratedImageId | null {
  try {
    const parsed = JSON.parse(Buffer.from(id, 'base64url').toString('utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const rootKind = record.rootKind;
    const relativePath = typeof record.relativePath === 'string' ? record.relativePath.trim() : '';
    if ((rootKind !== 'personal' && rootKind !== 'companion') || !relativePath) return null;
    return { rootKind, relativePath };
  } catch {
    return null;
  }
}

function isInsideRoot(root: string, candidate: string): boolean {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}/`);
}

function samePinnedGeneratedImage(
  before: PinnedRegularFileStat,
  after: PinnedRegularFileStat,
): boolean {
  return before.device === after.device
    && before.inode === after.inode
    && before.bytes === after.bytes
    && before.changedAtNs === after.changedAtNs
    && before.modifiedAtMs === after.modifiedAtMs
    && before.linkCount === after.linkCount;
}

function isExpectedGeneratedImageRejection(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') return true;
  if (!(error instanceof Error)) return false;
  return error.message.includes('does not exist')
    || error.message.includes('must be a regular file')
    || error.message.includes('outside its authenticated root')
    || error.message.includes('without symlinks')
    || error.message.includes('hard-link alias')
    || error.message.includes('changed identity')
    || error.message.includes('changed while it was being read')
    || error.message.includes('byte read limit')
    || error.message.includes('unsupported byte length');
}

function stringFromMetadata(metadata: Record<string, unknown>, key: string): string | undefined {
  const value = metadata[key];
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function stringArrayFromMetadata(metadata: Record<string, unknown>, key: string): string[] | undefined {
  const value = metadata[key];
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
  return items.length > 0 ? items : undefined;
}

function normalizedOptionalString(value: unknown, maxChars: number = MAX_GALLERY_REF_CHARS): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed;
}

function normalizedOptionalInteger(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.floor(value);
}

function normalizeGalleryTags(tags: readonly unknown[] | undefined): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags ?? []) {
    if (typeof raw !== 'string') continue;
    const tag = raw.trim().toLowerCase();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    normalized.push(tag.length > MAX_GALLERY_TAG_CHARS ? tag.slice(0, MAX_GALLERY_TAG_CHARS) : tag);
    if (normalized.length >= MAX_GALLERY_TAGS) break;
  }
  return normalized;
}

function galleryTagsFromMetadata(metadata: Record<string, unknown>): string[] {
  const tags = metadata.tags;
  if (Array.isArray(tags)) return normalizeGalleryTags(tags);
  if (typeof tags === 'string') return normalizeGalleryTags(tags.split(','));
  return [];
}

function normalizeConversationLink(value: unknown): AdminGeneratedImageConversationLink | undefined {
  if (!isRecord(value)) return undefined;
  const link: AdminGeneratedImageConversationLink = {
    ...(normalizedOptionalString(value.channelId) ? { channelId: normalizedOptionalString(value.channelId) } : {}),
    ...(normalizedOptionalString(value.channelType) ? { channelType: normalizedOptionalString(value.channelType) } : {}),
    ...(normalizedOptionalString(value.turnId) ? { turnId: normalizedOptionalString(value.turnId) } : {}),
    ...(normalizedOptionalString(value.requestId) ? { requestId: normalizedOptionalString(value.requestId) } : {}),
    ...(normalizedOptionalString(value.sourceMessageId) ? { sourceMessageId: normalizedOptionalString(value.sourceMessageId) } : {}),
    ...(normalizedOptionalInteger(value.userSessionEntryId) !== undefined
      ? { userSessionEntryId: normalizedOptionalInteger(value.userSessionEntryId) }
      : {}),
    ...(normalizedOptionalInteger(value.assistantSessionEntryId) !== undefined
      ? { assistantSessionEntryId: normalizedOptionalInteger(value.assistantSessionEntryId) }
      : {}),
  };
  return Object.keys(link).length > 0 ? link : undefined;
}

function normalizeCompanionNoteRefs(value: unknown): AdminGeneratedImageCompanionNoteRef[] {
  if (!Array.isArray(value)) return [];
  const refs: AdminGeneratedImageCompanionNoteRef[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const id = normalizedOptionalString(entry.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    refs.push({
      id,
      ...(normalizedOptionalString(entry.label) ? { label: normalizedOptionalString(entry.label) } : {}),
      ...(normalizedOptionalString(entry.url) ? { url: normalizedOptionalString(entry.url) } : {}),
    });
  }
  return refs;
}

function normalizeArtifactRefs(value: unknown): AdminGeneratedImageArtifactRef[] {
  if (!Array.isArray(value)) return [];
  const refs: AdminGeneratedImageArtifactRef[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const kind = entry.kind;
    if (
      kind !== 'generated_image'
      && kind !== 'shared_image'
      && kind !== 'conversation_turn'
      && kind !== 'companion_note'
      && kind !== 'l0_artifact'
    ) {
      continue;
    }
    const refId = normalizedOptionalString(entry.refId);
    const url = normalizedOptionalString(entry.url);
    const localPath = normalizedOptionalString(entry.localPath, 2_000);
    const label = normalizedOptionalString(entry.label);
    const dedupeKey = `${kind}:${refId ?? ''}:${url ?? ''}:${localPath ?? ''}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    refs.push({
      kind,
      ...(refId ? { refId } : {}),
      ...(label ? { label } : {}),
      ...(url ? { url } : {}),
      ...(localPath ? { localPath } : {}),
    });
  }
  return refs;
}

function normalizeEmbodiment(value: unknown): AdminGeneratedImageEmbodiment | undefined {
  if (!isRecord(value)) return undefined;
  const verdict = value.verdict;
  if (verdict !== 'same_me' && verdict !== 'drifted' && verdict !== 'different_person') {
    return undefined;
  }
  const framing = normalizedOptionalString(value.framing, MAX_GALLERY_NOTE_CHARS);
  const note = normalizedOptionalString(value.note, MAX_GALLERY_NOTE_CHARS);
  const referenceId = normalizedOptionalString(value.referenceId);
  const referenceDescription = normalizedOptionalString(value.referenceDescription, MAX_GALLERY_NOTE_CHARS);
  const reviewedAt = normalizedOptionalString(value.reviewedAt);
  return {
    verdict,
    ...(framing ? { framing } : {}),
    ...(note ? { note } : {}),
    ...(referenceId ? { referenceId } : {}),
    ...(referenceDescription ? { referenceDescription } : {}),
    ...(reviewedAt ? { reviewedAt } : {}),
  };
}

function normalizeAutobiographyMilestone(value: unknown): AdminGeneratedImageAutobiographyMilestone | undefined {
  if (!isRecord(value) || value.marked !== true) return undefined;
  const markedAt = normalizedOptionalString(value.markedAt) ?? new Date().toISOString();
  const label = normalizedOptionalString(value.label);
  return {
    marked: true,
    markedAt,
    ...(label ? { label } : {}),
  };
}

function normalizeAutobiography(value: unknown): AdminGeneratedImageAutobiography | undefined {
  if (!isRecord(value)) return undefined;
  const narrative = normalizedOptionalString(value.narrative, MAX_GALLERY_NOTE_CHARS);
  if (!narrative) return undefined;
  const emotionalContext = normalizedOptionalString(value.emotionalContext, MAX_GALLERY_NOTE_CHARS);
  const milestone = normalizeAutobiographyMilestone(value.milestone);
  const author = value.author === 'companion' ? 'companion' : 'operator';
  const authoredAt = normalizedOptionalString(value.authoredAt) ?? new Date().toISOString();
  const updatedAt = normalizedOptionalString(value.updatedAt) ?? authoredAt;
  return {
    narrative,
    ...(emotionalContext ? { emotionalContext } : {}),
    ...(milestone ? { milestone } : {}),
    author,
    authoredAt,
    updatedAt,
  };
}

function normalizeMeaningfulMoment(value: unknown): AdminGeneratedImageMeaningfulMoment | undefined {
  if (!isRecord(value) || value.marked !== true) return undefined;
  const markedAt = normalizedOptionalString(value.markedAt) ?? new Date().toISOString();
  const note = normalizedOptionalString(value.note, MAX_GALLERY_NOTE_CHARS);
  const conversation = normalizeConversationLink(value.conversation);
  return {
    marked: true,
    markedAt,
    ...(note ? { note } : {}),
    ...(conversation ? { conversation } : {}),
  };
}

function mergeGeneratedImageUpdate(
  metadata: Record<string, unknown>,
  input: AdminGeneratedImageUpdateInput,
  editorPrincipal: AutobiographyEditorPrincipal,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...metadata,
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
  };

  if (input.favorite !== undefined) {
    if (input.favorite) next.favorite = true;
    else delete next.favorite;
  }
  if (input.tags !== undefined) {
    const tags = normalizeGalleryTags(input.tags);
    if (tags.length > 0) next.tags = tags;
    else delete next.tags;
  }
  if (input.meaningfulMoment !== undefined) {
    if (input.meaningfulMoment.marked) {
      const existing = normalizeMeaningfulMoment(metadata.meaningfulMoment);
      const conversation = normalizeConversationLink(input.conversation)
        ?? existing?.conversation
        ?? normalizeConversationLink(metadata.conversation);
      next.meaningfulMoment = {
        marked: true,
        markedAt: existing?.markedAt ?? new Date().toISOString(),
        ...(normalizedOptionalString(input.meaningfulMoment.note, MAX_GALLERY_NOTE_CHARS)
          ? { note: normalizedOptionalString(input.meaningfulMoment.note, MAX_GALLERY_NOTE_CHARS) }
          : {}),
        ...(conversation ? { conversation } : {}),
      } satisfies AdminGeneratedImageMeaningfulMoment;
    } else {
      delete next.meaningfulMoment;
    }
  }
  if (input.autobiography !== undefined) {
    applyAutobiographyUpdate(next, metadata, input.autobiography, editorPrincipal);
  }
  if (input.conversation !== undefined) {
    const conversation = normalizeConversationLink(input.conversation);
    if (conversation) next.conversation = conversation;
    else delete next.conversation;
  }
  if (input.companionNoteRefs !== undefined) {
    const refs = normalizeCompanionNoteRefs(input.companionNoteRefs);
    if (refs.length > 0) next.companionNoteRefs = refs;
    else delete next.companionNoteRefs;
  }
  if (input.artifactRefs !== undefined) {
    const refs = normalizeArtifactRefs(input.artifactRefs);
    if (refs.length > 0) next.artifactRefs = refs;
    else delete next.artifactRefs;
  }
  if (input.sensitivityContest !== undefined) {
    const classification = parseArtifactSensitivityClassification(metadata.sensitivityClassification);
    if (!classification) {
      throw new Error('Generated image does not have a valid sensitivity classification to contest');
    }
    next.sensitivityClassification = contestArtifactSensitivity(classification, {
      actor: 'operator',
      sensitivity: input.sensitivityContest.sensitivity,
      reason: input.sensitivityContest.reason,
    });
  }

  return next;
}

function applyAutobiographyUpdate(
  next: Record<string, unknown>,
  metadata: Record<string, unknown>,
  input: NonNullable<AdminGeneratedImageUpdateInput['autobiography']>,
  editorPrincipal: AutobiographyEditorPrincipal,
): void {
  const existing = normalizeAutobiography(metadata.autobiography);
  const companionAuthored = existing?.author === 'companion';
  const now = new Date().toISOString();

  if (input.clear === true) {
    if (companionAuthored && input.allowOverwriteCompanionAuthored !== true) {
      throw new Error(
        'Companion-authored autobiography is authorship-protected; set allowOverwriteCompanionAuthored to remove it',
      );
    }
    delete next.autobiography;
    return;
  }

  const incomingNarrative = input.narrative !== undefined
    ? normalizedOptionalString(input.narrative, MAX_GALLERY_NOTE_CHARS) ?? ''
    : undefined;
  const narrativeChanged = incomingNarrative !== undefined
    && incomingNarrative !== (existing?.narrative ?? '');

  // Authorship is derived from the editing principal, never from the request body.
  // The operator admin surface can never mint companion provenance; it may only preserve
  // an existing companion narrative it is not overwriting. A companion narrative that the
  // operator actually rewrites (with the explicit override) becomes operator-authored,
  // because the operator authored the new content.
  const author: AutobiographyEditorPrincipal = editorPrincipal === 'companion'
    ? 'companion'
    : (companionAuthored && !narrativeChanged ? 'companion' : 'operator');

  if (companionAuthored && editorPrincipal !== 'companion' && narrativeChanged
    && input.allowOverwriteCompanionAuthored !== true) {
    throw new Error(
      'Companion-authored autobiography narrative is authorship-protected; set allowOverwriteCompanionAuthored to overwrite it',
    );
  }

  const narrative = incomingNarrative ?? existing?.narrative ?? '';
  if (!narrative) {
    throw new Error('Autobiography narrative is required');
  }

  const emotionalContext = input.emotionalContext !== undefined
    ? normalizedOptionalString(input.emotionalContext, MAX_GALLERY_NOTE_CHARS)
    : existing?.emotionalContext;

  let milestone: AdminGeneratedImageAutobiographyMilestone | undefined;
  if (input.milestone !== undefined) {
    if (input.milestone.marked) {
      const label = normalizedOptionalString(input.milestone.label);
      milestone = {
        marked: true,
        markedAt: existing?.milestone?.markedAt ?? now,
        ...(label ? { label } : {}),
      };
    } else {
      milestone = undefined;
    }
  } else {
    milestone = existing?.milestone;
  }

  next.autobiography = {
    narrative,
    ...(emotionalContext ? { emotionalContext } : {}),
    ...(milestone ? { milestone } : {}),
    author,
    authoredAt: existing?.authoredAt ?? now,
    updatedAt: now,
  } satisfies AdminGeneratedImageAutobiography;
}

function baseArtifactRefs(input: {
  metadata: Record<string, unknown>;
  filePath: string;
  imageUrl: string;
  relativePath: string;
}): AdminGeneratedImageArtifactRef[] {
  const refs = normalizeArtifactRefs(input.metadata.artifactRefs);
  const originalUrl = stringFromMetadata(input.metadata, 'originalUrl');
  const localPath = input.filePath;
  const generatedRef: AdminGeneratedImageArtifactRef = {
    kind: 'generated_image',
    refId: input.relativePath,
    url: input.imageUrl,
    localPath,
  };
  const sharedRef: AdminGeneratedImageArtifactRef | null = originalUrl
    ? {
        kind: 'shared_image',
        refId: stringFromMetadata(input.metadata, 'requestId') ?? input.relativePath,
        url: originalUrl,
        localPath,
      }
    : null;
  const existingKeys = new Set(refs.map((ref) => `${ref.kind}:${ref.refId ?? ''}:${ref.url ?? ''}:${ref.localPath ?? ''}`));
  const additions = [generatedRef, sharedRef].filter((ref): ref is AdminGeneratedImageArtifactRef => ref !== null)
    .filter((ref) => {
      const key = `${ref.kind}:${ref.refId ?? ''}:${ref.url ?? ''}:${ref.localPath ?? ''}`;
      if (existingKeys.has(key)) return false;
      existingKeys.add(key);
      return true;
    });
  return [...refs, ...additions];
}

function matchesGeneratedImageQuery(
  image: AdminGeneratedImageView,
  query: AdminGeneratedImageListQuery | undefined,
): boolean {
  const requiredTags = normalizeGalleryTags(query?.tags);
  if (requiredTags.length > 0 && !requiredTags.every((tag) => image.tags.includes(tag))) return false;
  if (query?.favorite !== undefined && image.favorite !== query.favorite) return false;
  if (query?.meaningful !== undefined && Boolean(image.meaningfulMoment) !== query.meaningful) return false;
  if (query?.milestone !== undefined
    && Boolean(image.autobiography?.milestone) !== query.milestone) return false;
  const search = query?.search?.trim().toLowerCase();
  if (!search) return true;
  const haystack = [
    image.fileName,
    image.relativePath,
    image.prompt,
    image.provider,
    image.mode,
    image.model,
    image.sourceToolName,
    image.requestId,
    image.meaningfulMoment?.note,
    image.autobiography?.narrative,
    image.autobiography?.emotionalContext,
    image.autobiography?.milestone?.label,
    image.conversation?.turnId,
    image.conversation?.channelId,
    ...image.tags,
    ...image.companionNoteRefs.flatMap(ref => [ref.id, ref.label, ref.url]),
  ].filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    .join('\n')
    .toLowerCase();
  return haystack.includes(search);
}

export class AdminImagesDataService implements AdminImagesService {
  private readonly referenceStore: ImageReferenceStore;

  constructor(private readonly deps: {
    config: SubstrateConfig;
    companionDataDir: string;
    filesystem?: AdminImagesFilesystem;
  }) {
    this.referenceStore = new ImageReferenceStore(deps.companionDataDir);
  }

  async listGeneratedImages(query?: AdminGeneratedImageListQuery): Promise<AdminGeneratedImageListData> {
    const roots = this.resolveGeneratedImageRoots();
    const images = (await Promise.all(
      roots.map((root) => this.listGeneratedImagesBelow(
        root,
        () => pinAbsoluteDirectory(root.path, 'Generated image root'),
        query,
      )),
    ))
      .flat()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return {
      roots: roots.map((root): AdminGeneratedImageRootView => ({
        kind: root.kind,
        path: root.path,
      })),
      ...pageOfGeneratedImages(images, query?.after),
    };
  }

  async openGeneratedImage(id: string): Promise<AdminOpenedGeneratedImage | null> {
    const resolvedImage = this.pinGeneratedImagePath(id);
    if (!resolvedImage) return null;
    const { directory, fileName, imagePath, root } = resolvedImage;
    try {
      const file = await openContainedFile({ path: pinnedLeafPath(directory, fileName), root: root.path });
      // The folder may have been moved away since it was pinned, and another one may be in its place.
      if (
        file.canonicalPath !== imagePath
        || file.stats.nlink !== 1
        || file.stats.size > DEFAULT_REMOTE_IMAGE_MAX_BYTES
      ) {
        await file.handle.close();
        return null;
      }
      return { fileName, contentType: contentTypeForPath(fileName), file };
    } catch (error) {
      if (isExpectedGeneratedImageRejection(error)) return null;
      throw error;
    } finally {
      closePinnedDirectory(directory);
    }
  }

  async updateGeneratedImage(id: string, input: AdminGeneratedImageUpdateInput): Promise<AdminGeneratedImageView> {
    // The Garden/admin route is an operator-principal surface: it can never author, mint,
    // or inherit companion provenance. A future companion tool surface authors via the
    // internal `applyGeneratedImageUpdate` seam with a `'companion'` principal.
    return this.applyGeneratedImageUpdate(id, input, 'operator');
  }

  /**
   * Internal seam for autobiography edits. `editorPrincipal` derives record authorship and
   * is not reachable from the operator admin route (which only calls updateGeneratedImage).
   */
  private async applyGeneratedImageUpdate(
    id: string,
    input: AdminGeneratedImageUpdateInput,
    editorPrincipal: AutobiographyEditorPrincipal,
  ): Promise<AdminGeneratedImageView> {
    const resolvedImage = this.pinGeneratedImagePath(id);
    if (!resolvedImage) {
      throw new Error('Generated image not found');
    }
    try {
      let image: ReadPinnedFile;
      let previousMetadata: PinnedGeneratedImageMetadata;
      try {
        assertPinnedDirectoryAtLogicalPath(
          resolvedImage.directory,
          'Generated image parent directory',
        );
        image = readPinnedRegularFile(
          resolvedImage.directory,
          resolvedImage.fileName,
          'Generated image',
          { maxBytes: DEFAULT_REMOTE_IMAGE_MAX_BYTES, requireSingleLink: true },
        );
        previousMetadata = this.readPinnedGeneratedImageMetadata(resolvedImage);
        assertPinnedDirectoryAtLogicalPath(
          resolvedImage.directory,
          'Generated image parent directory',
        );
      } catch (error) {
        if (isExpectedGeneratedImageRejection(error)) {
          throw new Error('Generated image not found', { cause: error });
        }
        throw error;
      }
      const nextMetadata = mergeGeneratedImageUpdate(
        previousMetadata.metadata,
        input,
        editorPrincipal,
      );
      const filesystem = this.deps.filesystem ?? DEFAULT_ADMIN_IMAGES_FILESYSTEM;
      const metadataLeaf = `${resolvedImage.fileName}${GENERATED_IMAGE_META_SUFFIX}`;
      try {
        assertPinnedDirectoryAtLogicalPath(
          resolvedImage.directory,
          'Generated image parent directory',
        );
        filesystem.writeMetadata(
          resolvedImage.directory,
          metadataLeaf,
          `${JSON.stringify(nextMetadata, null, 2)}\n`,
        );
        assertPinnedDirectoryAtLogicalPath(
          resolvedImage.directory,
          'Generated image parent directory',
        );
        const after = statPinnedRegularFile(
          resolvedImage.directory,
          resolvedImage.fileName,
          'Generated image',
          { requireSingleLink: true },
        );
        if (!samePinnedGeneratedImage(image, after)) {
          throw new Error('Generated image changed during metadata update');
        }
      } catch (operationError) {
        try {
          if (previousMetadata.raw) {
            filesystem.writeMetadata(
              resolvedImage.directory,
              metadataLeaf,
              previousMetadata.raw,
            );
          } else {
            filesystem.removeMetadata(resolvedImage.directory, metadataLeaf);
          }
        } catch (rollbackError) {
          throw new AggregateError(
            [operationError, rollbackError],
            'Generated image update failed and metadata rollback was incomplete',
          );
        }
        throw new Error('Generated image not found', { cause: operationError });
      }
      return this.buildGeneratedImageView(
        resolvedImage.root,
        resolvedImage.imagePath,
        { size: image.bytes, mtime: new Date(image.modifiedAtMs) },
        nextMetadata,
      );
    } finally {
      closePinnedDirectory(resolvedImage.directory);
    }
  }

  async listReferencePhotos(): Promise<ImageReferenceListData> {
    return await this.referenceStore.list();
  }

  async addReferencePhoto(input: ImageReferenceUploadInput): Promise<ImageReferencePhoto> {
    return await this.referenceStore.add(input);
  }

  async updateReferencePhoto(id: string, input: ImageReferenceUpdateInput): Promise<ImageReferencePhoto> {
    return await this.referenceStore.update(id, input);
  }

  async deleteReferencePhoto(id: string): Promise<void> {
    await this.referenceStore.delete(id);
  }

  async setDefaultReferencePhoto(id: string): Promise<ImageReferencePhoto> {
    return await this.referenceStore.setDefault(id, { actor: 'operator' });
  }

  async rollbackDefaultReferencePhoto(input?: { reason?: string }): Promise<ImageReferencePhoto> {
    return await this.referenceStore.rollbackDefault({
      actor: 'operator',
      ...(input?.reason ? { reason: input.reason } : {}),
    });
  }

  async getReferenceLineage(id: string): Promise<ImageReferenceLineageView> {
    return await this.referenceStore.getLineage(id);
  }

  async promoteGeneratedImageToReference(
    id: string,
    input: AdminPromoteReferenceInput,
  ): Promise<ImageReferencePhoto> {
    const promotionReason = input.promotionReason.trim();
    if (!promotionReason) {
      throw new Error('Promotion reason is required');
    }
    const resolvedImage = this.pinGeneratedImagePath(id);
    if (!resolvedImage) {
      throw new Error('Generated image not found');
    }
    try {
      let data: Buffer;
      let metadata: Record<string, unknown>;
      try {
        assertPinnedDirectoryAtLogicalPath(
          resolvedImage.directory,
          'Generated image parent directory',
        );
        const image = readPinnedRegularFile(
          resolvedImage.directory,
          resolvedImage.fileName,
          'Generated image',
          { maxBytes: DEFAULT_REMOTE_IMAGE_MAX_BYTES, requireSingleLink: true },
        );
        data = image.content;
        metadata = this.readPinnedGeneratedImageMetadata(resolvedImage).metadata;
        assertPinnedDirectoryAtLogicalPath(
          resolvedImage.directory,
          'Generated image parent directory',
        );
        const after = statPinnedRegularFile(
          resolvedImage.directory,
          resolvedImage.fileName,
          'Generated image',
          { requireSingleLink: true },
        );
        if (!samePinnedGeneratedImage(image, after)) {
          throw new Error('Generated image changed during promotion');
        }
      } catch (error) {
        if (isExpectedGeneratedImageRejection(error)) {
          throw new Error('Generated image not found', { cause: error });
        }
        throw error;
      }
      const requestId = stringFromMetadata(metadata, 'requestId');
      const originalUrl = stringFromMetadata(metadata, 'originalUrl');
      return await this.referenceStore.promoteGeneration({
        filename: resolvedImage.fileName,
        contentType: contentTypeForPath(resolvedImage.fileName),
        data,
        promotionReason,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
        ...(input.setDefault !== undefined ? { setDefault: input.setDefault } : {}),
        actor: 'operator',
        source: {
          kind: 'promoted_generation',
          generatedImageId: id,
          ...(requestId ? { requestId } : {}),
          ...(originalUrl ? { originalUrl } : {}),
          localPath: resolvedImage.imagePath,
        },
      });
    } finally {
      closePinnedDirectory(resolvedImage.directory);
    }
  }

  async getReferencePhotoBlob(id: string) {
    return await this.referenceStore.getBlob(id);
  }

  private resolveGeneratedImageRoots(): GeneratedImageRoot[] {
    const roots: GeneratedImageRoot[] = [];
    const seen = new Set<string>();
    const addRoot = (kind: GeneratedImageRoot['kind'], path: string | undefined): void => {
      const trimmed = path?.trim();
      if (!trimmed) return;
      const resolvedPath = resolve(trimmed);
      if (seen.has(resolvedPath)) return;
      seen.add(resolvedPath);
      roots.push({ kind, path: resolvedPath });
    };

    const workspacePath = typeof this.deps.config.workspacePath === 'string'
      ? this.deps.config.workspacePath
      : undefined;
    addRoot('personal', workspacePath ? resolvePersonalImagesDir(workspacePath) : undefined);
    addRoot('companion', resolveGeneratedImagesDir(this.deps.companionDataDir));
    return roots;
  }

  private resolveGeneratedImagePath(id: string): ResolvedGeneratedImagePath | null {
    const decoded = decodeGeneratedImageId(id);
    if (!decoded) return null;
    const root = this.resolveGeneratedImageRoots()
      .find((candidate) => candidate.kind === decoded.rootKind);
    if (!root) return null;
    const imagePath = resolve(root.path, decoded.relativePath);
    if (!isInsideRoot(root.path, imagePath)) return null;
    return {
      root,
      imagePath,
      relativePath: decoded.relativePath,
    };
  }

  private pinGeneratedImagePath(id: string): PinnedGeneratedImagePath | null {
    const resolvedImage = this.resolveGeneratedImagePath(id);
    if (!resolvedImage) return null;
    const normalizedRelativePath = relative(resolvedImage.root.path, resolvedImage.imagePath);
    if (
      !normalizedRelativePath
      || isAbsolute(normalizedRelativePath)
      || normalizedRelativePath === '..'
      || normalizedRelativePath.startsWith(`..${sep}`)
      || normalizedRelativePath !== resolvedImage.relativePath
    ) {
      return null;
    }
    const components = normalizedRelativePath.split(sep);
    if (components.some(component => component.startsWith('.'))) return null;
    const fileName = components.pop();
    if (!fileName || !IMAGE_EXTENSIONS.has(extname(fileName).toLowerCase())) return null;

    let rootDirectory: PinnedDirectory | undefined;
    let parentDirectory: PinnedDirectory | undefined;
    try {
      rootDirectory = pinAbsoluteDirectory(resolvedImage.root.path, 'Generated image root');
      if (components.length === 0) {
        parentDirectory = rootDirectory;
        rootDirectory = undefined;
      } else {
        parentDirectory = pinRelativeDirectory(
          rootDirectory,
          components.join(sep),
          'Generated image parent directory',
          { allowMissing: true },
        );
      }
      if (!parentDirectory) return null;
      return {
        ...resolvedImage,
        directory: parentDirectory,
        fileName,
      };
    } catch (error) {
      closePinnedDirectory(parentDirectory);
      if (isExpectedGeneratedImageRejection(error)) return null;
      throw error;
    } finally {
      closePinnedDirectory(rootDirectory);
    }
  }

  private readPinnedGeneratedImageMetadata(
    image: Pick<PinnedGeneratedImagePath, 'directory' | 'fileName'>,
  ): PinnedGeneratedImageMetadata {
    let sidecar;
    try {
      sidecar = readPinnedRegularFile(
        image.directory,
        `${image.fileName}${GENERATED_IMAGE_META_SUFFIX}`,
        'Generated image metadata',
        { maxBytes: DEFAULT_REMOTE_IMAGE_MAX_BYTES, requireSingleLink: true },
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { metadata: {}, raw: null };
      }
      throw error;
    }
    try {
      const parsed = JSON.parse(sidecar.content.toString('utf8')) as unknown;
      return {
        metadata: isRecord(parsed) ? parsed : {},
        raw: sidecar.content,
      };
    } catch {
      return { metadata: {}, raw: sidecar.content };
    }
  }

  /**
   * The images in a folder and in those below it, in the order of their names. `pin` opens the folder without
   * following a link. If it leads somewhere else at the end, the folder has been taken out of the gallery, and
   * nothing is shown that lay in it.
   */
  private async listGeneratedImagesBelow(
    root: GeneratedImageRoot,
    pin: () => PinnedDirectory | undefined,
    query: AdminGeneratedImageListQuery | undefined,
  ): Promise<AdminGeneratedImageView[]> {
    const images: AdminGeneratedImageView[] = [];
    let directory: PinnedDirectory | undefined;
    let current: PinnedDirectory | undefined;
    try {
      const folder = pin();
      if (!folder) return [];
      directory = folder;
      for (const entry of (this.deps.filesystem ?? DEFAULT_ADMIN_IMAGES_FILESYSTEM).listDirectory(folder)) {
        const { name } = entry;
        const isImage = IMAGE_EXTENSIONS.has(extname(name).toLowerCase());
        if (name.startsWith('.') || !(entry.isDirectory() || isImage)) continue;
        await yieldToEventLoop();
        if (entry.isDirectory()) {
          images.push(...await this.listGeneratedImagesBelow(
            root,
            () => pinRelativeDirectory(folder, name, 'Generated image directory', { allowMissing: true }),
            query,
          ));
          continue;
        }
        const image = this.readGeneratedImageView(root, folder, name);
        if (image && matchesGeneratedImageQuery(image, query)) images.push(image);
      }
      current = pin();
      if (!current) return [];
      assertFilesystemIdentity(current.identity, folder.identity, 'Generated image directory');
      return images;
    } catch (error) {
      if (isExpectedGeneratedImageRejection(error)) return [];
      throw error;
    } finally {
      closePinnedDirectory(current);
      closePinnedDirectory(directory);
    }
  }

  private readGeneratedImageView(
    root: GeneratedImageRoot,
    directory: PinnedDirectory,
    fileName: string,
  ): AdminGeneratedImageView | null {
    try {
      const before = statPinnedRegularFile(directory, fileName, 'Generated image', { requireSingleLink: true });
      const { metadata } = this.readPinnedGeneratedImageMetadata({ directory, fileName });
      const after = statPinnedRegularFile(directory, fileName, 'Generated image', { requireSingleLink: true });
      if (!samePinnedGeneratedImage(before, after)) return null;
      return this.buildGeneratedImageView(
        root,
        join(directory.logicalPath, fileName),
        { size: before.bytes, mtime: new Date(before.modifiedAtMs) },
        metadata,
      );
    } catch (error) {
      // Concurrently removed, linked, swapped, or malformed entries are not
      // gallery artifacts. The list goes on without them.
      if (isExpectedGeneratedImageRejection(error)) return null;
      throw error;
    }
  }

  private buildGeneratedImageView(
    root: GeneratedImageRoot,
    filePath: string,
    fileStat: Pick<Stats, 'size' | 'mtime'>,
    metadata: Record<string, unknown>,
  ): AdminGeneratedImageView {
    const relativePath = relative(root.path, filePath);
    const id = encodeGeneratedImageId({ rootKind: root.kind, relativePath });
    const url = `/api/admin/images/generated/${encodeURIComponent(id)}/blob`;
    const createdAt = stringFromMetadata(metadata, 'createdAt') ?? fileStat.mtime.toISOString();
    const updatedAt = stringFromMetadata(metadata, 'updatedAt') ?? fileStat.mtime.toISOString();
    const conversation = normalizeConversationLink(metadata.conversation)
      ?? normalizeConversationLink({
        channelId: metadata.channelId,
        channelType: metadata.channelType,
        turnId: metadata.turnId,
        requestId: metadata.requestId,
        sourceMessageId: metadata.sourceMessageId,
        userSessionEntryId: metadata.userSessionEntryId,
        assistantSessionEntryId: metadata.assistantSessionEntryId,
      });
    const meaningfulMoment = normalizeMeaningfulMoment(metadata.meaningfulMoment);
    const embodiment = normalizeEmbodiment(metadata.embodiment);
    const autobiography = normalizeAutobiography(metadata.autobiography);
    const sensitivityClassification = parseArtifactSensitivityClassification(
      metadata.sensitivityClassification,
    );
    return {
      id,
      url,
      rootKind: root.kind,
      relativePath,
      fileName: basename(filePath),
      contentType: stringFromMetadata(metadata, 'contentType') ?? contentTypeForPath(filePath),
      sizeBytes: fileStat.size,
      createdAt,
      updatedAt,
      favorite: metadata.favorite === true,
      tags: galleryTagsFromMetadata(metadata),
      companionNoteRefs: normalizeCompanionNoteRefs(metadata.companionNoteRefs),
      artifactRefs: baseArtifactRefs({ metadata, filePath, imageUrl: url, relativePath }),
      ...(sensitivityClassification ? { sensitivityClassification } : {}),
      ...(stringFromMetadata(metadata, 'prompt') ? { prompt: stringFromMetadata(metadata, 'prompt') } : {}),
      ...(stringFromMetadata(metadata, 'provider') ? { provider: stringFromMetadata(metadata, 'provider') } : {}),
      ...(stringFromMetadata(metadata, 'mode') ? { mode: stringFromMetadata(metadata, 'mode') } : {}),
      ...(stringFromMetadata(metadata, 'model') ? { model: stringFromMetadata(metadata, 'model') } : {}),
      ...(stringFromMetadata(metadata, 'sourceToolName') ? { sourceToolName: stringFromMetadata(metadata, 'sourceToolName') } : {}),
      ...(stringFromMetadata(metadata, 'requestId') ? { requestId: stringFromMetadata(metadata, 'requestId') } : {}),
      ...(stringArrayFromMetadata(metadata, 'referenceImageIds') ? { referenceImageIds: stringArrayFromMetadata(metadata, 'referenceImageIds') } : {}),
      ...(meaningfulMoment ? { meaningfulMoment } : {}),
      ...(embodiment ? { embodiment } : {}),
      ...(autobiography ? { autobiography } : {}),
      ...(conversation ? { conversation } : {}),
    };
  }
}
