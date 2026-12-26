import { getRequestContext, resolveAudienceChannelId } from '../../primitives/llm/request-context.js';
import { isCompanionDmChannel } from '../../shared/contracts/companion-channels.js';
import { isOwnChannel, isOwnSession, type OwnConversation } from '../../shared/contracts/own-conversation.js';
import {
  morePrivateChannelPrivacy,
  normalizeChannelPrivacy,
  type ChannelPrivacy,
} from '../../system/trust/context-envelope.js';
import {
  classifyChannelDisclosure,
  getAllowedSensitivities,
  isWithheldFromCompanionDm,
} from '../../system/trust/policy.js';
import { decodeStoredChannelVisibility, type SensitivityLevel, type TrustLevel } from '../../system/trust/types.js';

export interface SessionSearchViewerContext {
  channelId?: string;
  /** The conversation that receives the result, when it is not `channelId` (a delegated worker). */
  audienceChannelId?: string;
  isDirectMessage?: boolean;
  trustLevel?: TrustLevel;
  channelVisibility?: ChannelPrivacy;
  /** The private channels that are one conversation with this turn; readable whatever the trust. */
  ownConversation?: OwnConversation;
}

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
    ...(requestContext?.ownConversation ? { ownConversation: requestContext.ownConversation } : {}),
  };
}

function resolveSessionSearchViewerTrustLevel(input?: TrustLevel): TrustLevel {
  switch (input) {
    case 'primary':
    case 'trusted':
    case 'regular':
    case 'public':
      return input;
    default:
      return 'regular';
  }
}

export function resolveSessionSearchHitVisibility(
  input: string | undefined,
  channelId: string,
): ChannelPrivacy {
  // A companion DM (ICP) has one privacy, its channel classification (label,
  // trust-policy override, else the default), whatever an individual entry
  // was stamped with: list, resume and search then agree on every ICP entry
  // (psfn-framework-pnktt).
  if (isCompanionDmChannel(channelId)) {
    return classifyChannelDisclosure(channelId).channelPrivacy;
  }
  // Search hits come from persisted projections that may predate the E3.1
  // rename / E3.3 broadcast split; the shared decoder maps the retired
  // vocabulary onto ChannelPrivacy.
  return decodeStoredChannelVisibility(input) ?? classifyChannelDisclosure(channelId).channelPrivacy;
}

function visibilityToSensitivity(visibility: ChannelPrivacy): SensitivityLevel {
  switch (visibility) {
    case 'private':
      return 'confidential';
    case 'invite_only':
      return 'personal';
    case 'public':
      return 'public';
  }
}

function resolveSessionSearchViewerVisibility(
  viewer: SessionSearchViewerContext | undefined,
): ChannelPrivacy {
  if (viewer?.channelVisibility) {
    return viewer.channelVisibility;
  }
  if (viewer?.channelId) {
    return classifyChannelDisclosure(viewer.channelId, {
      isDirectMessage: viewer.isDirectMessage,
    }).channelPrivacy;
  }
  return 'public';
}

/** A companion DM admits material by its source alone, so nothing counts as the reader's own there. */
function ownConversationOf(viewer: SessionSearchViewerContext | undefined): OwnConversation | undefined {
  return viewer && !isCompanionDmChannel(resolveAudienceChannelId(viewer)) ? viewer.ownConversation : undefined;
}

function canViewerAccessSessionHit(
  viewer: SessionSearchViewerContext | undefined,
  hit: {
    channelId: string;
    channelVisibility?: string;
  },
): boolean {
  const trustLevel = resolveSessionSearchViewerTrustLevel(viewer?.trustLevel);
  const viewerVisibility = resolveSessionSearchViewerVisibility(viewer);
  const allowedSensitivities = new Set(
    getAllowedSensitivities(trustLevel, { channelPrivacy: viewerVisibility, broadcast: false }),
  );
  // Private content of another conversation (human DMs, owner consoles) never
  // flows into a companion DM, whatever trust the sibling holds, and a channel
  // of unknown privacy counts as such a conversation (psfn-framework-pnktt,
  // psfn-framework-2dkv1).
  if (isWithheldFromCompanionDm(viewer && resolveAudienceChannelId(viewer), {
    channelId: hit.channelId,
    storedPrivacy: decodeStoredChannelVisibility(hit.channelVisibility),
  })) {
    return false;
  }
  // The reader's own channel alone is not enough: in a room with a presence
  // window it would show what was said before they came in.
  if (isOwnSession(ownConversationOf(viewer), hit.channelId)) return true;
  const hitVisibility = resolveSessionSearchHitVisibility(hit.channelVisibility, hit.channelId);
  return allowedSensitivities.has(visibilityToSensitivity(hitVisibility));
}

/**
 * Whether the viewer may read content derived from `channelId`. The viewer's
 * own conversation is always readable (it is already in the turn's context),
 * the person's other private channels included where they are one conversation;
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
 * lookup returns the channel of the conversation the id belongs to and the
 * stored privacy of all of it; an id with no persisted session is gated on its
 * channel classification. Without a lookup nothing says that a conversation is
 * not a private one, so every other conversation counts as private.
 */
export function canViewerReadStoredSession(
  viewer: SessionSearchViewerContext,
  sessions: SessionPrivacyLookup | undefined,
  channelId: string,
): boolean {
  if (viewer.channelId !== undefined && viewer.channelId === channelId) return true;
  // Asked about the id as given: the lookup below names the channel for every
  // session of it, the ones the owner has retired included.
  const own = ownConversationOf(viewer);
  if (isOwnChannel(own, channelId) || isOwnSession(own, channelId)) return true;
  if (!sessions) return canViewerReadSessionChannel(viewer, channelId, 'private');
  const stored = sessions.getSessionStoredPrivacy(channelId);
  return canViewerReadSessionChannel(viewer, stored?.channelId ?? channelId, stored?.storedChannelPrivacy ?? undefined);
}

/**
 * Whether the viewer may read one entry that transcript search or grep found.
 * A stamp says who the entry was written for, but an entry can lack it (the
 * search index then stores a guess) or carry the wrong one, so a companion DM
 * asks what is stored about the whole session (psfn-framework-2dkv1).
 */
export function canViewerReadTranscriptEntry(
  viewer: SessionSearchViewerContext | undefined,
  sessions: SessionPrivacyLookup | undefined,
  entry: { channelId: string; channelVisibility?: string },
): boolean {
  return viewer && isCompanionDmChannel(resolveAudienceChannelId(viewer))
    ? canViewerReadStoredSession(viewer, sessions, entry.channelId)
    : canViewerAccessSessionHit(viewer, entry);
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
  if (isCompanionDmChannel(resolveAudienceChannelId(viewer))) return false;
  return getAllowedSensitivities(
    resolveSessionSearchViewerTrustLevel(viewer.trustLevel),
    { channelPrivacy: resolveSessionSearchViewerVisibility(viewer), broadcast: false },
  ).includes(level);
}
