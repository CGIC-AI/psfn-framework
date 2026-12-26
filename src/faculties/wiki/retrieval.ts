import { isCompanionDmChannel } from '../../shared/contracts/companion-channels.js';
import type { EmbeddingProviderPort } from '../../shared/contracts/embedding-provider.js';
import type { EventBus } from '../../shared/event-bus.js';
import type { CorrelationMetadata } from '../../shared/contracts/runtime.js';
import type { WikiRetrievalRequest } from '../../core/agent/contracts.js';
import { resolveAudienceChannelId } from '../../primitives/llm/request-context.js';
import { createComponentLogger } from '../../shared/logger.js';
import { countTokens } from '../../primitives/llm/tokens.js';
import type { WikiRetrievalSettings } from '../../shared/context-budget.js';
import type { DisclosureWikiSource } from '../../core/cogsec/disclosure/generation-lineage.js';
import type { WikiProjectionPort, WikiSemanticMatch } from './pgvector-projection.js';
import type { SharedWikiSearchPort } from './shared-pgvector-projection.js';
import { isSharedWorldScope, resolveReadableWikiScopes, type WikiScope } from './scope.js';
import {
  cloneWikiContextSnapshot,
  resolveWikiContextKey,
  type WikiContextSnapshot,
  type WikiRetrievalContextClass,
} from './active-context.js';
import type {
  RetrievalQueryEmbeddingProvenance,
} from '../../shared/retrieval-query-embedding.js';

export type { WikiRetrievalRequest } from '../../core/agent/contracts.js';

const log = createComponentLogger('WikiRetrieval');

/** Default number of candidate documents to fetch from the projection. */
const DEFAULT_WIKI_SEARCH_LIMIT = 6;

/**
 * The wiki context block is a distinct, clearly-labeled section (charter 6.26:
 * wiki world-knowledge is not lived memory). The label ships verbatim so the
 * model never conflates reference notes with L2 memory.
 */
export const WIKI_CONTEXT_BLOCK_HEADER =
  '## Reference Wiki (supplemental world knowledge — NOT lived memory)';

export interface WikiRetrievalPlan {
  contextClass: WikiRetrievalContextClass;
  tokenCap: number;
  similarityThreshold: number;
  /**
   * W5b scope restriction for this turn. `undefined` means UNRESTRICTED —
   * single-companion / flag-off, byte-identical to pre-W5b retrieval. When set,
   * it is `personal` ALWAYS plus the current site's `shared_world:<siteId>` when
   * the companion is situated at a site.
   */
  allowedScopes?: readonly WikiScope[];
}

/**
 * Deterministic gate for supplemental wiki retrieval. Returns `null` when the
 * turn must not run wiki retrieval at all (disabled, or the context class has a
 * zero cap). This is a pure function of config + turn signals so it is fully
 * unit-testable and never fires on hidden heuristics:
 *
 * - focus/project-scoped turns win first and get the higher cap;
 * - group turns get the conservative cap + stricter similarity threshold so
 *   world-info never floods group context;
 * - direct-message turns get the normal (~1k) cap.
 */
export function resolveWikiRetrievalPlan(input: {
  settings: WikiRetrievalSettings;
  isDirectMessage: boolean | undefined;
  focusActive: boolean;
  /** W5b: multi-companion topology flag. Off (default) → unrestricted scope. */
  multiCompanion?: boolean;
  /** W5b: the companion's current site (from the situated place seam), if any. */
  currentSiteId?: string | undefined;
}): WikiRetrievalPlan | null {
  const { settings } = input;
  if (!settings.enabled) return null;
  // Under flag-off this is `undefined` → the plan carries no scope restriction
  // and retrieval is byte-identical to pre-W5b. Under the flag it is
  // personal + the current site's shared scope (or personal-only when unsited).
  const allowedScopes = resolveReadableWikiScopes({
    multiCompanion: input.multiCompanion === true,
    currentSiteId: input.currentSiteId,
  });
  const scopePart = allowedScopes ? { allowedScopes } : {};
  if (input.focusActive) {
    if (settings.focusTokenCap <= 0) return null;
    return {
      contextClass: 'focus',
      tokenCap: settings.focusTokenCap,
      similarityThreshold: settings.similarityThreshold,
      ...scopePart,
    };
  }
  if (input.isDirectMessage === false) {
    if (settings.groupTokenCap <= 0) return null;
    return {
      contextClass: 'group',
      tokenCap: settings.groupTokenCap,
      similarityThreshold: settings.groupSimilarityThreshold,
      ...scopePart,
    };
  }
  if (settings.chatTokenCap <= 0) return null;
  return {
    contextClass: 'dm',
    tokenCap: settings.chatTokenCap,
    similarityThreshold: settings.similarityThreshold,
    ...scopePart,
  };
}

