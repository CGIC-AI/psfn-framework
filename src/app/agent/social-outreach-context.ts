import type { Contact } from '../../core/contacts/types.js';
import { parseSessionMessageAddressing } from '../../core/session/message-addressing.js';
import type { MessageAddressingMetadata } from '../../shared/contracts/runtime.js';
import type { SessionStore } from '../../persistence/sessions/store.js';

/**
 * Transport-addressed check for candidate scans: only metadata that parses as
 * a CURRENT (schemaVersion 2) envelope counts. A legacy (v1) or corrupt
 * `messageAddressing` value must read as "not transport addressed" here rather
 * than throw — `parseSessionMessageAddressing` is a strict parse that rejects
 * non-current schemas, and it is called inside the `findLatestEntries`
 * predicate, so a single un-migrated entry would otherwise fail the whole
 * scheduled social-desire consent-moment tick (and every retry thereafter)
 * instead of just continuing the scan.
 */
function currentTransportAddressing(metadata: string | undefined): MessageAddressingMetadata | null {
  try {
    return parseSessionMessageAddressing(metadata);
  } catch {
    return null;
  }
}

/**
 * A configured proactive channel belongs to a canonical human only when the
 * latest transport-addressed entry there is a direct message from one of that
 * contact's Discord identities (PR #609). Proactive human outreach and
 * follow-ups must not reach a channel merely configured as "the heartbeat".
 */
export function resolvePrimaryContactOutreachIdentity(
  sessions: Pick<SessionStore, 'findLatestEntries'>,
  contact: Contact,
  channelId: string,
): string | undefined {
  const entry = sessions.findLatestEntries(channelId, candidate => (
    currentTransportAddressing(candidate.metadata) !== null
  ), 1).at(0);
  const addressing = entry ? currentTransportAddressing(entry.metadata) : null;
  const identities = new Set([
    contact.discordUserId,
    ...contact.channels?.filter(identity => identity.channel === 'discord').map(identity => identity.userId) ?? [],
  ]);
  return addressing?.source === 'discord'
    && addressing.channel.channelId === channelId
    && addressing.channel.scope === 'direct'
    && identities.has(addressing.author.authorId)
    ? addressing.author.authorId : undefined;
}
