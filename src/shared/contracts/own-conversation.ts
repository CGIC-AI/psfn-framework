/** One private one-to-one channel of a person, as far as it may be read back. */
export interface OwnChannel {
  /** The physical channel: where its messages arrive. */
  readonly channelId: string;
  /** Its current session first, then the archives of that session. Never a retired one. */
  readonly sessionIds: readonly string[];
}

/**
 * The private one-to-one channels that are one conversation for the person of
 * the turn: the turn's own channel first, then the others. Absent when there is
 * no other, so a turn without a second channel behaves as if this did not exist.
 *
 * Computed once per turn by core/session/own-conversation.ts and handed on as
 * data. Nobody else may build one: it opens private messages to a reader.
 */
export type OwnConversation = readonly OwnChannel[];

/** For an id that names what is stored: a session, a search hit, an episode. */
export function isOwnSession(own: OwnConversation | undefined, sessionId: string): boolean {
  return own?.some(channel => channel.sessionIds.includes(sessionId)) ?? false;
}

/** For an id that names a place to talk; what is read there is its current session. */
export function isOwnChannel(own: OwnConversation | undefined, channelId: string): boolean {
  return own?.some(channel => channel.channelId === channelId) ?? false;
}
