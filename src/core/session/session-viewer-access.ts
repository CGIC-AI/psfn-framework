import { getRequestContext } from '../../primitives/llm/request-context.js';
import { isCompanionDmChannel } from '../../shared/contracts/companion-channels.js';
import {
  morePrivateChannelPrivacy,
  normalizeChannelPrivacy,
  type ChannelPrivacy,
} from '../../system/trust/context-envelope.js';
import type { TrustLevel } from '../../system/trust/types.js';
import { classifyChannelDisclosure, getAllowedSensitivities } from '../../system/trust/policy.js';
import type { SensitivityLevel } from '../../system/trust/types.js';
import {
  canViewerAccessSessionHit,
  resolveSessionSearchViewerTrustLevel,
  resolveSessionSearchViewerVisibility,
  type SessionSearchViewerContext,
} from './search-runtime.js';

/**
 * Viewer-side read gate for channel-derived content that a model turn can see
 * from a different channel: session listings (previews, author names), resumed
 * session summaries, raw recent messages, and focus transcripts. It applies the
 * exact trust/room disclosure policy transcript search and grep use
 * (canViewerAccessSessionHit), so no surface shows content the transcript read
 * gate would withhold (psfn-framework-k0sr0).
 */

function normalizeOptionalTrustLevel(value: unknown): TrustLevel | undefined {
  switch (value) {
    case 'primary':
    case 'trusted':
    case 'regular':
    case 'public':
      return value;
    default:
      return undefined;
  }
}

/**
 * The viewer of the current turn, taken only from the admitted request
 * context. Callers never supply their own trust or privacy.
 */
export function resolveViewerContextFromRequest(): SessionSearchViewerContext {
  const requestContext = getRequestContext();
  const channelId = typeof requestContext?.channelId === 'string' && requestContext.channelId.trim().length > 0
    ? requestContext.channelId.trim()
    : undefined;
  const trustLevel = normalizeOptionalTrustLevel(requestContext?.viewerTrustLevel);
  const channelVisibility = normalizeChannelPrivacy(requestContext?.viewerChannelPrivacy);
  return {
    ...(channelId ? { channelId } : {}),
    ...(requestContext?.audienceChannelId ? { audienceChannelId: requestContext.audienceChannelId } : {}),
    ...(trustLevel ? { trustLevel } : {}),
    ...(channelVisibility ? { channelVisibility } : {}),
    ...(typeof requestContext?.viewerIsDirectMessage === 'boolean'
      ? { isDirectMessage: requestContext.viewerIsDirectMessage }
      : {}),
  };
}

/**
 * Whether the viewer may read content derived from `channelId`. The viewer's
 * own conversation is always readable (it is already in the turn's context);
 * every other channel goes through the transcript disclosure policy. A
 * persisted session passes its stored privacy (the most private stamp its
 * entries carry), so a human DM whose id carries no private prefix is gated
 * as private, as transcript search gates its entries (psfn-framework-bioqw).
 * The stored privacy only tightens the channel's classification: a session
 * is never more readable than its id alone would allow. Companion DMs keep
 * their one channel classification (resolveSessionSearchHitVisibility).
 */
export function canViewerReadSessionChannel(
  viewer: SessionSearchViewerContext,
  channelId: string,
  storedChannelPrivacy?: ChannelPrivacy,
): boolean {
  if (viewer.channelId !== undefined && viewer.channelId === channelId) return true;
  const channelVisibility = storedChannelPrivacy
    ? morePrivateChannelPrivacy(storedChannelPrivacy, classifyChannelDisclosure(channelId).channelPrivacy)
    : undefined;
  return canViewerAccessSessionHit(viewer, { channelId, ...(channelVisibility ? { channelVisibility } : {}) });
}

/** The session-store read a stored-session gate needs (SessionManager.getSessionStoredPrivacy). */
export interface SessionPrivacyLookup {
  getSessionStoredPrivacy(channelId: string): { channelId: string; storedChannelPrivacy: ChannelPrivacy | null } | null;
}

/**
 * The lookup for one listing. Its items mostly share a few conversations and
 * every answer reads the session index anew, so each is asked for once.
 */
export function createListingPrivacyLookup(sessions: SessionPrivacyLookup): SessionPrivacyLookup {
  const answers = new Map<string, ReturnType<SessionPrivacyLookup['getSessionStoredPrivacy']>>();
  return {
    getSessionStoredPrivacy: (channelId) => {
      const known = answers.get(channelId);
      if (known !== undefined) return known;
      const answer = sessions.getSessionStoredPrivacy(channelId);
      answers.set(channelId, answer);
      return answer;
    },
  };
}

/**
 * Gate for a surface that reads one persisted session by channel or session
 * id (raw recent messages, focus transcripts, wake_return writes), or a record
 * that belongs to one (scheduled items, automata tasks, journal notes). The
 * lookup returns the logical channel of the session the id names and the stored
 * privacy of its whole conversation; an id with no persisted session is gated
 * on its channel classification. Without a lookup nothing says that a
 * conversation is not a private one, so every other conversation counts as
 * private.
 */
export function canViewerReadStoredSession(
  viewer: SessionSearchViewerContext,
  sessions: SessionPrivacyLookup | undefined,
  channelId: string,
): boolean {
  if (viewer.channelId !== undefined && viewer.channelId === channelId) return true;
  if (!sessions) return canViewerReadSessionChannel(viewer, channelId, 'private');
  const stored = sessions.getSessionStoredPrivacy(channelId);
  return canViewerReadSessionChannel(viewer, stored?.channelId ?? channelId, stored?.storedChannelPrivacy ?? undefined);
}

/**
 * Split channel-keyed summaries into the ones the viewer may read and a
 * content-free count of the ones withheld. Withheld entries are dropped whole:
 * their channel ids can name a sibling or contact.
 */
export function gateSessionSummariesForViewer<T extends { channelId: string; storedChannelPrivacy?: ChannelPrivacy }>(
  viewer: SessionSearchViewerContext,
  sessions: readonly T[],
): { visible: T[]; gatedOutCount: number } {
  const visible = sessions.filter(session => (
    canViewerReadSessionChannel(viewer, session.channelId, session.storedChannelPrivacy)
  ));
  return { visible, gatedOutCount: sessions.length - visible.length };
}

/**
 * Whether the viewer's trust and room admit material of this sensitivity
 * (the getAllowedSensitivities policy memory retrieval uses). Used for
 * companion-wide records that carry no source conversation: they are
 * readable only where their sensitivity class is (psfn-framework-o5wf5), and
 * never in a companion DM, because any of them may come from a human's private
 * DM (isWithheldFromCompanionDm; psfn-framework-2dkv1).
 */
export function viewerAdmitsSensitivity(
  level: SensitivityLevel,
  viewer: SessionSearchViewerContext = resolveViewerContextFromRequest(),
): boolean {
  if (isCompanionDmChannel(viewer.audienceChannelId ?? viewer.channelId)) return false;
  return getAllowedSensitivities(
    resolveSessionSearchViewerTrustLevel(viewer.trustLevel),
    { channelPrivacy: resolveSessionSearchViewerVisibility(viewer), broadcast: false },
  ).includes(level);
}
