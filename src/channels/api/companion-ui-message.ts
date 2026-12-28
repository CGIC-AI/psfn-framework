import type { CompanionUiActionFrame } from '../../boundary/fleet-auth/companion-ui-action.js';
import { DERIVED_ATTACHMENT_CONTEXT_BOUNDARY } from '../../shared/tools/explicit-tool-request.js';
import type { OpenAIMessageContent } from './types.js';

/** Build parts solely from the verified frame, never from independent client metadata. */
export function companionMessageContent(content: string, frame: CompanionUiActionFrame): OpenAIMessageContent {
  if (!('attachments' in frame.body) || !frame.body.attachments) return content;
  const parts: Exclude<OpenAIMessageContent, string> = [{ type: 'text', text: content }];
  for (const { name, mimeType, data } of frame.body.attachments) {
    if (mimeType.startsWith('image/')) parts.push({ type: 'image', data, mimeType, name });
    else parts.push({ type: 'file', file: { filename: name, file_data: 'data:' + mimeType + ';base64,' + data } });
  }
  return parts;
}

/** The extracted document, its storage paths and any model notes are private context. */
export function visibleQuestion(content: string): string {
  const start = content.indexOf(DERIVED_ATTACHMENT_CONTEXT_BOUNDARY);
  return start < 0 ? content : content.slice(0, start).trimEnd();
}
