import type { ContactStorePort } from '../../core/contacts/contact-store-port.js';
import type { SessionManager } from '../../core/session/manager.js';
import type { BrowserSessionAttachmentSnapshot } from '../../shared/contracts/browser-session-attachment.js';
import type { OwnConversation } from '../../shared/contracts/own-conversation.js';
import type { SubstrateMessage, TurnRecord } from '../../shared/contracts/runtime.js';
import { createComponentLogger } from '../../shared/logger.js';
import { COMPANION_UI_PROTOCOL_LIMITS } from '../../boundary/fleet-auth/companion-ui-action.js';
import { DERIVED_ATTACHMENT_CONTEXT_BOUNDARY } from '../../shared/tools/explicit-tool-request.js';

const log = createComponentLogger('CompanionUiThreadHistory');

/** The extracted document, its storage paths and any model notes are private context. */
export function visibleQuestion(content: string): string {
  const start = content.indexOf(DERIVED_ATTACHMENT_CONTEXT_BOUNDARY);
  return start < 0 ? content : content.slice(0, start).trimEnd();
}

export interface CompanionUiThreadHistoryMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly createdAt: number;
  /** The companion has this message and is not done with it: a reply may still come. */
  readonly pending?: true;
}

export type UnsettledThreadMessage = Pick<SubstrateMessage, 'id' | 'channelId' | 'content' | 'timestamp'>;

type BrowserHistorySessions = Pick<SessionManager, 'resolveSessionForIngress'>
  & Partial<Pick<SessionManager, 'createCapturedSessionReads'>>;

interface SignedBrowserHistory {
  attachment: BrowserSessionAttachmentSnapshot;
  contacts: Pick<ContactStorePort, 'getById'> | null;
}

/**
 * Call only after the agent has verified the signed browser frame. Restrict the
 * bond to the two exact identities in that assertion. Only the session owner
 * can prove that any of the candidate Discord channels really are their DMs.
 */
export async function resolveBrowserDiscordConversation(
  sessions: BrowserHistorySessions,
  contacts: SignedBrowserHistory['contacts'],
  attachment: BrowserSessionAttachmentSnapshot,
): Promise<OwnConversation | undefined> {
  const { actor, channel } = attachment;
  if (!sessions.createCapturedSessionReads || !contacts || actor.operator.role === 'guest') return undefined;
  const contact = await contacts.getById(actor.contact.contactId);
  if (!contact || contact.id !== actor.contact.contactId || contact.archivedAt) return undefined;

  const currentIdentity = { channel: 'companion-ui', userId: actor.principalId };
  const bondedIdentities = [currentIdentity, {
    channel: actor.providerSubject.provider, userId: actor.providerSubject.subjectId,
  }];
  if (!bondedIdentities.every(identity => contact.channels?.some(link => (
    link.bonded === true && link.channel === identity.channel && link.userId === identity.userId
  )))) return undefined;

  const conversationChannelIds = (contact.conversationChannels ?? [])
    .filter(link => link.channel === 'discord' && /^\d{15,22}$/u.test(link.channelId))
    .map(link => link.channelId);
  if (!conversationChannelIds.length) return undefined;

  const reads = sessions.createCapturedSessionReads({
    sourceChannelId: channel.id, logicalSessionId: sessions.resolveSessionForIngress(channel.id),
  });
  return await reads.run(() => reads.resolveOwnConversation({
    scope: reads.resolveConversationScope({
      channelMeta: { isDirectMessage: true, privacyLevel: 'private' },
      contact: { contactId: contact.id },
      recentSpeakers: [{ authorId: actor.principalId, name: 'Authenticated cluster human' }],
      resolvedSpeakerContactCount: 1,
    }),
    bond: { currentIdentity, bondedIdentities, conversationChannelIds, trustLevel: contact.trustLevel },
  }));
}

