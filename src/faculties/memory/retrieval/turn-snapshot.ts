import type { EmbeddingProviderPort } from '../../../shared/contracts/embedding-provider.js';
import type { TurnMemorySnapshot } from '../../../core/turns/snapshot.js';
import {
  buildSnapshotVersionPointer,
  cloneRecentContactShapeArtifact,
  cloneEmotionalSnapshot,
  cloneMemory,
  cloneScoredMemory,
} from '../../../core/turns/snapshot.js';
import type {
  ContextBudgetTurnCharacteristics,
  ResolvedContextBudget,
} from '../../../shared/context-budget.js';
import { resolveBroadcastVisibilityScope } from '../../../system/trust/broadcast-safety.js';
import type { ChannelMeta } from '../../../system/trust/policy.js';
import { classifyChannelDisclosure } from '../../../system/trust/policy.js';
import type { TrustLevel } from '../../../system/trust/types.js';
import type { MemoryRetrievalPolicy } from '../../../system/config/memory-retrieval-policy.js';
import type { RecentContactShapeArtifact, EmbeddingSearchAuthorization, MemoryStorePort } from '../memory-store-port.js';
import type {
  MemoryScopeQuery,
  PurrMemory,
  RetrievalCallerContext,
  RetrievalModeInput,
} from '../types.js';
import { normalizeMemoryScopeQuery } from '../types.js';
import { isInternalMemoryArtifact } from '../internal-artifacts.js';
import {
  serializeMemoryWithheldSummary,
  type MemoryWithheldSummary,
} from '../withheld-summary.js';
import {
  cloneRetrievalCallerContext,
  cloneRetrievalModeInput,
  serializeRetrievalModes,
} from './modes.js';
import { resolveAuthorizedRetrievalAccessScope } from './access-scope.js';
import {
  loadRecentLexicalMatches,
  matchRecentMemoriesByWords,
  mergeScoredMemoryCandidates,
  type RetrievedMemoryCandidate,
} from './candidates.js';
import {
  cloneEpisodicRetrievalChain,
  type EpisodicRetrievalChain,
  type EpisodicRetrievalInput,
} from './episodic.js';
import {
  mergeMemoryWithheldSummaries,
  summarizeWithheldMemories,
  type RetrievalAccessOptions,
  type RetrievalRoomVisibilityContext,
} from './access.js';
import {
  createEpisodicQuarantineWithheldCollector,
  type MemoryQuarantineCandidate,
} from './session-quarantine.js';
import {
  collectProactiveRecallCandidates,
  selectContactEmotionalMemories,
} from './social-context.js';
import type {
  RetrievalQueryEmbeddingProvenance,
  TurnRetrievalQueryEmbedding,
} from '../../../shared/retrieval-query-embedding.js';
import type { RolledOutSessionBoundary } from '../../../core/session/rolled-out-session-boundary.js';

export interface CaptureTurnMemorySnapshotInput {
  contextText: string;
  channelId: string;
  rolledOutSessionBoundary?: RolledOutSessionBoundary;
  trustLevel?: TrustLevel;
  channelMeta?: ChannelMeta;
  canonicalContactId?: string;
  turnBudgetCharacteristics?: ContextBudgetTurnCharacteristics;
  scopeQuery?: MemoryScopeQuery;
  callerContext?: RetrievalCallerContext;
  retrievalMode?: RetrievalModeInput;
  retrievalQueryEmbedding?: {
    value: TurnRetrievalQueryEmbedding;
    turnId: string;
    requestId: string;
    companionId: string;
  };
  roomVisibility?: RetrievalRoomVisibilityContext;
}