/**
 * Merge personal-projection and shared-projection matches into one ranked
 * candidate list (s10f9 retrieval union). Pure: dedups on (scope, documentId)
 * — document ids repeat across sites — keeping the best-scoring entry, then
 * re-ranks with the SAME comparator the projection search uses (score desc,
 * documentId asc tiebreak) and trims to the shared candidate limit. Never a
 * blind concatenation: a weaker shared match can displace a weaker personal
 * one and vice versa, exactly as if both lived in one table.
 */
export function mergeWikiSemanticMatches<Match extends WikiSemanticMatch>(
  personal: readonly Match[],
  shared: readonly Match[],
  limit: number,
): Match[] {
  const bestByDoc = new Map<string, Match>();
  for (const match of [...personal, ...shared]) {
    const key = `${match.scope} ${match.documentId}`;
    const existing = bestByDoc.get(key);
    if (existing && existing.score >= match.score) continue;
    bestByDoc.set(key, match);
  }
  return Array.from(bestByDoc.values())
    .sort((left, right) => right.score - left.score || left.documentId.localeCompare(right.documentId))
    .slice(0, Math.max(1, Math.floor(limit)));
}

export interface WikiContextBuildResult {
  block: string;
  tokenCount: number;
  selectedCount: number;
  /**
   * jp36.1.1.3: content-free disclosure facts for the documents actually
   * rendered into the block (not the full candidate set). Wiki world-knowledge
   * authorizes no outward destination, so each source collapses to companion-self
   * at the disclosure seam (bible §9.2 item 3).
   */
  disclosureWikiSources: DisclosureWikiSource[];
}

/**
 * Content-free disclosure source for one rendered wiki document. The wiki store
 * always persists a valid `SensitivityLevel`, so a served match carries usable
 * lineage (`classified: true`); scope is a topology axis, not a disclosure
 * destination, so no outward destination is authorized here.
 */
function wikiMatchDisclosureSource(match: AdmissionBoundWikiMatch): DisclosureWikiSource {
  return {
    ref: `wiki:${match.documentId}`,
    sensitivity: match.sensitivity,
    classified: true,
    // ccgdz.4: the hash of the EXACT canonical bytes admission cleared. The
    // admission registry is keyed by that hash, so a document rewritten since
    // it was admitted was already withheld above and can never reach a block
    // claiming an admitted hash. A shared-world match carries none — it comes
    // from a different store with no personal admission check, and an absent
    // hash says so rather than implying one.
    ...(match.admittedContentSha256
      ? { contentSha256: match.admittedContentSha256 }
      : {}),
  };
}

function collectWikiDisclosureSources(
  matches: readonly AdmissionBoundWikiMatch[],
): DisclosureWikiSource[] {
  const byRef = new Map<string, DisclosureWikiSource>();
  for (const match of matches) {
    const source = wikiMatchDisclosureSource(match);
    if (!byRef.has(source.ref)) byRef.set(source.ref, source);
  }
  return [...byRef.values()].sort((left, right) => left.ref.localeCompare(right.ref));
}