async function readDiscordTurns(
  sessions: BrowserHistorySessions & Pick<SessionManager, 'getSourceTurnRecordsInHistoryWindow'>,
  { contacts, attachment }: SignedBrowserHistory,
): Promise<TurnRecord[]> {
  try {
    const own = await resolveBrowserDiscordConversation(sessions, contacts, attachment);
    if (!own) return [];
    const turns = await Promise.all(own.slice(1).map(async ({ channelId, sessionIds }) => {
      const records = await sessions.getSourceTurnRecordsInHistoryWindow(channelId);
      return records.filter(record => record.channelId === channelId && record.channelType === 'discord'
        && record.status === 'completed' && record.channelPrivacy === 'private'
        && record.sessionId !== undefined && sessionIds.includes(record.sessionId)
        && record.userMessage.role === 'user' && record.userMessage.authorId === attachment.actor.providerSubject.subjectId);
    }));
    // A reset while reading the transcript invalidates the proof for that session.
    if (own.some(({ channelId, sessionIds }) => sessions.resolveSessionForIngress(channelId) !== sessionIds[0])) return [];
    return turns.flat();
  } catch (error) {
    // Leave the signed-in thread usable without logging message content or identities.
    log.warn('Could not read bonded private messages for the signed-in thread', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return [];
  }
}

/** What the result frame needs besides the messages, with the longest request id. */
const FRAME_ENVELOPE_BYTES = 512;

/**
 * Bounded main-thread transcript for one already-authorized Companion UI
 * caller (psfn-framework-jtr6e). The caller passes the exact source channel
 * its own turns are written to; it never comes from the browser. The read is
 * the durable TurnRecord window (tombstoned turns are already excluded) of
 * that channel and a signed-in person's proven, bonded Discord DMs. It is
 * sized by the companion's owned session-history window per source
 * and cut newest-first at the protocol frame bound, returned oldest first. A
 * message larger than the reply ceiling is omitted: the browser rejects such
 * a reply on the live path, so it was never displayed. Failed turns are
 * omitted as well, except one that the person ended: what they had said still
 * stands on their page, and what they had seen of her answer.
 *
 * `unsettled` are the messages, of any channel, whose turn has not ended. A
 * browser that lost its connection or was reloaded in the middle of a reply
 * learns from them that the reply is still coming.
 */
export async function readCompanionUiThreadHistory(
  sessions: BrowserHistorySessions & Pick<SessionManager, 'getSourceTurnRecordsInHistoryWindow'>,
  sourceChannelId: string,
  unsettled: Iterable<UnsettledThreadMessage>,
  browser?: SignedBrowserHistory,
): Promise<readonly CompanionUiThreadHistoryMessage[]> {
  // Before the records: a turn that ends in between is then in both, not in neither.
  const waiting = [...unsettled].filter(message => message.channelId === sourceChannelId);
  const records = await sessions.getSourceTurnRecordsInHistoryWindow(sourceChannelId);
  const recorded = new Set(records.map(record => record.userMessage.sourceMessageId));
  const discord = browser?.attachment.channel.id === sourceChannelId ? await readDiscordTurns(sessions, browser) : [];
  const pending = waiting
    .filter(message => !recorded.has(message.id))
    .map(message => [{
      role: 'user', content: message.content, timestamp: message.timestamp.getTime(), pending: true as const,
    }]);
  // A thread is answered in order, so whatever is still pending is the newest.
  const turnsNewestFirst = [
    ...pending.reverse(),
    ...records.concat(discord)
      .filter(record => record.status === 'completed'
        || record.calledOff === 'withdrawn' || record.calledOff === 'client_disconnected')
      .sort((left, right) => right.startedAt - left.startedAt)
      // What she had written of a withdrawn answer went from the page with it.
      .map(record => [record.calledOff === 'withdrawn' ? undefined : record.assistantMessage, record.userMessage]),
  ];
  const newestFirst: CompanionUiThreadHistoryMessage[] = [];
  let room = COMPANION_UI_PROTOCOL_LIMITS.maxFrameBytes - FRAME_ENVELOPE_BYTES;
  for (const messages of turnsNewestFirst) {
    const turn = messages
      .filter((message): message is NonNullable<typeof message> => message !== undefined)
      .map(message => message.role === 'user' ? { ...message, content: visibleQuestion(message.content) } : message)
      .filter(message => (message.role === 'user' || message.role === 'assistant')
        && message.content.length > 0
        && message.content.length <= COMPANION_UI_PROTOCOL_LIMITS.maxTextCharacters)
      .map(message => Object.freeze({
        role: message.role as 'user' | 'assistant',
        content: message.content,
        createdAt: message.timestamp,
        ...('pending' in message ? { pending: message.pending } : {}),
      }));
    // As the frame carries them: encoded, and with a separator each.
    room -= turn.reduce((total, message) => total + Buffer.byteLength(JSON.stringify(message)) + 1, 0);
    if (room < 0) break;
    newestFirst.push(...turn);
  }
  return Object.freeze(newestFirst.reverse());
}
