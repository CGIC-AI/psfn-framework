import {
  COMPANION_UPLOAD_BYTES, COMPANION_UPLOAD_COUNT, matchesUploadType, uploadProblem, uploadType, type CompanionUpload,
} from '../../shared/contracts/companion-attachments.js';
import { hasExactKeys, isRecord } from '../../shared/utils/types.js';

/** Admit only canonical inline bytes. Never include names or data in protocol errors. */
export function parseCompanionUploads(value: unknown): readonly CompanionUpload[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > COMPANION_UPLOAD_COUNT) return;
  const sizes: Array<{ name: string; size: number }> = [];
  const uploads: CompanionUpload[] = [];
  for (const file of value as unknown[]) {
    if (!isRecord(file) || !hasExactKeys(file, ['name', 'mimeType', 'data'])) return;
    const { name, mimeType, data } = file;
    if (typeof name !== 'string' || typeof mimeType !== 'string' || typeof data !== 'string'
      || uploadType(name) !== mimeType || data.length > Math.ceil(COMPANION_UPLOAD_BYTES / 3) * 4) return;
    const bytes = Buffer.from(data, 'base64');
    sizes.push({ name, size: bytes.length });
    if (uploadProblem(sizes) || bytes.toString('base64') !== data || !matchesUploadType(bytes, mimeType)) return;
    uploads.push(Object.freeze({ name, mimeType, data }));
  }
  return Object.freeze(uploads);
}