export interface CaptureTurnMemorySnapshotDeps {
  memoryStore: MemoryStorePort;
  embeddingService: EmbeddingProviderPort;
  embeddingProvenance?: RetrievalQueryEmbeddingProvenance;
  retrievalThreshold: number;
  /**
   * Explicit authorization stance for the raw embedding search (a27w.3). The
   * retriever passes 'subject-enforced' when it runs against the subject-
   * authorized projection and 'bypass-system-internal' only when it was
   * explicitly constructed without subject enforcement.
   */
  embeddingSearchAuthorization: EmbeddingSearchAuthorization;
  resolveMemoryRetrievalPolicy(): MemoryRetrievalPolicy;
  resolveRetrievalBudget(turn?: ContextBudgetTurnCharacteristics): ResolvedContextBudget;
  /** No ConversationScope here: the room kind stays unknown (fail closed). */
  resolveRoomVisibilityContext(
    channelId: string,
    canonicalContactId: string | undefined,
  ): Promise<RetrievalRoomVisibilityContext>;
  resolveRecentContactShapeAccess(
    recentContactShape: RecentContactShapeArtifact | undefined,
    options: RetrievalAccessOptions,
  ): Promise<{
    recentContactShape?: RecentContactShapeArtifact;
    withheldSummary?: MemoryWithheldSummary;
    withheldSourceMemoryIds: string[];
  }>;
  resolveEmotionalSnapshot(contactId: string): Promise<TurnMemorySnapshot['emotionalSnapshot']>;
  resolveEpisodicChains(
    input: Omit<EpisodicRetrievalInput, 'sessionQuarantineFilter'>,
  ): Promise<EpisodicRetrievalChain[]>;
  filterQuarantinedMemories<T extends MemoryQuarantineCandidate>(
    memories: readonly T[],
  ): { memories: T[]; summary?: MemoryWithheldSummary; withheldIds: string[] };
  filterQuarantinedEpisodicChains(chains: readonly EpisodicRetrievalChain[]): EpisodicRetrievalChain[];
}

