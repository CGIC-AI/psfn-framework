import type { ContextMessage } from '../../../shared/contracts/runtime.js';
import {
  buildAuthenticityProvenance,
  DERIVED_DETAIL_LOSS_NOTE,
} from '../../../shared/authenticity-provenance.js';
import { RESPONSE_CONTROL_TOOL_NAME } from '../../../shared/agent-response-disposition.js';
import type { ChannelMeta } from '../../../system/trust/policy.js';
import type { ChannelPrivacy } from '../../../system/trust/context-envelope.js';
import type { UserContinuityStore } from '../continuity.js';
import type { SessionEntry } from '../types.js';
import {
  formatAttributedSystemContent,
  formatGroupUserMessageContent,
  isIntentionAppraisalArtifact,
  normalizeSessionEntryAttribution,
} from '../entry-attribution.js';
import {
  MASKED_TOOL_OBSERVATION_CONTENT,
  parseToolObservationMetadata,
  type ToolObservationMetadata,
} from '../tool-observation.js';
import { BODY_MOVEMENT_LEAD, bodyMovementLine, readBodyMovement } from '../body-movement.js';
import { resolveSessionEntryTurnContext } from '../turn-provenance.js';
import {
  isUntrustedVisibility,
  parseChannelVisibility,
  parseMirrorMetadata,
  isNonConversationalSessionEntry,
  wrapUntrustedContext,
} from '../manager-primitives.js';
import {
  filterSupersededTemporalWakeupRefreshers,
} from '../session-lane-metadata.js';
import { describeBondedChannel } from '../channel-bond.js';
import { parseChannelBondEntryMarker } from '../channel-bond-entry.js';
import { INTAKE_FIREWALL_NOTICE_TEMPLATES } from '../../cogsec/intake-firewall-notice-templates.js';
import { formatActiveDateTimeCompact, formatActiveWeekdayShort } from '../../../shared/time/active-timezone.js';
import {
  CAPABILITY_TIER_CHANGE_NOTICE_AUTHOR_ID,
  CAPABILITY_TIER_CHANGE_NOTICE_AUTHOR_NAME,
  CAPABILITY_TIER_CHANGE_NOTICE_PREFIX,
  CAPABILITY_TIER_CHANGE_NOTICE_PROVENANCE_NOTE,
} from '../../../system/capabilities/change-notice.js';

const ARTIFACT_IMAGE_TOOL_NAMES = new Set(['selfie_create', 'generate_image']);
const GENERATED_IMAGE_STATUS_PATTERN = /"status"\s*:\s*"image_generated"/u;
const PENDING_IMAGE_ATTACHMENT_PATTERN = /"attachmentPending"\s*:\s*true/u;

function isCanonicalCapabilityTierChangeNotice(entry: SessionEntry): boolean {
  return entry.role === 'system'
    && entry.authorId?.trim() === CAPABILITY_TIER_CHANGE_NOTICE_AUTHOR_ID
    && entry.authorName?.trim() === CAPABILITY_TIER_CHANGE_NOTICE_AUTHOR_NAME
    && entry.content.trimStart().startsWith(CAPABILITY_TIER_CHANGE_NOTICE_PREFIX);
}

function renderImageToolHistoryProvenance(
  entry: SessionEntry,
  metadata: ToolObservationMetadata,
): string | null {
  if (
    metadata.isError !== false
    || !ARTIFACT_IMAGE_TOOL_NAMES.has(metadata.toolName)
    || !GENERATED_IMAGE_STATUS_PATTERN.test(entry.content)
    || !PENDING_IMAGE_ATTACHMENT_PATTERN.test(entry.content)
  ) {
    return null;
  }

  const nextRequest = metadata.toolName === 'selfie_create'
    ? 'call selfie_create again for a new selfie'
    : 'call generate_image again for a new image';
  return `[Prior image tool success] ${metadata.toolName} produced a pending image attachment in that turn. `
    + `Assistant text alone never creates an attachment; ${nextRequest}.`;
}

/** Without a trace of it she takes a wave back one turn later. The stored summary outlives masking. */
function renderBodyMovementHistory(metadata: ToolObservationMetadata): string | null {
  const movement = readBodyMovement(metadata);
  return movement ? `[Your body in that turn] ${BODY_MOVEMENT_LEAD}${movement}` : null;
}

/**
 * Stands behind a message that she answered with a movement alone. That answer has no message of hers, so without the
 * note the next question joins this one, and she concludes that she cannot answer without words.
 */
const ANSWERED_BY_MOVEMENT = '[You answered this with a movement, without words.]';

