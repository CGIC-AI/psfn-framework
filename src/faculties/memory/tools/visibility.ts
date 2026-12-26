import type { MemoryStorePort } from '../memory-store-port.js';
import { collectActiveMemories } from '../active-memory-scan.js';
import type {
  MemoryScopeKind,
  MemoryScopeQuery,
  PurrMemory,
} from '../types.js';
import { memoryLifecycleDisposition } from '../current-memory.js';
import {
  memoryMatchesScopeQuery,
  normalizeMemoryScopeQuery,
  VALID_MEMORY_SCOPE_KINDS,
} from '../types.js';
import {
  TRUST_LEVELS,
  type TrustLevel,
} from '../../../system/trust/types.js';
import {
  CHANNEL_PRIVACY_VALUES,
  type ChannelPrivacy,
} from '../../../system/trust/context-envelope.js';
import { classifyChannelDisclosure } from '../../../system/trust/policy.js';
import { getRequestContext, resolveAudienceChannelId } from '../../../primitives/llm/request-context.js';
import type { OwnConversation } from '../../../shared/contracts/own-conversation.js';
import {
  evaluateRetrievalAccessDecision,
  summarizeWithheldMemories,
  type RetrievalAccessOptions,
} from '../retrieval/access.js';
import type {
  SharedBackgroundResult,
  SharedBackgroundSource,
} from '../retrieval/shared-background.js';
import {
  type MemoryWithheldSummary,
} from '../withheld-summary.js';
import {
  lexicalMemoryScoreToSimilarity,
  normalizeLexicalMemoryQuery,
  scoreLexicalMemoryMatch,
  tokenizeLexicalMemoryQuery,
} from '../lexical-match.js';

const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_INSTANT_WITH_ZONE_PATTERN = /^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:?\d{2})$/i;

type TimelineRangeParams = {
  date?: unknown;
  after?: unknown;
  before?: unknown;
};

type TimelineRangeResult =
  | { ok: true; from?: string; to?: string; label: string }
  | { ok: false; error: string };

type MemoryVisibilityParams = {
  channel_id?: unknown;
  channelId?: unknown;
  trust_level?: unknown;
  trustLevel?: unknown;
  channel_visibility?: unknown;
  channelVisibility?: unknown;
  canonical_contact_id?: unknown;
  canonicalContactId?: unknown;
};

export interface MemoryToolVisibility {
  ok: true;
  channelId: string;
  /** The conversation that receives the result; a delegated worker's is not its own channel. */
  audienceChannelId: string;
  /** The private channels that are one conversation with this turn; never a tool argument. */
  ownConversation?: OwnConversation;
  trustLevel: TrustLevel;
  channelVisibility: ChannelPrivacy;
  /** Broadcast flag from channel classification (viewer context carries privacy only). */
  broadcast: boolean;
  canonicalContactId?: string;
}

type TimelineVisibilityResult = MemoryToolVisibility | { ok: false; error: string };

export type MemoryVisibilityAction =
  | 'search'
  | 'episode_search'
  | 'timeline'
  | 'get'
  | 'census'
  | 'exists'
  | 'shared_background';

type MemoryScopeFilterParams = {
  contact_id?: unknown;
  contactId?: unknown;
  scope_kind?: unknown;
  scopeKind?: unknown;
  scope_id?: unknown;
  scopeId?: unknown;
  scope_tag?: unknown;
  scopeTag?: unknown;
  include_archived?: unknown;
  includeArchived?: unknown;
};

type MemoryScopeFilterResult =
  | {
    ok: true;
    contactId?: string;
    scopeQuery?: MemoryScopeQuery;
  }
  | { ok: false; error: string };

/** Filters an active-memory scan (archived memories are never scanned). */
export interface MemoryVisibilityFilter {
  contactId?: string;
  scopeQuery?: MemoryScopeQuery;
}

export interface MemoryAccessPartition<T extends PurrMemory = PurrMemory> {
  visible: T[];
  withheld: T[];
  withheldSummary?: MemoryWithheldSummary;
}

