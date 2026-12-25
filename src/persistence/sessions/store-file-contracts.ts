export interface SessionFileSeed {
  timestamp: number;
  authorId?: string;
  authorName?: string;
}

export const IMPORT_MANIFEST_FILENAME = '_import_manifest.jsonl';
export const READABLE_SESSION_FILENAME = /^\d{8}_[a-z0-9-]+_[a-z0-9-]+_\d{6}\.jsonl$/;
export const ROLLED_SESSION_FILENAME = /^(\d{8}_[a-z0-9-]+_[a-z0-9-]+_\d{6})\.segment-(\d{4})\.jsonl$/;

/**
 * The channel part of a session file name; its rolled and sealed parts carry it
 * too. Null for a name from before the names said what is in the file.
 */
export function sessionFilenameChannelSlug(filename: string): string | null {
  return /^\d{8}_([a-z0-9-]+)_[a-z0-9-]+_\d{6}\./u.exec(filename)?.[1] ?? null;
}

/** Sanitize a channelId into a safe filename component using strict allowlist. */
export function sanitizeChannelId(channelId: string): string {
  return channelId.replace(/[^a-zA-Z0-9._-]/g, (ch) => {
    // encodeURIComponent produces %XX sequences using UTF-8 byte encoding
    // This handles multi-byte unicode correctly (e.g. € → %E2%82%AC)
    return encodeURIComponent(ch);
  });
}

/** Reverse sanitizeChannelId: decode %XX hex sequences back to original characters. */
export function unsanitizeChannelId(filename: string): string {
  return decodeURIComponent(filename);
}

export function toSlug(value: string, maxLength: number): string {
  const normalized = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');

  if (!normalized) return 'unknown';
  const sliced = normalized.slice(0, maxLength).replace(/-+$/, '');
  return sliced || 'unknown';
}

export function formatDateUTC(timestamp: number): string {
  const date = new Date(timestamp);
  const year = date.getUTCFullYear().toString().padStart(4, '0');
  const month = (date.getUTCMonth() + 1).toString().padStart(2, '0');
  const day = date.getUTCDate().toString().padStart(2, '0');
  return `${year}${month}${day}`;
}
