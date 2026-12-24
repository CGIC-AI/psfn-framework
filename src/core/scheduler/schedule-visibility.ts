import {
  canViewerReadStoredSession,
  createListingPrivacyLookup,
  resolveViewerContextFromRequest,
  type SessionPrivacyLookup,
} from '../session/session-viewer-access.js';

/**
 * Viewer gate for companion-wide scheduled items (psfn-framework-o5wf5).
 *
 * Pending follow-ups and care reminders belong to the conversation they are
 * delivered in (their channelId). The schedule tool used to return every one
 * of them, with full content and context summaries, to whatever conversation
 * asked, so a public stranger saw follow-ups formed in trusted rooms. Items
 * are now readable, activatable, and creatable only where the conversation's
 * content is readable (canViewerReadStoredSession, the transcript gate with the
 * conversation's stored privacy: the id of a private DM does not always say
 * that it is one, psfn-framework-w2ap8). Items owned by internal channels are
 * private and therefore primary-only.
 */
export function canViewerSeeScheduledItem(
  sessions: SessionPrivacyLookup | undefined,
  item: { channelId: string },
): boolean {
  return canViewerReadStoredSession(resolveViewerContextFromRequest(), sessions, item.channelId);
}

export function partitionScheduledItemsForViewer<T extends { channelId: string }>(
  sessions: SessionPrivacyLookup | undefined,
  items: readonly T[],
): { visible: T[]; withheldCount: number } {
  const lookup = sessions && createListingPrivacyLookup(sessions);
  const visible = items.filter(item => canViewerSeeScheduledItem(lookup, item));
  return { visible, withheldCount: items.length - visible.length };
}

export function assertViewerMayScheduleInto(
  sessions: SessionPrivacyLookup | undefined,
  channelId: string,
): void {
  if (!canViewerSeeScheduledItem(sessions, { channelId })) {
    throw new Error(`channel ${channelId} is not reachable from this conversation`);
  }
}