export function resolveTimelineRange(
  params: TimelineRangeParams,
  now: () => Date = () => new Date(),
): TimelineRangeResult {
  const date = normalizeOptionalToolString(params.date);
  const after = normalizeOptionalToolString(params.after);
  const before = normalizeOptionalToolString(params.before);

  if (date && (after || before)) {
    return { ok: false, error: 'Error: provide either date or after/before for action=timeline, not both' };
  }

  if (date) {
    const dayRange = normalizeTimelineDate(date);
    if (!dayRange) {
      return { ok: false, error: 'Error: date must be a valid YYYY-MM-DD UTC date for action=timeline' };
    }
    return {
      ok: true,
      from: dayRange.from,
      to: dayRange.to,
      label: `date ${date}`,
    };
  }

  if (!after && !before) {
    // No range: navigate today (UTC) instead of failing, so a timeline call in
    // a parallel tool batch never cancels its siblings (psfn-framework-jequ8).
    const today = now().toISOString().slice(0, 10);
    const todayRange = normalizeTimelineDate(today);
    if (!todayRange) {
      throw new Error(`timeline default date is not a valid UTC day: ${today}`);
    }
    return {
      ok: true,
      from: todayRange.from,
      to: todayRange.to,
      label: `date ${today} (default: today UTC; pass date or after/before for another range)`,
    };
  }

  const from = after ? normalizeTimelineBoundary(after, 'after', 'start') : undefined;
  if (from && 'error' in from) {
    return { ok: false, error: from.error };
  }
  const to = before ? normalizeTimelineBoundary(before, 'before', 'end') : undefined;
  if (to && 'error' in to) {
    return { ok: false, error: to.error };
  }

  const normalizedFrom = from?.value;
  const normalizedTo = to?.value;
  if (normalizedFrom && normalizedTo && normalizedFrom > normalizedTo) {
    return { ok: false, error: 'Error: after must be before or equal to before for action=timeline' };
  }

  return {
    ok: true,
    ...(normalizedFrom ? { from: normalizedFrom } : {}),
    ...(normalizedTo ? { to: normalizedTo } : {}),
    label: normalizedFrom && normalizedTo
      ? `range ${normalizedFrom} to ${normalizedTo}`
      : normalizedFrom
        ? `range after ${normalizedFrom}`
        : `range before ${normalizedTo}`,
  };
}

export function resolveMemoryVisibility(
  params: MemoryVisibilityParams,
  action: MemoryVisibilityAction,
): TimelineVisibilityResult {
  const requestContext = getRequestContext();
  // Authorization inputs — the channel the read is authorized against, the
  // viewer trust level, and the channel privacy — are ingress-owned facts, just
  // like the memory subject below. Whenever a request context exists (ALWAYS the
  // case inside a model-driven turn, where the runtime installs it at ingress),
  // these come from the context ALONE; model-supplied tool arguments must never
  // widen or re-authorize the read. A model that emits `channel_id`/`trust_level`/
  // `channel_visibility` cannot override the viewer's real channel/trust, so it
  // can neither drill into another channel's verbatim transcript (action=get) nor
  // enumerate another channel's episode metadata (action=timeline/census/exists).
  //
  // Model-supplied arguments are honored ONLY when there is no request context at
  // all — i.e. a trusted, context-free caller such as the admin/post-rollout
  // tool-conformance sweep, which runs outside any turn (see
  // core/agent/tool-conformance/probe-registry.ts). A model can never reach that
  // branch, because model tool calls always execute within a turn's context.
  const hasRequestContext = requestContext !== undefined;
  const channelId = hasRequestContext
    ? normalizeOptionalToolString(requestContext.channelId)
    : normalizeOptionalToolString(params.channel_id)
      ?? normalizeOptionalToolString(params.channelId);
  const trustLevelResult = normalizeTimelineTrustLevel(
    hasRequestContext
      ? requestContext.viewerTrustLevel
      : (params.trust_level ?? params.trustLevel),
    action,
  );
  const visibilityResult = normalizeTimelineChannelVisibility(
    hasRequestContext
      ? requestContext.viewerChannelPrivacy
      : (params.channel_visibility ?? params.channelVisibility),
    action,
  );
  // Contact identity is an ingress-owned authorization fact. Tool arguments
  // are model-controlled and must never select the memory subject.
  const canonicalContactId = normalizeOptionalToolString(requestContext?.viewerMemorySubjectContactId);

  if (!channelId) {
    return { ok: false, error: `Error: channel_id is required for action=${action} when no request context channel is available` };
  }
  if (!trustLevelResult.ok) {
    return { ok: false, error: trustLevelResult.error };
  }
  if (!visibilityResult.ok) {
    return { ok: false, error: visibilityResult.error };
  }

  return {
    ok: true,
    channelId,
    audienceChannelId: resolveAudienceChannelId(requestContext) ?? channelId,
    ...(requestContext?.ownConversation ? { ownConversation: requestContext.ownConversation } : {}),
    trustLevel: trustLevelResult.value,
    channelVisibility: visibilityResult.value,
    broadcast: classifyChannelDisclosure(channelId).broadcast,
    ...(canonicalContactId ? { canonicalContactId } : {}),
  };
}