/** One damaged row must not end the conversation, so it belongs to no turn. */
function turnIdOf(entry: SessionEntry): string | null {
  try {
    return resolveSessionEntryTurnContext(entry).turnId;
  } catch {
    return null;
  }
}

/** The turns in which she moved and wrote nothing, on purpose. Words of hers in the same turn were an answer. */
function turnsAnsweredByMovement(entries: readonly SessionEntry[]): ReadonlySet<string | null> {
  const moved = new Set<string | null>();
  const silent = new Set<string | null>();
  for (const entry of entries) {
    if (entry.role === 'assistant') {
      if (silent.size > 0) silent.delete(turnIdOf(entry));
    } else if (bodyMovementLine(entry) !== null) {
      moved.add(turnIdOf(entry));
    } else if (
      entry.role === 'tool'
      && entry.authorName === RESPONSE_CONTROL_TOOL_NAME
      && parseToolObservationMetadata(entry.metadata)?.isError === false
    ) {
      silent.add(turnIdOf(entry));
    }
  }
  silent.delete(null);
  return new Set([...silent].filter(turnId => moved.has(turnId)));
}

// Minute-resolution provenance stamp for rendered history. Returns undefined on
// missing/invalid timestamps so context assembly never crashes on bad data.
function entryStampLabel(timestamp: number): string | undefined {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return undefined;
  const at = new Date(timestamp);
  return `${formatActiveWeekdayShort(at)} ${formatActiveDateTimeCompact(at)}`;
}

/**
 * Canonical matcher for the `[Weekday MM-DD-YY HH:MM] ` prefix that
 * `entryStampLabel` renders onto history/context lines (see the `[${stampLabel}]`
 * wrapping in `entriesToMessages`). Exported so tests and harnesses assert
 * against ONE source of truth instead of each re-encoding the stamp shape as a
 * private regex (bead 2x37.9 item 4). Non-global by design: safe to share across
 * `.replace`, `.test`, and `.toMatch` without a lastIndex hazard.
 */
export const HISTORY_STAMP_PREFIX_RE = /^\[[A-Z][a-z]{2} \d{2}-\d{2}-\d{2} \d{2}:\d{2}\] /;

function continuityEntryKey(entry: SessionEntry): string {
  return [
    String(entry.timestamp),
    String(entry.id),
    entry.role,
    entry.originChannelId ?? entry.channelId,
    entry.authorId ?? '',
    entry.content,
  ].join('|');
}

function compareSessionEntriesChronologically(left: SessionEntry, right: SessionEntry): number {
  const timestampDelta = left.timestamp - right.timestamp;
  if (timestampDelta !== 0) return timestampDelta;
  return left.id - right.id;
}

function interleaveMirrorEntriesChronologically(entries: readonly SessionEntry[]): SessionEntry[] {
  const appendOrderedEntries: SessionEntry[] = [];
  const mirrors: SessionEntry[] = [];

  for (const entry of entries) {
    const hasSortableTimestamp = Number.isFinite(entry.timestamp) && entry.timestamp > 0;
    if (hasSortableTimestamp && parseMirrorMetadata(entry.metadata)) {
      mirrors.push(entry);
    } else {
      appendOrderedEntries.push(entry);
    }
  }

  if (mirrors.length === 0) return [...entries];

  const mirrorsByInsertionPoint = Array.from(
    { length: appendOrderedEntries.length + 1 },
    (): SessionEntry[] => [],
  );
  mirrors.sort(compareSessionEntriesChronologically);
  for (const mirror of mirrors) {
    const firstLaterEntryIndex = appendOrderedEntries.findIndex(entry => (
      Number.isFinite(entry.timestamp)
      && entry.timestamp > 0
      && entry.timestamp > mirror.timestamp
    ));
    const insertionPoint = firstLaterEntryIndex < 0
      ? appendOrderedEntries.length
      : firstLaterEntryIndex;
    const bucket = mirrorsByInsertionPoint[insertionPoint];
    if (!bucket) continue;
    bucket.push(mirror);
  }

  const interleaved: SessionEntry[] = [];
  for (let index = 0; index < appendOrderedEntries.length; index += 1) {
    const entry = appendOrderedEntries[index];
    if (!entry) continue;
    interleaved.push(...(mirrorsByInsertionPoint[index] ?? []), entry);
  }
  interleaved.push(...(mirrorsByInsertionPoint[appendOrderedEntries.length] ?? []));
  return interleaved;
}

