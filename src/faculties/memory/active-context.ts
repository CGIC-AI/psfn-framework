import type { ContextManifestMemorySeed } from '../../core/session/context-manifest.js';
import type { ContextBudgetTurnCharacteristics } from '../../shared/context-budget.js';
import { resolveBroadcastVisibilityScope, type BroadcastVisibilityScope } from '../../system/trust/broadcast-safety.js';
import { classifyChannelDisclosure, type ChannelMeta } from '../../system/trust/policy.js';
import type { TrustLevel } from '../../system/trust/types.js';
import type { ChannelPrivacy } from '../../system/trust/context-envelope.js';
import type {
  MemoryScopeQuery,
  RetrievalCallerContext,
  RetrievalModeInput,
} from './types.js';
import { normalizeMemoryScopeQuery } from './types.js';
import type { ConversationScope } from '../../core/session/conversation-scope.js';
import type { TurnRetrievalQueryEmbedding } from '../../shared/retrieval-query-embedding.js';
import type { ArtifactSensitivitySource } from '../../shared/contracts/artifact-sensitivity.js';
import type { DisclosureMemorySource } from '../../core/cogsec/disclosure/generation-lineage.js';
import type { RolledOutSessionBoundary } from '../../core/session/rolled-out-session-boundary.js';
import type { OwnConversation } from '../../shared/contracts/own-conversation.js';

export type ActiveMemoryRefreshStatus = 'ready' | 'refreshing' | 'degraded';

export interface ActiveMemoryContextRequest {
  contextText: string;
  channelId: string;
  sessionChannelId?: string;
  /** Logical-session-bound cutoff when older entries were excluded from the live tail. */
  rolledOutSessionBoundary?: RolledOutSessionBoundary;
  trustLevel?: TrustLevel;
  channelMeta?: ChannelMeta;
  canonicalContactId?: string;
  turnBudgetCharacteristics?: ContextBudgetTurnCharacteristics;
  scopeQuery?: MemoryScopeQuery;
  callerContext?: RetrievalCallerContext;
  retrievalMode?: RetrievalModeInput;
  /**
   * Turn ConversationScope (E1 epic), plumbed so active-context refreshes run
   * retrieval with the same scope the turn resolved. Only its audience is part
   * of the request identity.
   */
  conversationScope?: ConversationScope;
  /**
   * The private channels that are one conversation with this turn. Part of the
   * request identity: what was recalled with them is not shown without them.
   */
  ownConversation?: OwnConversation;
  turnId?: string;
  requestId?: string;
  companionId?: string;
  retrievalQueryEmbedding?: TurnRetrievalQueryEmbedding;
}

export interface ActiveMemoryContextSnapshot {
  key: string;
  subjectKey: string;
  channelId: string;
  trustLevel: TrustLevel;
  channelVisibility: ChannelPrivacy;
  visibilityScope: BroadcastVisibilityScope | 'non_broadcast';
  contextBlock: string;
  contextChars: number;
  selectedMemoryIds: string[];
  /** Content-free sensitivity provenance for every memory rendered into this context block. */
  artifactSensitivitySources?: ArtifactSensitivitySource[];
  /**
   * Content-free outbound-disclosure facts (sensitivity, subject contact, source
   * channel) for every memory rendered into this context block, folded into the
   * generation disclosure lineage at the turn seam (bible §9.2, jp36.1.1.2).
   */
  disclosureMemorySources?: DisclosureMemorySource[];
  generatedAt: number;
  lastRefreshStartedAt: number;
  lastRefreshCompletedAt?: number;
  refreshStatus: ActiveMemoryRefreshStatus;
  versionPointer: string;
  manifestSeed?: ContextManifestMemorySeed;
  lastRefreshError?: string;
}

export interface ActiveMemoryContextInvalidationRequest {
  memoryIds?: readonly string[];
  sessionChannelIds?: readonly string[];
  reason?: string;
}

export interface ActiveMemoryContextInvalidationResult {
  invalidatedContextCount: number;
  invalidatedMemoryEntryCount: number;
  invalidatedKeys: string[];
}

export interface ActiveMemoryContextIdentity {
  key: string;
  subjectKey: string;
  trustLevel: TrustLevel;
  channelVisibility: ChannelPrivacy;
  visibilityScope: BroadcastVisibilityScope | 'non_broadcast';
}

function serializeRetrievalModeInput(value: RetrievalModeInput | undefined): string {
  if (!value) return '';
  return typeof value === 'string' ? value : [...value].sort().join(',');
}

function serializeScopeQuery(query: MemoryScopeQuery | undefined): string {
  const normalized = normalizeMemoryScopeQuery(query);
  if (!normalized) return '';
  const refs = (normalized.refs ?? [])
    .map(ref => `${ref.kind}:${ref.id}`)
    .sort()
    .join(',');
  const tags = [...(normalized.tags ?? [])].sort().join(',');
  return [
    `mode=${normalized.mode ?? 'prefer'}`,
    `refs=${refs}`,
    `tags=${tags}`,
  ].join(';');
}

export function resolveActiveMemoryContextIdentity(
  request: Pick<ActiveMemoryContextRequest,
    | 'channelId'
    | 'sessionChannelId'
    | 'trustLevel'
    | 'channelMeta'
    | 'canonicalContactId'
    | 'conversationScope'
    | 'ownConversation'
    | 'scopeQuery'
    | 'callerContext'
    | 'retrievalMode'
    | 'turnBudgetCharacteristics'
  >,
): ActiveMemoryContextIdentity {
  const trustLevel = request.trustLevel ?? 'regular';
  const channelVisibility = classifyChannelDisclosure(request.channelId, request.channelMeta).channelPrivacy;
  const visibilityScope = resolveBroadcastVisibilityScope(request.channelId, request.channelMeta) ?? 'non_broadcast';
  const contactKey = request.canonicalContactId?.trim();
  const subjectKey = contactKey && contactKey.length > 0
    ? `contact:${contactKey}`
    : `channel:${request.channelId}`;
  const sessionChannelKey = request.sessionChannelId?.trim() || request.channelId;
  const callerRetrievalMode = request.callerContext?.retrievalMode;
  const key = [
    subjectKey,
    `session:${sessionChannelKey}`,
    `audience:${request.conversationScope?.audienceChannelId ?? ''}`,
    ...(request.ownConversation
      ? [`own:${request.ownConversation.map(channel => channel.sessionIds[0]).sort().join(',')}`]
      : []),
    `trust:${trustLevel}`,
    `visibility:${channelVisibility}`,
    `scope:${visibilityScope}`,
    `focus:${serializeScopeQuery(request.scopeQuery)}`,
    `accessScope:${request.callerContext?.accessScope ?? 'channel_participant'}`,
    `callerMode:${serializeRetrievalModeInput(callerRetrievalMode)}`,
    `mode:${serializeRetrievalModeInput(request.retrievalMode)}`,
    `taskKind:${request.turnBudgetCharacteristics?.taskKind?.trim().toLowerCase() ?? ''}`,
  ].join('|');

  return {
    key,
    subjectKey,
    trustLevel,
    channelVisibility,
    visibilityScope,
  };
}