export async function captureTurnMemorySnapshot(
  input: CaptureTurnMemorySnapshotInput,
  deps: CaptureTurnMemorySnapshotDeps,
): Promise<TurnMemorySnapshot> {
  const {
    contextText,
    channelId,
    rolledOutSessionBoundary,
    trustLevel,
    channelMeta,
    canonicalContactId,
    turnBudgetCharacteristics,
    scopeQuery,
    callerContext,
    retrievalMode,
  } = input;
  const normalizedScopeQuery = normalizeMemoryScopeQuery(scopeQuery);
  const effectiveBudgetTurn = turnBudgetCharacteristics ?? {
    channelId,
    ...(channelMeta?.isDirectMessage !== undefined ? { isDirectMessage: channelMeta.isDirectMessage } : {}),
    messageText: contextText,
  };
  const budget = deps.resolveRetrievalBudget(effectiveBudgetTurn);
  const limit = budget.estimatedCount;
  const effectiveTrust = trustLevel ?? 'regular';
  const effectiveAccessScope = resolveAuthorizedRetrievalAccessScope(
    channelId,
    callerContext?.accessScope,
  );
  const channelDisclosure = classifyChannelDisclosure(channelId, channelMeta);
  const { channelPrivacy, broadcast } = channelDisclosure;
  const visibilityScope = resolveBroadcastVisibilityScope(channelId, channelMeta) ?? 'non_broadcast';
  const operatorApproval = visibilityScope === 'approved_private_context';
  const roomVisibility = input.roomVisibility
    ?? await deps.resolveRoomVisibilityContext(channelId, canonicalContactId);
  const access: RetrievalAccessOptions = {
    audienceChannelId: roomVisibility.conversationScope?.audienceChannelId ?? channelId,
    accessScope: effectiveAccessScope,
    trustLevel: effectiveTrust,
    channelPrivacy,
    broadcast,
    channelMeta,
    canonicalContactId,
    operatorApproval,
    roomVisibility,
  };
  const hasContextText = contextText.trim().length > 0;
  if (hasContextText && input.retrievalQueryEmbedding && !deps.embeddingProvenance) {
    throw new Error('Shared turn retrieval query embedding requires configured memory embedding provenance');
  }
  const candidateLimit = Math.max(40, limit * 4);
  const memoryRetrievalPolicy = deps.resolveMemoryRetrievalPolicy();
  const episodicQuarantine = createEpisodicQuarantineWithheldCollector();

  // The loading runs in two lanes, see below. When one of them has failed,
  // nobody looks at what the other finds: it starts no further read.
  const loading = new AbortController();
  const next = async <T>(read: () => T | Promise<T>): Promise<T> => {
    loading.signal.throwIfAborted();
    return await read();
  };
  const stopLoading = (error: unknown): never => {
    loading.abort(error);
    throw error;
  };

  const searchByMeaning = async (): Promise<RetrievedMemoryCandidate[]> => {
    if (!hasContextText) return [];
    const embedding = input.retrievalQueryEmbedding
      ? await input.retrievalQueryEmbedding.value.resolve({
        turnId: input.retrievalQueryEmbedding.turnId,
        requestId: input.retrievalQueryEmbedding.requestId,
        companionId: input.retrievalQueryEmbedding.companionId,
        channelId,
        ...(canonicalContactId ? { canonicalContactId } : {}),
        queryText: contextText,
        provenance: deps.embeddingProvenance!,
      })
      : await deps.embeddingService.embed(contextText);
    return await next(() => deps.memoryStore.searchByEmbedding(
      embedding,
      deps.retrievalThreshold,
      candidateLimit,
      normalizedScopeQuery,
      // Product recall snapshot: the retriever supplies the authorization stance
      // it was configured with. In production `deps.memoryStore` is the subject-
      // authorized projection and the stance is 'subject-enforced'.
      deps.embeddingSearchAuthorization,
    ));
  };

  const searchByText = async (): Promise<RetrievedMemoryCandidate[]> => {
    const search = (deps.memoryStore as Partial<Pick<MemoryStorePort, 'searchByText'>>).searchByText;
    if (!hasContextText || typeof search !== 'function') return [];
    return await search.call(deps.memoryStore, contextText, candidateLimit, normalizedScopeQuery);
  };

  const readEverythingElse = async () => {
    const storedShape = canonicalContactId
      ? await deps.memoryStore.getRecentContactShape(canonicalContactId)
      : undefined;
    const shapeAccess = await next(() => deps.resolveRecentContactShapeAccess(storedShape, access));
    const emotionalSnapshot = canonicalContactId
      ? await next(() => deps.resolveEmotionalSnapshot(canonicalContactId))
      : undefined;
    // As many as the proactive recall takes; the emotional continuity looks at the first of them.
    const contactMemories = canonicalContactId
      ? await next(() => deps.memoryStore.getMemoriesByContact(canonicalContactId, 24))
      : [];
    return {
      shapeAccess,
      emotionalSnapshot,
      contactMemories,
      byText: await next(searchByText),
      recentMatches: await next(() => matchRecentMemoriesByWords({
        memoryStore: deps.memoryStore,
        contextText,
        scopeQuery: normalizedScopeQuery,
        memoryRetrievalPolicy,
      })),
      proactive: await next(() => collectProactiveRecallCandidates(deps.memoryStore, channelId, contactMemories)),
      episodicChains: deps.filterQuarantinedEpisodicChains(await next(() => deps.resolveEpisodicChains({
        contextText,
        channelId,
        audienceChannelId: access.audienceChannelId,
        ownConversation: roomVisibility.ownConversation,
        ...(rolledOutSessionBoundary ? { rolledOutSessionBoundary } : {}),
        trustLevel: effectiveTrust,
        channelDisclosure,
        canonicalContactId,
        scopeQuery: normalizedScopeQuery,
        onQuarantineWithheld: withheld => episodicQuarantine.record(withheld),
      }))),
    };
  };

  // Nothing else has to wait for the embedding. Two lanes and no more, each with
  // one query at a time: the stores share three connections, and one of them may
  // be busy with work that outlasts this turn.
  const [byMeaning, read] = await Promise.all([
    searchByMeaning().catch(stopLoading),
    readEverythingElse().catch(stopLoading),
  ]);

  const { shapeAccess, emotionalSnapshot, episodicChains } = read;
  const recentContactShape = shapeAccess.recentContactShape;
  let quarantineWithheldSummary: MemoryWithheldSummary | undefined;
  const quarantineWithheldIds: string[] = [];
  // What each source withholds is added up, and listed in the order of the calls below.
  const admit = <T extends MemoryQuarantineCandidate>(memories: readonly T[]): T[] => {
    const result = deps.filterQuarantinedMemories(memories);
    quarantineWithheldSummary = mergeMemoryWithheldSummaries(
      quarantineWithheldSummary,
      result.summary,
    );
    quarantineWithheldIds.push(...result.withheldIds);
    return result.memories;
  };
  const contactEmotionalMemories = admit(selectContactEmotionalMemories(read.contactMemories));
  const semanticMatches = admit(byMeaning
    .filter(memory => !isInternalMemoryArtifact(memory))
    .map(memory => cloneScoredMemory({ ...memory, retrievalChannel: 'embedding' as const })));
  const lexicalCandidates = admit(read.byText
    .filter(memory => !isInternalMemoryArtifact(memory))
    .map(memory => cloneScoredMemory({ ...memory, retrievalChannel: 'fts' as const })));
  const recentLexicalCandidates = await loadRecentLexicalMatches({
    memoryStore: deps.memoryStore,
    matches: read.recentMatches,
    existingIds: new Set([...semanticMatches, ...lexicalCandidates].map(memory => memory.id)),
    memoryRetrievalPolicy,
  });
  const semanticCandidates = admit(mergeScoredMemoryCandidates(semanticMatches, recentLexicalCandidates));
  const proactiveCandidates = admit(read.proactive).map(cloneMemory);
  const retrievalCandidatesById = new Map<string, PurrMemory & { similarity: number }>();
  for (const candidate of [...semanticCandidates, ...lexicalCandidates]) {
    if (!retrievalCandidatesById.has(candidate.id)) {
      retrievalCandidatesById.set(candidate.id, candidate);
    }
  }
  const retrievalCandidates = [...retrievalCandidatesById.values()];
  const {
    summary: candidateWithheldSummary,
    withheldIds: withheldCandidateIds,
  } = summarizeWithheldMemories(
    [...retrievalCandidates, ...contactEmotionalMemories, ...proactiveCandidates],
    access,
  );
  const withheldSummary = mergeMemoryWithheldSummaries(
    quarantineWithheldSummary,
    episodicQuarantine.summary(),
    candidateWithheldSummary,
    shapeAccess.withheldSummary,
  );
  const withheldIds = [...new Set([
    ...quarantineWithheldIds,
    ...withheldCandidateIds,
    ...shapeAccess.withheldSourceMemoryIds,
  ])];

  return {
    channelId,
    ...(recentContactShape
      ? { recentContactShape: cloneRecentContactShapeArtifact(recentContactShape) }
      : {}),
    ...(emotionalSnapshot ? { emotionalSnapshot: cloneEmotionalSnapshot(emotionalSnapshot) } : {}),
    contactEmotionalMemories: contactEmotionalMemories.map(cloneMemory),
    semanticCandidates,
    lexicalCandidates,
    episodicChains: episodicChains.map(cloneEpisodicRetrievalChain),
    proactiveCandidates,
    ...(withheldSummary ? { withheldSummary } : {}),
    ...(withheldIds.length > 0 ? { withheldCandidateIds: withheldIds } : {}),
    ...(callerContext ? { callerContext: cloneRetrievalCallerContext(callerContext) } : {}),
    ...((retrievalMode ?? callerContext?.retrievalMode) !== undefined
      ? { retrievalMode: cloneRetrievalModeInput(retrievalMode ?? callerContext?.retrievalMode) }
      : {}),
    versionPointer: buildSnapshotVersionPointer([
      channelId,
      effectiveTrust,
      channelPrivacy,
      visibilityScope,
      operatorApproval ? 'approved' : 'default',
      recentContactShape?.updatedAt,
      emotionalSnapshot?.lastMoodUpdateEpochMs,
      contactEmotionalMemories.map(memory => memory.id).join(','),
      semanticCandidates.map(memory => `${memory.id}:${memory.similarity.toFixed(4)}`).join(','),
      lexicalCandidates.map(memory => `${memory.id}:${memory.similarity.toFixed(4)}`).join(','),
      episodicChains.map(chain => `${chain.rootEpisodeId}:${chain.score.toFixed(4)}:${chain.episodes.map(episode => episode.id).join(',')}`).join(','),
      proactiveCandidates.map(memory => memory.id).join(','),
      serializeMemoryWithheldSummary(withheldSummary),
      serializeRetrievalModes(callerContext, retrievalMode),
      effectiveAccessScope,
    ]),
  };
}
