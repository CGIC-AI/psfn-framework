/** What an owner calls the channel of an identity. The app's own name says nothing beside an account number. */
export function contactChannelName(channel: string): string {
  return channel === 'companion-ui' ? 'Companion app' : channel;
}