/**
 * Result of one off-path wiki retrieval computation (embed + search + build).
 * `hardFailed` distinguishes a fail-closed embed/search failure (no data — keep
 * the last-good cache) from a legitimate empty result (below threshold / budget
 * exhausted — a fresh, cacheable empty block). A partial shared-slice degrade
 * still serves a valid personal block, so it is NOT a hard failure.
 */
interface WikiContextComputation {
  block: string;
  tokenCount: number;
  selectedCount: number;
  disclosureWikiSources: DisclosureWikiSource[];
  contextClass: WikiRetrievalContextClass;
  hardFailed: boolean;
  degradedError?: string;
}

/**
 * A projected match plus the admission hash of the canonical bytes that
 * cleared CogSec admission (psfn-framework-ccgdz.4). Absent for shared-world
 * matches, which the personal admission check does not cover.
 */
export type AdmissionBoundWikiMatch = WikiSemanticMatch & {
  admittedContentSha256?: string;
};

function renderMatchEntry(match: WikiSemanticMatch): string {
  const scorePct = Math.round(match.score * 100);
  return `- [${match.title}] (${match.sourceClass}, id=${match.documentId}, match=${scorePct}%)\n${match.chunkText.trim()}`;
}

/**
 * Assemble the labeled wiki context block within its own bounded token cap.
 * The wiki budget is allocated independently of (and after) the memory budget,
 * so wiki can never displace memory content: this function only ever fits
 * entries into the wiki-specific cap and, on overflow, is what shrinks. Returns
 * an empty block with `selectedCount: 0` when nothing fits.
 */
export function buildWikiContextBlock(
  matches: readonly AdmissionBoundWikiMatch[],
  tokenCap: number,
): WikiContextBuildResult {
  const cap = Math.max(0, Math.floor(tokenCap));
  if (cap <= 0 || matches.length === 0) {
    return { block: '', tokenCount: 0, selectedCount: 0, disclosureWikiSources: [] };
  }
  const headerTokens = countTokens(WIKI_CONTEXT_BLOCK_HEADER);
  const entries: string[] = [];
  // Track the matches ACTUALLY rendered (not the full candidate set) so the
  // disclosure sources project exactly the documents admitted to the context.
  const selectedMatches: AdmissionBoundWikiMatch[] = [];
  for (const match of matches) {
    const entry = renderMatchEntry(match);
    const candidate = [WIKI_CONTEXT_BLOCK_HEADER, ...entries, entry].join('\n\n');
    if (countTokens(candidate) <= cap) {
      entries.push(entry);
      selectedMatches.push(match);
      continue;
    }
    if (selectedMatches.length === 0) {
      // A single entry already exceeds the wiki cap: truncate it by characters
      // so the highest-scoring reference still contributes something bounded.
      const budgetForBody = Math.max(0, cap - headerTokens);
      if (budgetForBody <= 0) break;
      const truncated = truncateEntryToTokenBudget(entry, budgetForBody);
      if (truncated) {
        entries.push(truncated);
        selectedMatches.push(match);
      }
    }
    break;
  }
  if (selectedMatches.length === 0) {
    return { block: '', tokenCount: 0, selectedCount: 0, disclosureWikiSources: [] };
  }
  const block = [WIKI_CONTEXT_BLOCK_HEADER, ...entries].join('\n\n');
  return {
    block,
    tokenCount: countTokens(block),
    selectedCount: selectedMatches.length,
    disclosureWikiSources: collectWikiDisclosureSources(selectedMatches),
  };
}

function truncateEntryToTokenBudget(entry: string, tokenBudget: number): string | null {
  if (countTokens(entry) <= tokenBudget) return entry;
  let low = 0;
  let high = entry.length;
  let best = '';
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = `${entry.slice(0, mid).trimEnd()}…`;
    if (countTokens(candidate) <= tokenBudget) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best.length > 1 ? best : null;
}

