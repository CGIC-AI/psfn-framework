import {
  apiDelete,
  apiGet,
  apiPatch,
  apiPost,
  apiPostMultipart,
} from '$lib/api/client';
import { withQuery } from '$lib/api/query';
import type {
  ImageReferencePhoto as CanonicalImageReferencePhoto,
} from '../../../../../src/primitives/images/reference-store.js';

export interface GeneratedImageRootView {
  kind: 'personal' | 'companion';
  path: string;
}

export interface GeneratedImageView {
  id: string;
  url: string;
  rootKind: 'personal' | 'companion';
  relativePath: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  createdAt: string;
  updatedAt: string;
  prompt?: string;
  provider?: string;
  mode?: string;
  model?: string;
  sourceToolName?: string;
  requestId?: string;
  referenceImageIds?: string[];
  favorite: boolean;
  tags: string[];
  meaningfulMoment?: GeneratedImageMeaningfulMoment;
  embodiment?: GeneratedImageEmbodiment;
  autobiography?: GeneratedImageAutobiography;
  conversation?: GeneratedImageConversationLink;
  companionNoteRefs: GeneratedImageCompanionNoteRef[];
  artifactRefs: GeneratedImageArtifactRef[];
}

export interface GeneratedImageAutobiographyMilestone {
  marked: boolean;
  markedAt: string;
  label?: string;
}

export interface GeneratedImageAutobiography {
  narrative: string;
  emotionalContext?: string;
  milestone?: GeneratedImageAutobiographyMilestone;
  author: 'companion' | 'operator';
  authoredAt: string;
  updatedAt: string;
}

export interface GeneratedImageEmbodiment {
  verdict: 'same_me' | 'drifted' | 'different_person';
  framing?: string;
  note?: string;
  referenceId?: string;
  referenceDescription?: string;
  reviewedAt?: string;
}

export interface GeneratedImageConversationLink {
  channelId?: string;
  channelType?: string;
  turnId?: string;
  requestId?: string;
  sourceMessageId?: string;
  userSessionEntryId?: number;
  assistantSessionEntryId?: number;
}

export interface GeneratedImageCompanionNoteRef {
  id: string;
  label?: string;
  url?: string;
}

export interface GeneratedImageArtifactRef {
  kind: 'generated_image' | 'shared_image' | 'conversation_turn' | 'companion_note' | 'l0_artifact';
  refId?: string;
  label?: string;
  url?: string;
  localPath?: string;
}

export interface GeneratedImageMeaningfulMoment {
  marked: boolean;
  markedAt: string;
  note?: string;
  conversation?: GeneratedImageConversationLink;
}

export interface GeneratedImagesResponse {
  roots: GeneratedImageRootView[];
  /** All images the filter matches; `images` is one page of them. */
  total: number;
  images: GeneratedImageView[];
  /** Asks for the next page, and is missing on the last one. */
  nextCursor?: string;
}

export interface GeneratedImagesFilter {
  tags?: string[];
  favorite?: boolean;
  meaningful?: boolean;
  milestone?: boolean;
  q?: string;
}

export type ImageReferencePhoto = CanonicalImageReferencePhoto;

export interface ImageReferenceListResponse {
  defaultReferenceId?: string;
  references: ImageReferencePhoto[];
}

export interface ImageReferenceMutationResponse {
  ok: boolean;
  reference: ImageReferencePhoto;
}

export interface GeneratedImageUpdateResponse {
  ok: boolean;
  image: GeneratedImageView;
}

export function listGeneratedImages(
  input: GeneratedImagesFilter & { cursor?: string } = {},
): Promise<GeneratedImagesResponse> {
  const params = new URLSearchParams();
  if (input.tags?.length) params.set('tags', input.tags.join(','));
  if (input.favorite !== undefined) params.set('favorite', String(input.favorite));
  if (input.meaningful !== undefined) params.set('meaningful', String(input.meaningful));
  if (input.milestone !== undefined) params.set('milestone', String(input.milestone));
  if (input.q?.trim()) params.set('q', input.q.trim());
  if (input.cursor) params.set('cursor', input.cursor);
  return apiGet<GeneratedImagesResponse>(withQuery('/api/admin/images/generated', params));
}

export function updateGeneratedImage(
  id: string,
  input: {
    favorite?: boolean;
    tags?: string[];
    meaningfulMoment?: {
      marked: boolean;
      note?: string;
    };
    autobiography?: {
      narrative?: string;
      emotionalContext?: string;
      milestone?: { marked: boolean; label?: string };
      clear?: boolean;
      allowOverwriteCompanionAuthored?: boolean;
    };
    conversation?: GeneratedImageConversationLink;
    companionNoteRefs?: GeneratedImageCompanionNoteRef[];
    artifactRefs?: GeneratedImageArtifactRef[];
  }
): Promise<GeneratedImageUpdateResponse> {
  return apiPatch<GeneratedImageUpdateResponse>(
    `/api/admin/images/generated/${encodeURIComponent(id)}`,
    input
  );
}

export function listImageReferences(): Promise<ImageReferenceListResponse> {
  return apiGet<ImageReferenceListResponse>('/api/admin/image-references');
}

export function uploadImageReference(
  file: File,
  input: {
    description?: string;
    tags?: string[];
    setDefault?: boolean;
  } = {}
): Promise<ImageReferenceMutationResponse> {
  const params = new URLSearchParams();
  if (input.description?.trim()) params.set('description', input.description.trim());
  if (input.tags?.length) params.set('tags', input.tags.join(','));
  if (input.setDefault) params.set('setDefault', 'true');
  const form = new FormData();
  form.append('file', file);
  return apiPostMultipart<ImageReferenceMutationResponse>(
    withQuery('/api/admin/image-references/upload', params),
    form
  );
}

export function updateImageReference(
  id: string,
  input: {
    description?: string;
    tags?: string[];
    setDefault?: boolean;
  }
): Promise<ImageReferenceMutationResponse> {
  return apiPatch<ImageReferenceMutationResponse>(
    `/api/admin/image-references/${encodeURIComponent(id)}`,
    input
  );
}

export function setDefaultImageReference(id: string): Promise<ImageReferenceMutationResponse> {
  return apiPost<ImageReferenceMutationResponse>(
    `/api/admin/image-references/${encodeURIComponent(id)}/default`
  );
}

export function deleteImageReference(id: string): Promise<{ ok: boolean }> {
  return apiDelete<{ ok: boolean }>(`/api/admin/image-references/${encodeURIComponent(id)}`);
}
