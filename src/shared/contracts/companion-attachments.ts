/** The picker and the authenticated socket share a closed list of inline file formats. */
const formats = new Map([
  ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['png', 'image/png'], ['webp', 'image/webp'], ['gif', 'image/gif'],
  ['pdf', 'application/pdf'], ['txt', 'text/plain'], ['md', 'text/markdown'], ['markdown', 'text/markdown'], ['csv', 'text/csv'],
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['mp4', 'video/mp4'], ['m4v', 'video/mp4'], ['mov', 'video/quicktime'], ['webm', 'video/webm'],
]);

/** Ephemeral media for one tool-free completion. Never a history message or a remote URL. */
export interface CompanionVideo {
  mimeType: 'video/mp4' | 'video/quicktime' | 'video/webm';
  data: string;
}

export interface CompanionUpload {
  readonly name: string;
  readonly mimeType: string;
  /** Standard base64. The MIME type and filename travel separately. */
  readonly data: string;
}

export const COMPANION_UPLOAD_BYTES = 16 * 1024 * 1024;
export const COMPANION_UPLOAD_COUNT = 4;
export const COMPANION_FILE_ACCEPT = [...formats.keys()].map(format => '.' + format).join(',');

export function uploadType(name: string): string | undefined {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || name.length > 180 || name !== name.trim() || /[\\/:\p{Cc}\p{Cf}]/u.test(name)) return;
  return formats.get(name.slice(dot + 1).toLowerCase());
}

export function uploadProblem(files: readonly { name: string; size: number }[]): string | undefined {
  if (files.length > COMPANION_UPLOAD_COUNT) return 'Choose up to four files per message.';
  let total = 0;
  let videos = 0;
  for (const file of files) {
    const type = uploadType(file.name);
    if (!type) return 'Choose photos, videos, PDF, text, Markdown, CSV, DOCX, XLSX or PPTX files.';
    if (!file.size) return 'This file is empty.';
    if (type.startsWith('image/') && file.size > COMPANION_UPLOAD_BYTES / 2) return 'Each image must be 8 MB or smaller.';
    if (type.startsWith('text/') && file.size > COMPANION_UPLOAD_BYTES / 4) return 'Text and CSV files must be 4 MB or smaller.';
    if (type.startsWith('video/') && ++videos > 1) return 'Send one video per message.';
    total += file.size;
  }
  if (total > COMPANION_UPLOAD_BYTES) return 'Choose up to 16 MB total. Trim longer videos before sending.';
  return undefined;
}

/** The document faculty also inspects archive entries and screens extracted text before use. */
export function matchesUploadType(bytes: Uint8Array, type: string): boolean {
  const head = String.fromCharCode(...bytes.subarray(0, 16));
  switch (type) {
    case 'image/jpeg': return head.startsWith('\xff\xd8\xff');
    case 'image/png': return head.startsWith('\x89PNG\r\n\x1a\n');
    case 'image/webp': return head.startsWith('RIFF') && head.startsWith('WEBP', 8);
    case 'image/gif': return head.startsWith('GIF87a') || head.startsWith('GIF89a');
    case 'application/pdf': return head.startsWith('%PDF-');
    case 'video/quicktime':
    case 'video/mp4': {
      if (!head.startsWith('ftyp', 4)) return false;
      const box = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
      // The file-type box has a header, major brand and minor version, followed by video data.
      return box >= 16 && box < bytes.byteLength && !/^(?:heic|mif1|avif)$/u.test(head.slice(8, 12));
    }
    case 'video/webm': return head.startsWith('\x1a\x45\xdf\xa3');
    default:
      if (type.startsWith('application/vnd.openxmlformats-')) return head.startsWith('PK\x03\x04');
      if (!type.startsWith('text/') || bytes.includes(0) || head.startsWith('#!') || head.startsWith('MZ')
        || head.startsWith('\x7fELF') || head.startsWith('PK\x03\x04')) return false;
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return true;
      } catch { return false; }
  }
}