export interface WikiRetrievalServiceDeps {
  projection: WikiProjectionPort;
  /**
   * s10f9: shared-world chunk projection (`shared.shared_wiki_chunks`).
   * Consulted ONLY when the turn's plan grants a `shared_world:<siteId>` scope
   * (multi-companion + situated); absent or unused it changes nothing — the
   * personal-only path stays byte-identical.
   */
  sharedProjection?: SharedWikiSearchPort;
  embedding: EmbeddingProviderPort;
  embeddingProvenance?: RetrievalQueryEmbeddingProvenance;
  eventBus?: Pick<EventBus, 'emit'>;
  getSettings: () => WikiRetrievalSettings;
  /**
   * W5b: live accessor for the multi-companion topology flag. Default off, so
   * absence keeps retrieval unrestricted (byte-identical to single-companion).
   */
  getMultiCompanion?: () => boolean;
  /**
   * Content-addressed CogSec admission check for a PERSONAL wiki document
   * (psfn-framework-1fjvm.2). Answers whether the document's exact canonical
   * bytes, as they are on disk right now, hold an admitted receipt.
   *
   * Retrieval is the last seam before wiki text enters a prompt, so the check
   * lives here as well as at projection time: chunks projected from an earlier,
   * admitted version of a document that has since been restored, rewritten out
   * of band, or held must not be served. Absent, retrieval behaves exactly as
   * before. Shared-world matches come from a different store and are not
   * covered by this personal check.
   *
   * Returns the admitted content hash rather than a boolean (ccgdz.4) so the
   * block's source manifest can name the exact bytes that were cleared. One
   * resolver, not a boolean gate plus a parallel hash lookup that could
   * disagree about which version was admitted. In global shadow a document the
   * check could not read is served without a hash.
   */
  resolvePersonalDocumentAdmission?: (
    documentId: string,
  ) => { contentSha256?: string } | null;
  searchLimit?: number;
}

/**
 * Supplemental, gated, capped wiki RAG for chat turns. It is opt-in
 * (config-owned enable flag, default off), deterministically gated, and
 * fail-closed: any embedding/search failure degrades to an empty block and a
 * typed `wiki.retrieval` event rather than blocking the turn. The returned
 * block is always within its own token cap and is designed to be appended to
 * prompt assembly AFTER memory context.
 *
 * mmo9.7.4: the turn hot path never awaits embed+search. It reads a
 * synchronous last-good snapshot via {@link getWikiContextBlock} and schedules
 * an off-path {@link refreshWikiContextBlock}, mirroring active-memory's
 * `getActiveMemoryContext`/`refreshActiveMemoryContext` cached-snapshot model.
 */
export class WikiRetrievalService {
  private readonly deps: WikiRetrievalServiceDeps;
  private readonly searchLimit: number;
  private readonly contexts = new Map<string, { snapshot: WikiContextSnapshot }>();
  private readonly refreshLoops = new Map<string, Promise<WikiContextSnapshot | null>>();

  constructor(deps: WikiRetrievalServiceDeps) {
    this.deps = deps;
    this.searchLimit = deps.searchLimit ?? DEFAULT_WIKI_SEARCH_LIMIT;
  }

  private emit(payload: {
    channelId: string;
    outcome: 'ran' | 'skipped' | 'degraded';
    reason?: string;
    contextClass?: WikiRetrievalContextClass;
    candidateCount?: number;
    selectedCount?: number;
    tokenCap?: number;
    tokenCount?: number;
    error?: string;
    correlation?: Partial<CorrelationMetadata>;
  }): void {
    const { correlation, ...rest } = payload;
    void this.deps.eventBus?.emit('wiki.retrieval', {
      ...rest,
      ...(correlation ?? {}),
      timestamp: Date.now(),
    }).catch((emitError: unknown) => {
      log.debug('Failed to emit wiki retrieval event', { channelId: payload.channelId, error: String(emitError) });
    });
  }

