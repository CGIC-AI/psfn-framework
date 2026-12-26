import type { SessionManager } from '../../core/session/manager.js';
import type { SubstrateMessage } from '../../shared/contracts/runtime.js';
import { COMPANION_UI_PROTOCOL_LIMITS } from '../../boundary/fleet-auth/companion-ui-action.js';

export interface CompanionUiThreadHistoryMessage {
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly createdAt: number;
  /** The companion has this message and is not done with it: a reply may still come. */
  readonly pending?: true;
}

export type UnsettledThreadMessage = Pick<SubstrateMessage, 'id' | 'channelId' | 'content' | 'timestamp'>;

/** What the result frame needs besides the messages, with the longest request id. */
const FRAME_ENVELOPE_BYTES = 512;

/**
 * Bounded main-thread transcript for one already-authorized Companion UI
 * caller (psfn-framework-jtr6e). The caller passes the exact source channel
 * its own turns are written to; it never comes from the browser. The read is
 * the durable TurnRecord window (tombstoned turns are already excluded) of
 * that channel only, sized by the companion's owned session-history window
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
  sessions: Pick<SessionManager, 'getSourceTurnRecordsInHistoryWindow'>,
  sourceChannelId: string,
  unsettled: Iterable<UnsettledThreadMessage>,
): Promise<readonly CompanionUiThreadHistoryMessage[]> {
  // Before the records: a turn that ends in between is then in both, not in neither.
  const waiting = [...unsettled].filter(message => message.channelId === sourceChannelId);
  const records = await sessions.getSourceTurnRecordsInHistoryWindow(sourceChannelId);
  const recorded = new Set(records.map(record => record.userMessage.sourceMessageId));
  const pending = waiting
    .filter(message => !recorded.has(message.id))
    .map(message => [{
      role: 'user', content: message.content, timestamp: message.timestamp.getTime(), pending: true as const,
    }]);
  // A thread is answered in order, so whatever is still pending is the newest.
  const turnsNewestFirst = [
    ...pending.reverse(),
    ...records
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