export function normalizeOptionalToolString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeTimelineTrustLevel(
  value: unknown,
  action: MemoryVisibilityAction,
): { ok: true; value: TrustLevel } | { ok: false; error: string } {
  const normalized = normalizeOptionalToolString(value);
  if (!normalized) {
    return { ok: false, error: `Error: trust_level is required for action=${action} when no request context trust is available` };
  }
  if ((TRUST_LEVELS as readonly string[]).includes(normalized)) {
    return { ok: true, value: normalized as TrustLevel };
  }
  return {
    ok: false,
    error: `Error: invalid trust_level "${normalized}" for action=${action}. Must be one of: ${TRUST_LEVELS.join(', ')}`,
  };
}

function normalizeTimelineChannelVisibility(
  value: unknown,
  action: MemoryVisibilityAction,
): { ok: true; value: ChannelPrivacy } | { ok: false; error: string } {
  const normalized = normalizeOptionalToolString(value);
  if (!normalized) {
    return {
      ok: false,
      error: `Error: channel_visibility is required for action=${action} when no request context visibility is available`,
    };
  }
  if ((CHANNEL_PRIVACY_VALUES as readonly string[]).includes(normalized)) {
    return { ok: true, value: normalized as ChannelPrivacy };
  }
  return {
    ok: false,
    error: `Error: invalid channel_visibility "${normalized}" for action=${action}. Must be one of: ${CHANNEL_PRIVACY_VALUES.join(', ')}`,
  };
}

function normalizeTimelineDate(value: string): { from: string; to: string } | null {
  const dateParts = parseDateOnlyParts(value);
  if (!dateParts) return null;
  return {
    from: new Date(Date.UTC(dateParts.year, dateParts.month - 1, dateParts.day, 0, 0, 0, 0)).toISOString(),
    to: new Date(Date.UTC(dateParts.year, dateParts.month - 1, dateParts.day, 23, 59, 59, 999)).toISOString(),
  };
}

function normalizeTimelineBoundary(
  value: string,
  field: 'after' | 'before',
  dateOnlyEdge: 'start' | 'end',
): { value: string } | { error: string } {
  const dateRange = normalizeTimelineDate(value);
  if (dateRange) {
    return { value: dateOnlyEdge === 'start' ? dateRange.from : dateRange.to };
  }
  if (!ISO_INSTANT_WITH_ZONE_PATTERN.test(value)) {
    return {
      error: `Error: ${field} must be a valid YYYY-MM-DD date or ISO-8601 timestamp with timezone for action=timeline`,
    };
  }
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    return {
      error: `Error: ${field} must be a valid YYYY-MM-DD date or ISO-8601 timestamp with timezone for action=timeline`,
    };
  }
  return { value: new Date(timestamp).toISOString() };
}

function parseDateOnlyParts(value: string): { year: number; month: number; day: number } | null {
  const match = DATE_ONLY_PATTERN.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function normalizeOptionalBoolean(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  }
  return fallback;
}