  /**
   * Synchronous last-good read for the turn hot path (mmo9.7.4). Never issues
   * embed or search. Returns a `ready`, empty, non-degraded snapshot when the
   * deterministic gate is closed (disabled, or a zero cap for the turn's
   * class) — that is a skip, not a degradation. Returns null only on a genuine
   * cold cache miss for an enabled lane, which the caller treats as
   * `not_ready` (cold start) and serves an empty block.
   */
  getWikiContextBlock(request: WikiRetrievalRequest): WikiContextSnapshot | null {
    const plan = this.resolveWikiRetrievalPlan(request);
    if (!plan) {
      return this.buildGateSkippedSnapshot(request.channelId);
    }
    const key = resolveWikiContextKey({
      channelId: request.channelId,
      contextClass: plan.contextClass,
      ...(plan.allowedScopes ? { allowedScopes: plan.allowedScopes } : {}),
    });
    const state = this.contexts.get(key);
    return state ? cloneWikiContextSnapshot(state.snapshot) : null;
  }

  /**
   * Off-path refresh, scheduled fire-and-forget by the turn. Runs embed+search,
   * updates the keyed cache, and preserves the existing `wiki.retrieval`
   * ran/skipped/degraded telemetry. A hard embed/search failure keeps the
   * last-good block and only marks the snapshot `degraded`, never clobbering it
   * with an empty block. Concurrent refreshes for the same key coalesce onto a
   * single in-flight run.
   */
  async refreshWikiContextBlock(request: WikiRetrievalRequest): Promise<WikiContextSnapshot | null> {
    const plan = this.resolveWikiRetrievalPlan(request);
    if (!plan) {
      // Deterministic gate closed: preserve the skipped/disabled telemetry the
      // foreground path emitted every turn. Nothing is cached for a closed gate.
      this.emit({ channelId: request.channelId, outcome: 'skipped', reason: 'disabled', correlation: request.correlation });
      return null;
    }
    const key = resolveWikiContextKey({
      channelId: request.channelId,
      contextClass: plan.contextClass,
      ...(plan.allowedScopes ? { allowedScopes: plan.allowedScopes } : {}),
    });
    const existing = this.refreshLoops.get(key);
    if (existing) return existing;
    const run = this.performWikiRefresh(key, plan, request).finally(() => {
      if (this.refreshLoops.get(key) === run) {
        this.refreshLoops.delete(key);
      }
    });
    this.refreshLoops.set(key, run);
    return run;
  }

  private resolveWikiRetrievalPlan(request: WikiRetrievalRequest): WikiRetrievalPlan | null {
    // A page does not say which conversation it came from, so a companion DM
    // gets none, as with the wiki tool's reads (psfn-framework-2dkv1).
    if (isCompanionDmChannel(resolveAudienceChannelId(request))) return null;
    return resolveWikiRetrievalPlan({
      settings: this.deps.getSettings(),
      isDirectMessage: request.isDirectMessage,
      focusActive: request.focusActive,
      multiCompanion: this.deps.getMultiCompanion?.() === true,
      ...(request.currentSiteId ? { currentSiteId: request.currentSiteId } : {}),
    });
  }

  /**
   * A closed deterministic gate (disabled / zero cap) is a `ready` empty
   * snapshot, never a cold miss: the turn serves an empty block with no
   * degradation signal, exactly as the old serial path returned `''`.
   */
  private buildGateSkippedSnapshot(channelId: string): WikiContextSnapshot {
    return {
      key: `gate-skipped:${channelId}`,
      channelId,
      contextClass: null,
      block: '',
      tokenCount: 0,
      selectedCount: 0,
      disclosureWikiSources: [],
      generatedAt: 0,
      lastRefreshStartedAt: 0,
      refreshStatus: 'ready',
    };
  }

  private markWikiRefreshing(key: string, startedAt: number): void {
    const state = this.contexts.get(key);
    // Cold: no snapshot yet, so getWikiContextBlock returns null → not_ready.
    if (!state) return;
    state.snapshot = {
      ...state.snapshot,
      refreshStatus: 'refreshing',
      lastRefreshStartedAt: startedAt,
    };
  }

