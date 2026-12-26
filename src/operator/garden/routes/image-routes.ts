import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { ifNoneMatchSatisfied, sendJson } from '../../../channels/backplane/http/primitives.js';
import { handleMultipartUpload } from '../multipart.js';
import { parseAdminJsonBody } from '../request-body.js';
import { parseRequestUrl } from '../request-url.js';
import { exactPath, paramWithSuffix, prefixedParamPath } from '../route-matchers.js';
import type {
  AdminGeneratedImageArtifactRef,
  AdminGeneratedImageAutobiographyInput,
  AdminGeneratedImageCompanionNoteRef,
  AdminGeneratedImageConversationLink,
  AdminGeneratedImageListQuery,
  AdminGeneratedImageUpdateInput,
  AdminImagesService,
  AdminOpenedGeneratedImage,
} from '../services/types.js';
import { decodeGeneratedImageCursor } from '../services/generated-image-pages.js';
import type { AdminAuditDecision } from '../types.js';
import { ADMIN_DYNAMIC_JSON_HEADERS, sendInternalError, toSanitizedMessage } from './shared.js';
import type { AdminApiRoute, AdminAuditTimelineAppender, AdminBodyReader } from './types.js';
import { isSensitivityLevel } from '../../../shared/contracts/artifact-sensitivity.js';
import { createComponentLogger } from '../../../shared/logger.js';
import { contentOf, reasonWithoutPath } from '../../../shared/utils/contained-file.js';
import { isRecord } from '../../../shared/utils/types.js';

const log = createComponentLogger('GardenImages');

/**
 * The address names a place in the companion's own folder, and she may put another image there. So a browser that
 * has one asks again, and hears that nothing has changed.
 */
async function sendGeneratedImage(
  req: IncomingMessage,
  res: ServerResponse,
  { contentType, file, fileName }: AdminOpenedGeneratedImage,
): Promise<void> {
  const { ino, mtimeMs, size } = file.stats;
  const etag = `W/"${ino}-${size}-${mtimeMs}"`;
  const headers = { 'Cache-Control': 'private, max-age=60', ETag: etag };
  try {
    if (ifNoneMatchSatisfied(req.headers['if-none-match'], etag)) {
      res.writeHead(304, headers).end();
      return;
    }
    res.writeHead(200, {
      ...headers,
      'Content-Type': contentType,
      'Content-Length': size,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    });
    await pipeline(contentOf(file), res);
  } finally {
    await file.handle.close();
  }
}

function sendImageBlob(
  res: ServerResponse,
  blob: { fileName: string; contentType: string; data: Buffer },
): void {
  res.writeHead(200, {
    'Content-Type': blob.contentType,
    'Content-Length': blob.data.length,
    'Cache-Control': 'private, max-age=60',
    'Content-Disposition': `inline; filename="${blob.fileName.replaceAll('"', '')}"`,
  });
  res.end(blob.data);
}

function parseReferenceTagsQuery(value: string | null): string[] {
  return value?.split(',').map((tag) => tag.trim()).filter(Boolean) ?? [];
}

function parseBooleanQuery(value: string | null): boolean | undefined {
  if (value === null) return undefined;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes'].includes(normalized)) return true;
  if (['0', 'false', 'no'].includes(normalized)) return false;
  return undefined;
}

function parseGeneratedImagesQuery(
  req: Parameters<AdminApiRoute['handle']>[0],
): AdminGeneratedImageListQuery | null {
  const url = parseRequestUrl(req, '/api/admin/images/generated');
  const cursor = url.searchParams.get('cursor');
  const after = cursor === null ? undefined : decodeGeneratedImageCursor(cursor);
  if (after === null) return null;
  return {
    ...(parseReferenceTagsQuery(url.searchParams.get('tags')).length > 0
      ? { tags: parseReferenceTagsQuery(url.searchParams.get('tags')) }
      : {}),
    ...(parseBooleanQuery(url.searchParams.get('favorite')) !== undefined
      ? { favorite: parseBooleanQuery(url.searchParams.get('favorite')) }
      : {}),
    ...(parseBooleanQuery(url.searchParams.get('meaningful')) !== undefined
      ? { meaningful: parseBooleanQuery(url.searchParams.get('meaningful')) }
      : {}),
    ...(parseBooleanQuery(url.searchParams.get('milestone')) !== undefined
      ? { milestone: parseBooleanQuery(url.searchParams.get('milestone')) }
      : {}),
    ...(url.searchParams.get('q')?.trim() ? { search: url.searchParams.get('q')!.trim() } : {}),
    ...(after ? { after } : {}),
  };
}