export function resolveMemoryVisibilityFilter(
  params: MemoryScopeFilterParams,
  defaultIncludeArchived: boolean,
): MemoryScopeFilterResult & { includeArchived?: boolean } {
  const contactId = normalizeOptionalToolString(params.contact_id)
    ?? normalizeOptionalToolString(params.contactId);
  const rawScopeKind = normalizeOptionalToolString(params.scope_kind)
    ?? normalizeOptionalToolString(params.scopeKind);
  const scopeId = normalizeOptionalToolString(params.scope_id)
    ?? normalizeOptionalToolString(params.scopeId);
  const scopeTag = normalizeOptionalToolString(params.scope_tag)
    ?? normalizeOptionalToolString(params.scopeTag);
  const includeArchived = normalizeOptionalBoolean(
    params.include_archived ?? params.includeArchived,
    defaultIncludeArchived,
  );

  let scopeKind: MemoryScopeKind | undefined;
  if (rawScopeKind) {
    if (!(VALID_MEMORY_SCOPE_KINDS as readonly string[]).includes(rawScopeKind)) {
      return {
        ok: false,
        error: `Error: invalid scope_kind "${rawScopeKind}". Must be one of: ${VALID_MEMORY_SCOPE_KINDS.join(', ')}`,
      };
    }
    scopeKind = rawScopeKind as MemoryScopeKind;
  }
  if ((scopeKind && !scopeId) || (!scopeKind && scopeId)) {
    return { ok: false, error: 'Error: scope_kind and scope_id must be provided together' };
  }

  const scopeQuery = normalizeMemoryScopeQuery({
    ...(scopeKind && scopeId ? { refs: [{ kind: scopeKind, id: scopeId }] } : {}),
    ...(scopeTag ? { tags: [scopeTag] } : {}),
    mode: 'only',
  });
  return {
    ok: true,
    ...(contactId ? { contactId } : {}),
    ...(scopeQuery ? { scopeQuery } : {}),
    includeArchived,
  };
}

function memoryState(memory: Pick<PurrMemory, 'deletedAt' | 'supersededBy'>): 'active' | 'archived' {
  return memoryLifecycleDisposition(memory) === 'current' ? 'active' : 'archived';
}

function memoryMatchesVisibilityFilter(memory: PurrMemory, filter: MemoryVisibilityFilter): boolean {
  if (memoryState(memory) === 'archived') return false;
  if (filter.contactId && memory.contactId !== filter.contactId) return false;
  if (filter.scopeQuery && !memoryMatchesScopeQuery(memory, filter.scopeQuery)) return false;
  return true;
}

export async function listFilteredMemories(
  memoryStore: MemoryStorePort,
  filter: MemoryVisibilityFilter,
): Promise<PurrMemory[]> {
  // Keyset pages of active memories, one page resident at a time; only the
  // filtered matches are retained (psfn-framework-dnaqt).
  return await collectActiveMemories(memoryStore, memory => memoryMatchesVisibilityFilter(memory, filter));
}

export function partitionVisibleMemories<T extends PurrMemory & { similarity?: number }>(
  memories: readonly T[],
  access: RetrievalAccessOptions,
): MemoryAccessPartition<T> {
  const visible: T[] = [];
  const withheld: T[] = [];
  for (const memory of memories) {
    const decision = evaluateRetrievalAccessDecision(memory, access);
    if (decision.allowed) {
      visible.push(memory);
    } else {
      withheld.push(memory);
    }
  }
  const { summary } = summarizeWithheldMemories(memories, access);
  return {
    visible,
    withheld,
    ...(summary ? { withheldSummary: summary } : {}),
  };
}

function incrementCount(counts: Record<string, number>, key: string): void {
  const normalized = key.trim();
  if (!normalized) return;
  counts[normalized] = (counts[normalized] ?? 0) + 1;
}

function countBy<T>(items: readonly T[], keyForItem: (item: T) => string | undefined): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    incrementCount(counts, keyForItem(item) ?? 'none');
  }
  return counts;
}

function formatCounts(counts: Record<string, number>, maxEntries = 8): string {
  const entries = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .sort(([leftKey, leftCount], [rightKey, rightCount]) => rightCount - leftCount || leftKey.localeCompare(rightKey));
  if (entries.length === 0) return 'none';
  const visible = entries.slice(0, maxEntries).map(([key, count]) => `${key}: ${count}`);
  const hiddenCount = entries.length - visible.length;
  if (hiddenCount > 0) visible.push(`${hiddenCount} more`);
  return visible.join(', ');
}

function scopeRefLabel(memory: PurrMemory): string | undefined {
  if (!memory.scopeRef) return undefined;
  return `${memory.scopeRef.kind}:${memory.scopeRef.id}`;
}