  /**
   * Hard failure: keep the previous block (last-good) and mark it degraded. The
   * `wiki.retrieval` degraded telemetry was already emitted by the computation.
   * A cold failure (no prior snapshot) has nothing to preserve → null.
   */
  private markWikiDegraded(
    key: string,
    startedAt: number,
    error: string | undefined,
  ): WikiContextSnapshot | null {
    const state = this.contexts.get(key);
    if (!state) return null;
    state.snapshot = {
      ...state.snapshot,
      refreshStatus: 'degraded',
      lastRefreshStartedAt: startedAt,
      lastRefreshCompletedAt: Date.now(),
      ...(error ? { lastRefreshError: error } : {}),
    };
    return cloneWikiContextSnapshot(state.snapshot);
  }

  private async performWikiRefresh(
    key: string,
    plan: WikiRetrievalPlan,
    request: WikiRetrievalRequest,
  ): Promise<WikiContextSnapshot | null> {
    const startedAt = Date.now();
    this.markWikiRefreshing(key, startedAt);
    const computation = await this.computeWikiContext(plan, request);
    if (computation.hardFailed) {
      return this.markWikiDegraded(key, startedAt, computation.degradedError);
    }
    const snapshot: WikiContextSnapshot = {
      key,
      channelId: request.channelId,
      contextClass: computation.contextClass,
      block: computation.block,
      tokenCount: computation.tokenCount,
      selectedCount: computation.selectedCount,
      disclosureWikiSources: computation.disclosureWikiSources,
      generatedAt: startedAt,
      lastRefreshStartedAt: startedAt,
      lastRefreshCompletedAt: Date.now(),
      refreshStatus: 'ready',
    };
    this.contexts.set(key, { snapshot });
    return cloneWikiContextSnapshot(snapshot);
  }