function directUserProvenance(entry: SessionEntry): ContextMessage['provenance'] {
  return buildAuthenticityProvenance({
    kind: 'user_direct',
    sourceAuthor: 'partner',
    transformedBy: 'none',
    wording: 'direct',
    directSpeech: true,
    detailLoss: 'none',
    emotionalTexture: 'preserved',
    safeAsPartnerSpeech: true,
    sourceSpanCount: 1,
    sourceEntryIds: [entry.id],
  });
}

function companionDirectProvenance(entry: SessionEntry): ContextMessage['provenance'] {
  return buildAuthenticityProvenance({
    kind: 'companion_direct',
    sourceAuthor: 'companion',
    transformedBy: 'none',
    wording: 'direct',
    directSpeech: true,
    detailLoss: 'none',
    emotionalTexture: 'preserved',
    safeAsPartnerSpeech: false,
    sourceSpanCount: 1,
    sourceEntryIds: [entry.id],
  });
}

function systemNoteProvenance(entry: SessionEntry): ContextMessage['provenance'] {
  return buildAuthenticityProvenance({
    kind: 'system_note',
    sourceAuthor: 'system',
    transformedBy: 'system',
    wording: 'direct',
    directSpeech: false,
    detailLoss: 'none',
    emotionalTexture: 'unknown',
    safeAsPartnerSpeech: false,
    sourceSpanCount: 1,
    sourceEntryIds: [entry.id],
    ...(isCanonicalCapabilityTierChangeNotice(entry)
      ? { notes: [CAPABILITY_TIER_CHANGE_NOTICE_PROVENANCE_NOTE] }
      : {}),
  });
}

function toolResultProvenance(
  entry: SessionEntry,
  metadata: ToolObservationMetadata,
): ContextMessage['provenance'] {
  const isRedacted = entry.content === MASKED_TOOL_OBSERVATION_CONTENT || metadata.truncated;
  return buildAuthenticityProvenance({
    kind: 'tool_result',
    sourceAuthor: 'tool',
    transformedBy: isRedacted ? 'redaction' : 'tool',
    wording: isRedacted ? 'redacted' : 'transformed',
    directSpeech: false,
    detailLoss: isRedacted ? 'possible' : 'none',
    emotionalTexture: 'unknown',
    safeAsPartnerSpeech: false,
    sourceSpanCount: 1,
    sourceEntryIds: [entry.id],
    notes: isRedacted ? [DERIVED_DETAIL_LOSS_NOTE] : undefined,
  });
}

function provenanceForEntry(
  entry: SessionEntry,
  attributionRole: SessionEntry['role'],
  toolObservation?: ToolObservationMetadata,
): ContextMessage['provenance'] {
  if (entry.role === 'tool' && toolObservation) {
    return toolResultProvenance(entry, toolObservation);
  }
  if (attributionRole === 'system') {
    return systemNoteProvenance(entry);
  }
  if (attributionRole === 'assistant') {
    return companionDirectProvenance(entry);
  }
  return directUserProvenance(entry);
}

function shouldRenderGroupUserAttribution(visibility: ChannelPrivacy): boolean {
  return visibility !== 'private';
}

function mergeProvenance(
  left: ContextMessage['provenance'],
  right: ContextMessage['provenance'],
): ContextMessage['provenance'] {
  if (!left || !right) return left ?? right;
  if (
    left.kind !== right.kind
    || left.sourceAuthor !== right.sourceAuthor
    || left.transformedBy !== right.transformedBy
    || left.wording !== right.wording
    || left.directSpeech !== right.directSpeech
    || left.detailLoss !== right.detailLoss
    || left.emotionalTexture !== right.emotionalTexture
    || left.safeAsPartnerSpeech !== right.safeAsPartnerSpeech
  ) {
    return buildAuthenticityProvenance({
      kind: 'projection',
      sourceAuthor: 'mixed',
      transformedBy: 'runtime',
      wording: 'transformed',
      directSpeech: false,
      detailLoss: 'possible',
      emotionalTexture: 'unknown',
      safeAsPartnerSpeech: false,
      sourceSpanCount: (left.sourceSpanCount ?? 1) + (right.sourceSpanCount ?? 1),
      sourceEntryIds: [
        ...(left.sourceEntryIds ?? []),
        ...(right.sourceEntryIds ?? []),
      ],
      notes: [
        ...(left.notes ?? []),
        ...(right.notes ?? []),
        'Merged context spans carry mixed provenance and must not be treated as partner-authored speech.',
      ],
    });
  }
  return buildAuthenticityProvenance({
    kind: left.kind,
    sourceAuthor: left.sourceAuthor,
    transformedBy: left.transformedBy,
    wording: left.wording,
    directSpeech: left.directSpeech,
    detailLoss: left.detailLoss,
    emotionalTexture: left.emotionalTexture,
    safeAsPartnerSpeech: left.safeAsPartnerSpeech,
    sourceSpanCount: (left.sourceSpanCount ?? 1) + (right.sourceSpanCount ?? 1),
    sourceEntryIds: [
      ...(left.sourceEntryIds ?? []),
      ...(right.sourceEntryIds ?? []),
    ],
    notes: [
      ...(left.notes ?? []),
      ...(right.notes ?? []),
    ],
  });
}

