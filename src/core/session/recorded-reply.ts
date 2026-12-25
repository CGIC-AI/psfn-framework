import type { Attachment } from '../../shared/contracts/runtime.js';
import { isRecord } from '../../shared/utils/types.js';
import { isRuntimeAuthoredFallbackSessionEntry } from './runtime-fallback-provenance.js';
import type { SessionEntry } from './types.js';

const SESSION_METADATA_REPLY_ATTACHMENT_NAMES_KEY = 'replyAttachmentNames';

/** What she answered to one message, as far as the session kept it. */
export interface RecordedReply {
  content: string;
  /** Attachments the reply had. The session keeps their names, not the files. */
  attachmentNames: string[];
}

export function buildSessionMetadataWithReplyAttachments(
  existingMetadata: string | undefined,
  attachments: readonly Attachment[],
): string {
  return JSON.stringify({
    ...(existingMetadata ? JSON.parse(existingMetadata) as Record<string, unknown> : {}),
    [SESSION_METADATA_REPLY_ATTACHMENT_NAMES_KEY]: attachments.map(attachment => attachment.name),
  });
}

/** Null when there is no reply of hers, which includes a notice the runtime wrote in its place. */
export function readRecordedReply(entry: SessionEntry | null): RecordedReply | null {
  if (!entry || isRuntimeAuthoredFallbackSessionEntry(entry)) return null;
  const metadata: unknown = entry.metadata ? JSON.parse(entry.metadata) : undefined;
  const names = isRecord(metadata) ? metadata[SESSION_METADATA_REPLY_ATTACHMENT_NAMES_KEY] : undefined;
  return {
    content: entry.content,
    attachmentNames: Array.isArray(names) ? names.map(String) : [],
  };
}