  private async computeWikiContext(
    plan: WikiRetrievalPlan,
    request: WikiRetrievalRequest,
  ): Promise<WikiContextComputation> {
    const empty = (): WikiContextComputation => ({
      block: '',
      tokenCount: 0,
      selectedCount: 0,
      disclosureWikiSources: [],
      contextClass: plan.contextClass,
      hardFailed: false,
    });
    const query = request.queryText.trim();
    if (!query) {
      this.emit({
        channelId: request.channelId,
        outcome: 'skipped',
        reason: 'empty_query',
        contextClass: plan.contextClass,
        tokenCap: plan.tokenCap,
        correlation: request.correlation,
      });
      return empty();
    }
    let matches: AdmissionBoundWikiMatch[];
    let queryEmbedding: Float32Array;
    try {
      if (request.retrievalQueryEmbedding) {
        if (!this.deps.embeddingProvenance) {
          throw new Error('Shared turn retrieval query embedding requires configured wiki embedding provenance');
        }
        queryEmbedding = await request.retrievalQueryEmbedding.resolve({
          turnId: request.turnId ?? '',
          requestId: request.requestId ?? '',
          companionId: request.companionId ?? '',
          channelId: request.channelId,
          ...(request.canonicalContactId ? { canonicalContactId: request.canonicalContactId } : {}),
          queryText: request.queryText,
          provenance: this.deps.embeddingProvenance,
        });
      } else {
        queryEmbedding = await this.deps.embedding.embed(query);
      }
      // plan.allowedScopes is undefined under flag-off → unrestricted, byte-identical.
      matches = await this.deps.projection.search(
        queryEmbedding,
        plan.similarityThreshold,
        this.searchLimit,
        plan.allowedScopes,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn('Wiki retrieval failed closed; turn proceeds without wiki context', {
        channelId: request.channelId,
        error: message,
      });
      this.emit({
        channelId: request.channelId,
        outcome: 'degraded',
        reason: 'search_failed',
        contextClass: plan.contextClass,
        tokenCap: plan.tokenCap,
        error: message,
        correlation: request.correlation,
      });
      return { ...empty(), hardFailed: true, degradedError: message };
    }
    // psfn-framework-1fjvm.2: withhold personal documents whose exact canonical
    // bytes are not admitted. This runs BEFORE the shared-world merge so the
    // personal slice is filtered on its own terms, and it withholds rather than
    // degrading the turn — the rest of the wiki still serves.
    const resolvePersonalDocumentAdmission = this.deps.resolvePersonalDocumentAdmission;
    if (resolvePersonalDocumentAdmission) {
      const candidateCount = matches.length;
      matches = matches.flatMap((match) => {
        const admission = resolvePersonalDocumentAdmission(match.documentId);
        if (!admission) return [];
        return [{
          ...match,
          ...(admission.contentSha256 ? { admittedContentSha256: admission.contentSha256 } : {}),
        }];
      });
      if (matches.length !== candidateCount) {
        log.warn('Wiki retrieval withheld unadmitted personal documents from the prompt', {
          channelId: request.channelId,
          withheld: candidateCount - matches.length,
          candidateCount,
        });
      }
    }
    // s10f9 retrieval union: when the plan grants shared_world scopes, the
    // shared-schema projection is queried with EXACTLY those scopes and the
    // results are merged + re-ranked with the personal matches under the same
    // scoring. With no shared scope granted (flag-off, or unsited) this block
    // does not execute and the personal path above is byte-identical.
    const sharedScopes = (plan.allowedScopes ?? []).filter(isSharedWorldScope);
    let sharedDegradedReason: string | undefined;
    if (sharedScopes.length > 0) {
      if (!this.deps.sharedProjection) {
        sharedDegradedReason = 'shared_projection_unavailable';
        log.warn('Wiki retrieval granted shared scopes but no shared projection is wired; serving personal-only', {
          channelId: request.channelId,
          sharedScopes,
        });
      } else {
        try {
          const sharedMatches = await this.deps.sharedProjection.search(
            queryEmbedding,
            plan.similarityThreshold,
            this.searchLimit,
            sharedScopes,
          );
          matches = mergeWikiSemanticMatches(matches, sharedMatches, this.searchLimit);
        } catch (error) {
          // Partial fail-closed: the shared slice degrades to nothing while the
          // personal matches still serve the turn; the event reports it.
          sharedDegradedReason = 'shared_search_failed';
          log.warn('Wiki shared-scope retrieval failed closed; serving personal-only for this turn', {
            channelId: request.channelId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    if (matches.length === 0) {
      this.emit({
        channelId: request.channelId,
        outcome: sharedDegradedReason ? 'degraded' : 'skipped',
        reason: sharedDegradedReason ?? 'below_threshold',
        contextClass: plan.contextClass,
        candidateCount: 0,
        tokenCap: plan.tokenCap,
        correlation: request.correlation,
      });
      return empty();
    }
    const built = buildWikiContextBlock(matches, plan.tokenCap);
    if (built.selectedCount === 0) {
      this.emit({
        channelId: request.channelId,
        outcome: sharedDegradedReason ? 'degraded' : 'skipped',
        reason: sharedDegradedReason ?? 'budget_exhausted',
        contextClass: plan.contextClass,
        candidateCount: matches.length,
        tokenCap: plan.tokenCap,
        correlation: request.correlation,
      });
      return empty();
    }
    // A shared-slice failure still serves the personal block, but the event is
    // honest about the partial degrade (never a silent 'ran').
    this.emit({
      channelId: request.channelId,
      outcome: sharedDegradedReason ? 'degraded' : 'ran',
      ...(sharedDegradedReason ? { reason: sharedDegradedReason } : {}),
      contextClass: plan.contextClass,
      candidateCount: matches.length,
      selectedCount: built.selectedCount,
      tokenCap: plan.tokenCap,
      tokenCount: built.tokenCount,
      correlation: request.correlation,
    });
    return {
      block: built.block,
      tokenCount: built.tokenCount,
      selectedCount: built.selectedCount,
      disclosureWikiSources: built.disclosureWikiSources,
      contextClass: plan.contextClass,
      hardFailed: false,
    };
  }
}
