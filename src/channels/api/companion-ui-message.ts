import type { CompanionUiActionFrame } from '../../boundary/fleet-auth/companion-ui-action.js';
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