function parseSetDefaultQuery(value: string | null): boolean {
  return value === '1' || value === 'true' || value === 'yes';
}

function statusFromReferenceError(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('not found') ? 404 : 400;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseConversationLink(value: unknown): AdminGeneratedImageConversationLink | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  return {
    ...(stringValue(record.channelId) !== undefined ? { channelId: stringValue(record.channelId) } : {}),
    ...(stringValue(record.channelType) !== undefined ? { channelType: stringValue(record.channelType) } : {}),
    ...(stringValue(record.turnId) !== undefined ? { turnId: stringValue(record.turnId) } : {}),
    ...(stringValue(record.requestId) !== undefined ? { requestId: stringValue(record.requestId) } : {}),
    ...(stringValue(record.sourceMessageId) !== undefined ? { sourceMessageId: stringValue(record.sourceMessageId) } : {}),
    ...(numberValue(record.userSessionEntryId) !== undefined ? { userSessionEntryId: numberValue(record.userSessionEntryId) } : {}),
    ...(numberValue(record.assistantSessionEntryId) !== undefined ? { assistantSessionEntryId: numberValue(record.assistantSessionEntryId) } : {}),
  };
}

function parseCompanionNoteRefs(value: unknown): AdminGeneratedImageCompanionNoteRef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((entry): entry is Record<string, unknown> => (
      entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    ))
    .map((entry) => ({
      ...(stringValue(entry.id) !== undefined ? { id: stringValue(entry.id)! } : { id: '' }),
      ...(stringValue(entry.label) !== undefined ? { label: stringValue(entry.label) } : {}),
      ...(stringValue(entry.url) !== undefined ? { url: stringValue(entry.url) } : {}),
    }))
    .filter((entry) => entry.id.trim().length > 0);
}

function parseArtifactRefs(value: unknown): AdminGeneratedImageArtifactRef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((entry): entry is Record<string, unknown> => (
      entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    ))
    .map((entry) => ({
      kind: entry.kind,
      ...(stringValue(entry.refId) !== undefined ? { refId: stringValue(entry.refId) } : {}),
      ...(stringValue(entry.label) !== undefined ? { label: stringValue(entry.label) } : {}),
      ...(stringValue(entry.url) !== undefined ? { url: stringValue(entry.url) } : {}),
      ...(stringValue(entry.localPath) !== undefined ? { localPath: stringValue(entry.localPath) } : {}),
    }))
    .filter((entry): entry is AdminGeneratedImageArtifactRef => (
      entry.kind === 'generated_image'
      || entry.kind === 'shared_image'
      || entry.kind === 'conversation_turn'
      || entry.kind === 'companion_note'
      || entry.kind === 'l0_artifact'
    ));
}

function parseAutobiographyInput(value: unknown): AdminGeneratedImageAutobiographyInput | undefined {
  if (!isRecord(value)) return undefined;
  // Authorship is never parsed from the operator request body: it is derived from the
  // editing principal by the service (charter 8.2). The admin surface is operator-principal.
  let milestone: AdminGeneratedImageAutobiographyInput['milestone'];
  if (isRecord(value.milestone) && typeof value.milestone.marked === 'boolean') {
    milestone = {
      marked: value.milestone.marked,
      ...(stringValue(value.milestone.label) !== undefined ? { label: stringValue(value.milestone.label) } : {}),
    };
  }
  return {
    ...(stringValue(value.narrative) !== undefined ? { narrative: stringValue(value.narrative) } : {}),
    ...(stringValue(value.emotionalContext) !== undefined ? { emotionalContext: stringValue(value.emotionalContext) } : {}),
    ...(milestone ? { milestone } : {}),
    ...(typeof value.clear === 'boolean' ? { clear: value.clear } : {}),
    ...(typeof value.allowOverwriteCompanionAuthored === 'boolean'
      ? { allowOverwriteCompanionAuthored: value.allowOverwriteCompanionAuthored }
      : {}),
  };
}

