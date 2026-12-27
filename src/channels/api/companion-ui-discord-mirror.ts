import { GATEWAY_RPC_INBOUND_FRAMES } from '../../boundary/gateway/transport-flow-limits.js';
import type { ContactStorePort } from '../../core/contacts/contact-store-port.js';
import type { SessionManager } from '../../core/session/manager.js';
import {
  isBrowserSessionAttachmentSnapshot,
  type BrowserSessionAttachmentSnapshot,
} from '../../shared/contracts/browser-session-attachment.js';
import { createComponentLogger } from '../../shared/logger.js';
import type { CompanionId } from '../../shared/routing/companion-id.js';
import type { CompanionUiChannelConfig } from '../backplane/config.js';
import { resolveBrowserDiscordConversation } from './companion-ui-thread-history.js';

const log = createComponentLogger('CompanionUiDiscordMirror');

export interface BrowserConversationCopy {
  attachment: BrowserSessionAttachmentSnapshot;
  question: string;
  reply: string;
}

interface MirrorOptions {
  companionId: CompanionId;
  config: CompanionUiChannelConfig;
  sessions: Pick<SessionManager, 'resolveSessionForIngress' | 'createCapturedSessionReads'>;
  contacts: Pick<ContactStorePort, 'getById'>;
  send(channelId: string, content: string, expectedDmRecipient: string): Promise<void>;
}

/**
 * Only called for completed, signed browser exchanges. Queue text in memory
 * so Discord never holds up a voice response. Resolve the bond at delivery,
 * then require Discord to independently verify the one-to-one recipient.
 * No history replay or retry after a possibly partial send.
 */
export function createBrowserDiscordMirror({
  companionId, config, sessions, contacts, send,
}: MirrorOptions): ((turn: BrowserConversationCopy) => void) | undefined {
  if (config.mirrorToOwnerDiscordFor !== companionId || config.channelPrivacy !== 'private') return undefined;
  let tail = Promise.resolve();
  let pending = 0;
  return ({ attachment, question, reply }) => {
    if (!isBrowserSessionAttachmentSnapshot(attachment) || attachment.actor.companionId !== companionId
      || attachment.actor.operator.role !== 'owner' || !reply.trim()) return;
    // At most one gateway ingress window of discord.send calls is retained.
    if (pending >= GATEWAY_RPC_INBOUND_FRAMES) {
      log.warn('Discord copy queue is full. Skipping this exchange.');
      return;
    }
    pending++;
    tail = tail.then(async () => {
      const own = await resolveBrowserDiscordConversation(sessions, contacts, attachment);
      const target = own?.[1]?.channelId;
      if (own?.length !== 2 || own[0]?.channelId !== attachment.channel.id
        || !target || !/^[1-9][0-9]{16,19}$/u.test(target)
        || own.some(({ channelId, sessionIds }) => sessions.resolveSessionForIngress(channelId) !== sessionIds[0])) {
        return;
      }
      const user = question.trim() ? `**You**\n${question.trim()}\n\n` : '';
      await send(target, `${user}**Companion**\n${reply.trim()}`, attachment.actor.providerSubject.subjectId);
    }).catch(() => {
      // A Discord error may contain the outgoing message.
      log.warn('Could not verify or deliver a private Discord copy.');
    }).finally(() => { pending--; });
  };
}