export function getMergedContinuity(params: {
  continuityStore: UserContinuityStore | null;
  canonicalUserId: string;
  limit: number;
  fallbackUserIds: string[];
  channelId: string;
  channelMeta?: ChannelMeta;
  isChannelEligible: (channelId: string) => boolean;
}): SessionEntry[] {
  if (!params.continuityStore || !params.canonicalUserId) return [];

  const candidateUserIds = [
    params.canonicalUserId,
    ...params.fallbackUserIds.filter(id => id && id !== params.canonicalUserId),
  ];

  const merged: SessionEntry[] = [];
  const seen = new Set<string>();

  for (const candidateUserId of candidateUserIds) {
    // Apply liveness before the caller's result limit. A retired/test channel
    // burst at the tail must not hide an older entry from a linked channel.
    const entries = params.continuityStore.getRecent(
      candidateUserId,
      params.continuityStore.count(candidateUserId),
      params.channelId,
      params.channelId,
      params.channelMeta,
    );

    for (const entry of entries) {
      const sourceChannelId = entry.originChannelId ?? entry.channelId;
      if (!params.isChannelEligible(sourceChannelId)) continue;
      const key = continuityEntryKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(entry);
    }
  }

  merged.sort(compareSessionEntriesChronologically);

  if (merged.length <= params.limit) return merged;
  return merged.slice(-params.limit);
}