function parseGeneratedImageUpdatePayload(payload: Record<string, unknown>): AdminGeneratedImageUpdateInput {
  const meaningfulMoment = payload.meaningfulMoment;
  const parsedMeaningfulMoment = meaningfulMoment !== undefined
    && meaningfulMoment !== null
    && typeof meaningfulMoment === 'object'
    && !Array.isArray(meaningfulMoment)
    ? meaningfulMoment as Record<string, unknown>
    : undefined;
  const sensitivityContestValue = payload.sensitivityContest;
  let sensitivityContest: AdminGeneratedImageUpdateInput['sensitivityContest'];
  if (sensitivityContestValue !== undefined) {
    if (!isRecord(sensitivityContestValue)) {
      throw new Error('sensitivityContest must be an object');
    }
    const reason = stringValue(sensitivityContestValue.reason)?.trim() ?? '';
    if (!isSensitivityLevel(sensitivityContestValue.sensitivity) || !reason) {
      throw new Error('sensitivityContest requires a valid sensitivity and non-empty reason');
    }
    sensitivityContest = { sensitivity: sensitivityContestValue.sensitivity, reason };
  }
  return {
    ...(typeof payload.favorite === 'boolean' ? { favorite: payload.favorite } : {}),
    ...(Array.isArray(payload.tags)
      ? { tags: payload.tags.filter((tag): tag is string => typeof tag === 'string') }
      : {}),
    ...(parsedMeaningfulMoment
      && typeof parsedMeaningfulMoment.marked === 'boolean'
      ? {
          meaningfulMoment: {
            marked: parsedMeaningfulMoment.marked,
            ...(stringValue(parsedMeaningfulMoment.note) !== undefined ? { note: stringValue(parsedMeaningfulMoment.note) } : {}),
          },
        }
      : {}),
    ...(payload.autobiography !== undefined
      ? { autobiography: parseAutobiographyInput(payload.autobiography) ?? {} }
      : {}),
    ...(payload.conversation !== undefined ? { conversation: parseConversationLink(payload.conversation) ?? {} } : {}),
    ...(parseCompanionNoteRefs(payload.companionNoteRefs) !== undefined
      ? { companionNoteRefs: parseCompanionNoteRefs(payload.companionNoteRefs) }
      : {}),
    ...(parseArtifactRefs(payload.artifactRefs) !== undefined
      ? { artifactRefs: parseArtifactRefs(payload.artifactRefs) }
      : {}),
    ...(sensitivityContest ? { sensitivityContest } : {}),
  };
}

