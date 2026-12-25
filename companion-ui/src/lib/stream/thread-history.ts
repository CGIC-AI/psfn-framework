import type { SatelliteHubThreadHistoryEvent } from '../api/client.js';
import type { HubStreamMessage, HubStreamState } from './hub-stream.js';

/** Local IDs of messages restored from the in-session companion memory. */
export const REMEMBERED_ID_PREFIX = 'remembered:';
const HISTORY_ID_PREFIX = 'history:';

/**
 * Hydrate a reconnected main thread from the gateway's authorized durable
 * history (psfn-framework-jtr6e). The server transcript replaces the restored
 * in-memory prefix rather than appending to it; messages this connection
 * produced after the read was requested stay after it. A selected shard owns
 * its own server-provided history, so the main thread is left untouched.
 *
 * The history is read again while a reply is pending. The thread has moved on
 * by then, so such a read settles the pending messages and nothing else.
 */
export function hydrateThreadHistory(
  state: HubStreamState,
  history: SatelliteHubThreadHistoryEvent['messages'],
): HubStreamState {
  if (state.session?.activeShardId) return state;
  const read: HubStreamMessage[] = history.map((message, index) => ({
    id: `${HISTORY_ID_PREFIX}${index + 1}:${message.role}`,
    role: message.role,
    content: message.content,
    live: false,
    final: true,
    sequence: index + 1,
    receivedAt: new Date(message.createdAt).toISOString(),
    ...(message.pending ? { reply: 'pending' as const } : {}),
  }));
  if (state.messages.some(message => message.reply === 'pending')) {
    return { ...state, messages: state.messages.flatMap(message => settlePending(message, read)) };
  }
  const remembered = state.messages.filter(message => message.id.startsWith(REMEMBERED_ID_PREFIX));
  const current = state.messages.filter(message => !message.id.startsWith(REMEMBERED_ID_PREFIX)
    && !message.id.startsWith(HISTORY_ID_PREFIX));
  return {
    ...state,
    messages: [...read, ...lostMessages(remembered, read), ...current],
  };
}

/** The message as the newer read has it: still pending, followed by its reply, or gone. */
function settlePending(message: HubStreamMessage, read: readonly HubStreamMessage[]): HubStreamMessage[] {
  if (message.reply !== 'pending') return [message];
  // The server's time of a message identifies it from one read to the next.
  const index = read.findIndex(({ role, receivedAt }) => role === 'user' && receivedAt === message.receivedAt);
  const current = read[index];
  if (!current) return [{ ...message, reply: 'missing' }];
  const next = read[index + 1];
  return [
    { ...current, id: message.id },
    ...(next?.role === 'assistant' ? [{ ...next, id: `${message.id}:reply` }] : []),
  ];
}

/**
 * Remembered messages without a reply that the server does not have either:
 * they were lost with the connection, or their turn failed. A message known
 * from an earlier read is recognised by its time. One sent since then has only
 * our own time, so it is recognised by its words, and each new message on the
 * server accounts for one of ours, or for several that were said one after the
 * other: what she had not answered yet reaches her together with the next words.
 */
function lostMessages(
  remembered: readonly HubStreamMessage[],
  read: readonly HubStreamMessage[],
): HubStreamMessage[] {
  const lastReply = remembered.map(({ role }) => role).lastIndexOf('assistant');
  const knownIn = (messages: readonly HubStreamMessage[], { receivedAt }: HubStreamMessage): boolean =>
    messages.some(message => message.receivedAt === receivedAt);
  const newWords = read
    .filter(message => message.role === 'user' && !knownIn(remembered, message))
    .map(({ content }) => content);
  let accountedTo = 0;
  return remembered.filter((message, index) => {
    if (index < accountedTo || message.role !== 'user' || knownIn(read, message)) return false;
    let words = message.content;
    let end = index + 1;
    for (; !newWords.includes(words) && remembered[end]?.role === 'user'; end += 1) words += ` ${remembered[end]!.content}`;
    const accounted = newWords.indexOf(words);
    if (accounted === -1) return index > lastReply;
    newWords.splice(accounted, 1);
    accountedTo = end;
    return false;
  }).map(message => ({ ...message, reply: 'missing' }));
}