export function entriesToMessages(
  entries: SessionEntry[],
  defaultVisibility: ChannelPrivacy,
  _includeTrustTags: boolean = true,
  preserveLeadingAssistant: boolean = false,
  renderGroupUserAttribution: boolean = true,
): ContextMessage[] {
  const messages: Array<ContextMessage & {
    sourceRole: SessionEntry['role'];
    stampLabel?: string;
  }> = [];

  const renderEntries = interleaveMirrorEntriesChronologically(
    filterSupersededTemporalWakeupRefreshers(entries),
  );
  const answeredByMovement = turnsAnsweredByMovement(renderEntries);
  for (const entry of renderEntries) {
    const isCapabilityTierChangeNotice = isCanonicalCapabilityTierChangeNotice(entry);
    if (isNonConversationalSessionEntry(entry)) {
      continue;
    }
    if (isIntentionAppraisalArtifact(entry) && !isCapabilityTierChangeNotice) {
      continue;
    }
    if (entry.role === 'tool') {
      const toolObservation = parseToolObservationMetadata(entry.metadata);
      if (toolObservation) {
        const content = renderImageToolHistoryProvenance(entry, toolObservation)
          ?? renderBodyMovementHistory(toolObservation);
        if (!content) continue;
        const stampLabel = entryStampLabel(entry.timestamp);
        messages.push({
          role: 'system',
          content: stampLabel !== undefined ? `[${stampLabel}] ${content}` : content,
          provenance: toolResultProvenance(entry, toolObservation),
          sourceRole: entry.role,
          ...(stampLabel !== undefined ? { stampLabel } : {}),
        });
      }
      continue;
    }
    const attribution = isCapabilityTierChangeNotice
      ? {
          role: 'system' as const,
          authorName: CAPABILITY_TIER_CHANGE_NOTICE_AUTHOR_NAME,
        }
      : normalizeSessionEntryAttribution(entry);
    const role = attribution.role === 'tool'
      ? 'system'
      : attribution.role;
    let content = entry.content;
    const visibility = parseChannelVisibility(entry.channelVisibility) ?? defaultVisibility;
    let toolObservation: ToolObservationMetadata | undefined;
    if (entry.role === 'system') {
      const mirror = parseMirrorMetadata(entry.metadata);
      if (mirror) {
        content = `[Mirror note from ${mirror.sourceChannelId}] ${entry.content}`;
      } else {
        content = formatAttributedSystemContent(entry.content, attribution.authorName);
      }
    } else if (attribution.role === 'system') {
      content = formatAttributedSystemContent(entry.content, attribution.authorName);
    } else if (role === 'user' && renderGroupUserAttribution && shouldRenderGroupUserAttribution(visibility)) {
      content = formatGroupUserMessageContent(entry.content, {
        authorId: entry.authorId,
        authorName: attribution.authorName,
        channelId: entry.originChannelId ?? entry.channelId,
      });
    }
    // Channel bonding: interleaved foreign entries say in plain words where
    // they were said. The companion's own turns stay
    // unannotated — a model that reads its past speech prefixed with source
    // tags mimics the prefix into new replies (same live-leak class as the
    // temporal stamps, psfn-framework-2x37.10); the source channels of its
    // interleaved replies are carried by the surrounding annotated turns.
    // When the prompt_assembly sink gate has WITHHELD this entry's content
    // (content replaced by the firewall placeholder), the source-channel is
    // suppressed too: a gated entry must disclose nothing about its origin,
    // not even `[via <channel>]` on the placeholder.
    const bondMarker = parseChannelBondEntryMarker(entry.metadata);
    const contentWithheldByIntakeGate = entry.content === INTAKE_FIREWALL_NOTICE_TEMPLATES.withheldContent;
    if (bondMarker && role !== 'assistant' && !contentWithheldByIntakeGate) {
      content = `[via ${describeBondedChannel(bondMarker.sourceChannelId)}] ${content}`;
    }
    // Public context is structurally untrusted. `_includeTrustTags` remains as
    // a compatibility argument for private-history callers, but it must never
    // disable the security boundary around public transcript text.
    if (isUntrustedVisibility(visibility)) {
      content = wrapUntrustedContext(content);
    }
    if (role === 'user' && answeredByMovement.size > 0 && answeredByMovement.has(turnIdOf(entry))) {
      content += `\n${ANSWERED_BY_MOVEMENT}`;
    }
    const provenance = provenanceForEntry(
      entry,
      attribution.role,
      toolObservation,
    );

    // Timestamp stamp is trusted runtime provenance, so it wraps OUTSIDE any
    // untrusted-context envelope applied above. The companion's own turns stay
    // unstamped: a model that reads its past speech prefixed with stamps
    // mimics the prefix into new replies (live leak, psfn-framework-2x37.10);
    // user/system stamps alone carry the timeline.
    const stampLabel = role === 'assistant' ? undefined : entryStampLabel(entry.timestamp);

    // Merge consecutive same-role messages. The line of a tool in between is none of them: it moves to the system
    // prompt, and some models refuse a history whose roles do not alternate.
    const last = messages.findLast(message => message.sourceRole !== 'tool');
    const canMerge = attribution.role !== 'tool'
      && !isCapabilityTierChangeNotice
      && last?.provenance?.notes?.includes(CAPABILITY_TIER_CHANGE_NOTICE_PROVENANCE_NOTE) !== true;
    if (canMerge && last && last.role === role && last.sourceRole === entry.role) {
      // Re-stamp appended lines only when the minute-resolution label moved,
      // so rapid-fire messages in the same minute stay unstamped.
      const appended = stampLabel !== undefined && stampLabel !== last.stampLabel
        ? `[${stampLabel}] ${content}`
        : content;
      last.content += '\n' + appended;
      if (stampLabel !== undefined) {
        last.stampLabel = stampLabel;
      }
      last.provenance = mergeProvenance(last.provenance, provenance);
    } else {
      messages.push({
        role,
        content: stampLabel !== undefined ? `[${stampLabel}] ${content}` : content,
        provenance,
        sourceRole: entry.role,
        ...(stampLabel !== undefined ? { stampLabel } : {}),
      });
    }
  }

  // Drop any leading assistant response without preceding user/system context.
  const first = messages.findIndex(message => message.sourceRole !== 'tool');
  if (!preserveLeadingAssistant && messages[first]?.role === 'assistant') {
    messages.splice(first, 1);
  }

  return messages.map(({ role, content, provenance }) => ({
    role,
    content,
    ...(provenance ? { provenance } : {}),
  }));
}

export function countIntentionAppraisalArtifacts(entries: readonly SessionEntry[]): number {
  let count = 0;
  for (const entry of entries) {
    if (isNonConversationalSessionEntry(entry)) {
      continue;
    }
    if (
      isIntentionAppraisalArtifact(entry)
      && !isCanonicalCapabilityTierChangeNotice(entry)
    ) {
      count += 1;
    }
  }
  return count;
}