export function buildAdminImageRoutes(options: {
  imagesService: AdminImagesService;
  appendAuditTimelineEntry?: AdminAuditTimelineAppender;
  withBody: AdminBodyReader;
}): AdminApiRoute[] {
  const { imagesService, appendAuditTimelineEntry, withBody } = options;

  const appendIdentityMutationAudit = (
    decision: AdminAuditDecision,
    narrative: string,
    details: Array<string | null | undefined> = [],
  ): void => {
    appendAuditTimelineEntry?.('identity_edit', decision, narrative, details, 'operator');
  };

  return [
    {
      method: 'GET',
      match: exactPath('/api/admin/images/generated'),
      handle: (req, res) => {
        const query = parseGeneratedImagesQuery(req);
        if (!query) {
          sendJson(res, 400, { error: 'cursor is not one of this list' });
          return;
        }
        imagesService.listGeneratedImages(query).then(
          payload => sendJson(res, 200, payload, ADMIN_DYNAMIC_JSON_HEADERS),
          error => sendInternalError(res, error, 'Failed to list generated images'),
        );
      },
    },
    {
      method: 'GET',
      match: paramWithSuffix('/api/admin/images/generated/', 'id', '/blob'),
      handle: (req, res, { id }) => {
        if (!id) {
          sendJson(res, 400, { error: 'Image id is required' });
          return;
        }
        imagesService.openGeneratedImage(id).then(async (image) => {
          if (image) await sendGeneratedImage(req, res, image);
          else sendJson(res, 404, { error: 'Generated image not found' });
        }).catch((error: unknown) => {
          if (!res.headersSent) sendInternalError(res, error, 'Failed to load generated image');
          else if ((error as NodeJS.ErrnoException).code !== 'ERR_STREAM_PREMATURE_CLOSE') {
            log.warn('A generated image broke off while it was being sent', { reason: reasonWithoutPath(error) });
          }
        });
      },
    },
    {
      method: 'PATCH',
      match: prefixedParamPath('/api/admin/images/generated/', 'id'),
      handle: (req, res, { id }) => {
        if (!id) {
          sendJson(res, 400, { error: 'Image id is required' });
          return;
        }
        withBody(req, res, (body) => {
          const parsed = parseAdminJsonBody(body);
          if (!parsed.ok) {
            sendJson(res, 400, { error: parsed.error });
            return;
          }
          if (!isRecord(parsed.value)) {
            sendJson(res, 400, { error: 'Generated image update payload must be a JSON object' });
            return;
          }
          let update: AdminGeneratedImageUpdateInput;
          try {
            update = parseGeneratedImageUpdatePayload(parsed.value);
          } catch (error) {
            sendJson(res, 400, { error: toSanitizedMessage(error, 'Invalid generated image update') });
            return;
          }
          imagesService.updateGeneratedImage(id, update).then(
            image => sendJson(res, 200, { ok: true, image }, ADMIN_DYNAMIC_JSON_HEADERS),
            error => {
              const safeError = toSanitizedMessage(error, 'Failed to update generated image');
              sendJson(res, safeError.includes('not found') ? 404 : 400, { error: safeError });
            },
          );
        });
      },
    },
    {
      method: 'POST',
      match: paramWithSuffix('/api/admin/images/generated/', 'id', '/promote-reference'),
      handle: (req, res, { id }) => {
        if (!id) {
          sendJson(res, 400, { error: 'Image id is required' });
          return;
        }
        withBody(req, res, (body) => {
          const parsed = parseAdminJsonBody(body);
          if (!parsed.ok) {
            sendJson(res, 400, { error: parsed.error });
            return;
          }
          if (!isRecord(parsed.value)) {
            sendJson(res, 400, { error: 'Promote reference payload must be a JSON object' });
            return;
          }
          const payload = parsed.value;
          const promotionReason = stringValue(payload.promotionReason)?.trim() ?? '';
          if (!promotionReason) {
            sendJson(res, 400, { error: 'promotionReason is required' });
            return;
          }
          imagesService.promoteGeneratedImageToReference(id, {
            promotionReason,
            ...(stringValue(payload.description) !== undefined ? { description: stringValue(payload.description) } : {}),
            ...(Array.isArray(payload.tags)
              ? { tags: payload.tags.filter((tag): tag is string => typeof tag === 'string') }
              : {}),
            ...(typeof payload.setDefault === 'boolean' ? { setDefault: payload.setDefault } : {}),
          }).then(
            reference => {
              appendIdentityMutationAudit(
                'allowed',
                'Operator promoted a generated image into an identity reference slot.',
                [
                  `referenceId=${reference.id}`,
                  `generatedImageId=${id}`,
                  reference.isDefault ? 'default=true' : null,
                ],
              );
              sendJson(res, 201, { ok: true, reference }, ADMIN_DYNAMIC_JSON_HEADERS);
            },
            error => {
              const safeError = toSanitizedMessage(error, 'Failed to promote generated image');
              appendIdentityMutationAudit(
                'denied',
                `Operator reference promotion failed: ${safeError}`,
                [`generatedImageId=${id}`],
              );
              sendJson(res, safeError.includes('not found') ? 404 : 400, { error: safeError });
            },
          );
        });
      },
    },
    {
      method: 'GET',
      match: exactPath('/api/admin/image-references'),
      handle: (_req, res) => {
        imagesService.listReferencePhotos().then(
          payload => sendJson(res, 200, payload, ADMIN_DYNAMIC_JSON_HEADERS),
          error => sendInternalError(res, error, 'Failed to list reference photos'),
        );
      },
    },
    {
      method: 'POST',
      match: exactPath('/api/admin/image-references/upload'),
      handle: (req, res) => {
        const url = parseRequestUrl(req, '/api/admin/image-references/upload');
        handleMultipartUpload(req, res, { maxBytes: 12 * 1024 * 1024 }).then(
          (uploadResult) => {
            if (!uploadResult.ok) {
              const safeError = toSanitizedMessage(uploadResult.error, 'Reference photo upload failed');
              appendIdentityMutationAudit(
                'denied',
                `Operator reference photo upload failed: ${safeError}`,
              );
              sendJson(res, uploadResult.status, { error: safeError });
              return;
            }
            imagesService.addReferencePhoto({
              filename: uploadResult.file.filename,
              contentType: uploadResult.file.contentType,
              data: uploadResult.file.data,
              description: url.searchParams.get('description') ?? undefined,
              tags: parseReferenceTagsQuery(url.searchParams.get('tags')),
              setDefault: parseSetDefaultQuery(url.searchParams.get('setDefault')),
            }).then(
              reference => {
                appendIdentityMutationAudit(
                  'allowed',
                  'Operator uploaded identity reference photo.',
                  [
                    `referenceId=${reference.id}`,
                    reference.isDefault ? 'default=true' : null,
                    reference.tags.length ? `tags=${reference.tags.join(',')}` : null,
                  ],
                );
                sendJson(res, 201, { ok: true, reference }, ADMIN_DYNAMIC_JSON_HEADERS);
              },
              error => {
                const safeError = toSanitizedMessage(error, 'Reference photo upload failed');
                appendIdentityMutationAudit(
                  'denied',
                  `Operator reference photo upload failed: ${safeError}`,
                  [`filename=${uploadResult.file.filename}`],
                );
                sendJson(res, statusFromReferenceError(error), { error: safeError });
              },
            );
          },
          (error) => {
            const safeError = toSanitizedMessage(error, 'Reference photo upload failed unexpectedly');
            appendIdentityMutationAudit(
              'denied',
              `Operator reference photo upload failed: ${safeError}`,
            );
            sendJson(res, 500, { error: safeError });
          },
        );
      },
    },
    {
      method: 'POST',
      match: exactPath('/api/admin/image-references/rollback-default'),
      handle: (req, res) => {
        withBody(req, res, (body) => {
          const parsed = parseAdminJsonBody(body);
          if (!parsed.ok) {
            sendJson(res, 400, { error: parsed.error });
            return;
          }
          const payload = isRecord(parsed.value) ? parsed.value : {};
          const reason = stringValue(payload.reason)?.trim();
          imagesService.rollbackDefaultReferencePhoto(reason ? { reason } : undefined).then(
            reference => {
              appendIdentityMutationAudit(
                'allowed',
                'Operator rolled back the default identity reference photo.',
                [`referenceId=${reference.id}`],
              );
              sendJson(res, 200, { ok: true, reference }, ADMIN_DYNAMIC_JSON_HEADERS);
            },
            error => {
              const safeError = toSanitizedMessage(error, 'Failed to roll back default reference photo');
              appendIdentityMutationAudit(
                'denied',
                `Operator default reference rollback failed: ${safeError}`,
              );
              sendJson(res, statusFromReferenceError(error), { error: safeError });
            },
          );
        });
      },
    },
    {
      method: 'GET',
      match: paramWithSuffix('/api/admin/image-references/', 'id', '/lineage'),
      handle: (_req, res, { id }) => {
        if (!id) {
          sendJson(res, 400, { error: 'Image id is required' });
          return;
        }
        imagesService.getReferenceLineage(id).then(
          lineage => sendJson(res, 200, lineage, ADMIN_DYNAMIC_JSON_HEADERS),
          error => sendJson(res, statusFromReferenceError(error), {
            error: toSanitizedMessage(error, 'Failed to load reference lineage'),
          }),
        );
      },
    },
    {
      method: 'GET',
      match: paramWithSuffix('/api/admin/image-references/', 'id', '/blob'),
      handle: (_req, res, { id }) => {
        if (!id) {
          sendJson(res, 400, { error: 'Image id is required' });
          return;
        }
        imagesService.getReferencePhotoBlob(id).then(
          (blob) => {
            if (!blob) {
              sendJson(res, 404, { error: 'Reference photo not found' });
              return;
            }
            sendImageBlob(res, blob);
          },
          error => sendInternalError(res, error, 'Failed to load reference photo'),
        );
      },
    },
    {
      method: 'POST',
      match: paramWithSuffix('/api/admin/image-references/', 'id', '/default'),
      handle: (_req, res, { id }) => {
        if (!id) {
          sendJson(res, 400, { error: 'Image id is required' });
          return;
        }
        imagesService.setDefaultReferencePhoto(id).then(
          reference => {
            appendIdentityMutationAudit(
              'allowed',
              'Operator set default identity reference photo.',
              [`referenceId=${reference.id}`],
            );
            sendJson(res, 200, { ok: true, reference }, ADMIN_DYNAMIC_JSON_HEADERS);
          },
          error => {
            const safeError = toSanitizedMessage(error, 'Failed to set default reference photo');
            appendIdentityMutationAudit(
              'denied',
              `Operator default reference photo update failed: ${safeError}`,
              [`referenceId=${id}`],
            );
            sendJson(res, statusFromReferenceError(error), { error: safeError });
          },
        );
      },
    },
    {
      method: 'PATCH',
      match: prefixedParamPath('/api/admin/image-references/', 'id'),
      handle: (req, res, { id }) => {
        if (!id) {
          sendJson(res, 400, { error: 'Image id is required' });
          return;
        }
        withBody(req, res, (body) => {
          const parsed = parseAdminJsonBody(body);
          if (!parsed.ok) {
            sendJson(res, 400, { error: parsed.error });
            return;
          }
          if (parsed.value === null || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
            sendJson(res, 400, { error: 'Reference photo update payload must be a JSON object' });
            return;
          }
          const payload = parsed.value as Record<string, unknown>;
          imagesService.updateReferencePhoto(id, {
            ...(typeof payload.description === 'string' ? { description: payload.description } : {}),
            ...(Array.isArray(payload.tags)
              ? { tags: payload.tags.filter((tag): tag is string => typeof tag === 'string') }
              : {}),
            ...(typeof payload.setDefault === 'boolean' ? { setDefault: payload.setDefault } : {}),
          }).then(
            reference => {
              appendIdentityMutationAudit(
                'allowed',
                'Operator updated identity reference photo.',
                [`referenceId=${reference.id}`],
              );
              sendJson(res, 200, { ok: true, reference }, ADMIN_DYNAMIC_JSON_HEADERS);
            },
            error => {
              const safeError = toSanitizedMessage(error, 'Failed to update reference photo');
              appendIdentityMutationAudit(
                'denied',
                `Operator reference photo update failed: ${safeError}`,
                [`referenceId=${id}`],
              );
              sendJson(res, statusFromReferenceError(error), { error: safeError });
            },
          );
        });
      },
    },
    {
      method: 'DELETE',
      match: prefixedParamPath('/api/admin/image-references/', 'id'),
      handle: (_req, res, { id }) => {
        if (!id) {
          sendJson(res, 400, { error: 'Image id is required' });
          return;
        }
        imagesService.deleteReferencePhoto(id).then(
          () => {
            appendIdentityMutationAudit(
              'allowed',
              'Operator deleted identity reference photo.',
              [`referenceId=${id}`],
            );
            sendJson(res, 200, { ok: true }, ADMIN_DYNAMIC_JSON_HEADERS);
          },
          error => {
            const safeError = toSanitizedMessage(error, 'Failed to delete reference photo');
            appendIdentityMutationAudit(
              'denied',
              `Operator reference photo deletion failed: ${safeError}`,
              [`referenceId=${id}`],
            );
            sendJson(res, statusFromReferenceError(error), { error: safeError });
          },
        );
      },
    },
  ];
}
