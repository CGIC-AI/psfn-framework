/** An outbound message the platform side has taken off the queue of a channel adapter. */
export interface ChannelFetchedMessage {
  channelId: string;
  content: string;
  fetchedAt: string;
}