function formatVisibleMemoryBreakdown(visible: readonly PurrMemory[]): string[] {
  if (visible.length === 0) return [];
  const lines = [
    `- By type: ${formatCounts(countBy(visible, memory => memory.type))}.`,
    `- By sensitivity: ${formatCounts(countBy(visible, memory => memory.sensitivity))}.`,
    `- By state: ${formatCounts(countBy(visible, memoryState))}.`,
  ];
  const contactCounts = countBy(visible, memory => memory.contactId ?? 'not contact-scoped');
  lines.push(`- By contact scope: ${formatCounts(contactCounts)}.`);
  const scopeRefCounts = countBy(visible, memory => scopeRefLabel(memory) ?? 'not scope-ref-scoped');
  lines.push(`- By scope ref: ${formatCounts(scopeRefCounts)}.`);
  const scopeTagCounts = countBy(
    visible.flatMap(memory => memory.scopeTags?.length ? memory.scopeTags : ['not scope-tag-scoped']),
    tag => tag,
  );
  lines.push(`- By scope tag: ${formatCounts(scopeTagCounts)}.`);
  return lines;
}

export function formatMemoryCensusResult(partition: MemoryAccessPartition): string {
  const lines = ['Memory census:'];
  const visibleCount = partition.visible.length;
  if (visibleCount === 0) {
    lines.push('- No memories matched the requested filters.');
    lines.push('No memory text returned.');
    return lines.join('\n');
  }

  lines.push(`- Visible memories: ${visibleCount}.`);
  lines.push(...formatVisibleMemoryBreakdown(partition.visible));
  lines.push('No memory text returned.');
  return lines.join('\n');
}

export function formatMemoryExistsResult(partition: MemoryAccessPartition): string {
  const visibleCount = partition.visible.length;
  const lines = ['Memory exists check:'];
  if (visibleCount === 0) {
    lines.push('- Result: no matching memories found for the requested topic and filters.');
    lines.push('No memory text returned.');
    return lines.join('\n');
  }

  lines.push(`- Result: yes, ${visibleCount} visible matching ${visibleCount === 1 ? 'memory' : 'memories'} found.`);
  lines.push(...formatVisibleMemoryBreakdown(partition.visible));
  lines.push('No memory text returned.');
  return lines.join('\n');
}

const SHARED_BACKGROUND_SOURCE_LABELS: Record<SharedBackgroundSource, string> = {
  edge_evidence: 'edge-evidence',
  co_mention: 'co-mention',
  shared_room: 'shared-room',
};

function formatSharedBackgroundSources(sources: readonly SharedBackgroundSource[]): string {
  if (sources.length === 0) return 'unknown';
  return sources.map(source => SHARED_BACKGROUND_SOURCE_LABELS[source]).join(', ');
}

export function formatSharedBackgroundResult(result: SharedBackgroundResult): string {
  const nameA = result.contactADisplayName ?? result.contactAId;
  const nameB = result.contactBDisplayName ?? result.contactBId;
  const lines = [`Shared background between ${nameA} and ${nameB}:`];

  if (!result.resolved) {
    const missing = result.missingContactIds.length > 0
      ? result.missingContactIds.join(', ')
      : 'one or both contacts';
    lines.push(`- Could not resolve both contacts (${missing}). No shared background returned.`);
    lines.push('No memory text returned.');
    return lines.join('\n');
  }

  if (result.items.length === 0) {
    lines.push('- No shared-background memories are visible in this context.');
  } else {
    lines.push(`- Visible shared-background memories: ${result.items.length}.`);
    for (const item of result.items) {
      lines.push(
        `- [${formatSharedBackgroundSources(item.sources)}] `
        + `(${item.memory.type}; ${item.memory.sensitivity}): ${item.memory.text}`,
      );
    }
  }

  if (result.truncated) {
    lines.push(`- Result truncated to the top ${result.limit} by evidence-source priority, then salience, then recency.`);
  }

  return lines.join('\n');
}

export function filterTopicMatches(memories: readonly PurrMemory[], query: string): Array<PurrMemory & { similarity: number }> {
  const normalizedQuery = normalizeLexicalMemoryQuery(query);
  const tokens = tokenizeLexicalMemoryQuery(normalizedQuery);
  if (tokens.length === 0) return [];
  return memories
    .map((memory) => {
      const score = scoreLexicalMemoryMatch(memory, tokens, normalizedQuery);
      if (score <= 0) return null;
      return {
        ...memory,
        similarity: lexicalMemoryScoreToSimilarity(score),
      };
    })
    .filter((memory): memory is PurrMemory & { similarity: number } => memory !== null)
    .sort((left, right) => (
      right.similarity - left.similarity
      || right.salience - left.salience
      || right.extractedAt - left.extractedAt
    ));
}
