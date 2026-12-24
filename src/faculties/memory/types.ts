import type {
  SensitivityLevel,
  ConsentFlags,
  ConsentRedactionBehavior,
  MemoryRedactionOperation,
} from '../../system/trust/types.js';
import { clampSigned, clampUnit } from '../../shared/utils/numeric.js';
import {
  normalizeCogSecStructuredProvenanceRefs,
  type CogSecStructuredProvenanceRef,
} from '../../shared/contracts/provenance-ref.js';
import {
  MEMORY_POLICY_TYPES,
  resolveMemoryRetrievalPolicy,
  resolveMemorySalienceFloor,
  type MemoryPolicyType,
  type MemoryRetrievalPolicy,
} from '../../system/config/memory-retrieval-policy.js';
// Re-export for convenience
export type {
  SensitivityLevel,
  ConsentFlags,
  ConsentRedactionBehavior,
  MemoryRedactionOperation,
};
export {
  VALID_SENSITIVITY_LEVELS,
  VALID_CONSENT_REDACTION_BEHAVIORS,
  VALID_MEMORY_REDACTION_OPERATIONS,
  normalizeConsentFlags,
  resolveConsentRedactionBehavior,
} from '../../system/trust/types.js';

export type MemoryType = MemoryPolicyType;
export type MemoryRetentionClass = 'standard' | 'durable';
export type RetrievalCandidateChannel = 'embedding' | 'fts' | 'lexical_augment';
export type MemorySourceType =
  | 'unknown'
  | 'turn'
  | 'reflection'
  | 'heartbeat'
  | 'compaction_summary'
  | 'shard'
  | 'subagent'
  | 'tool_write'
  | 'autonomous_action';
export const GROUP_MEMORY_ADDRESS_MODES = [
  'direct_to_companion',
  'mention_of_companion',
  'reply_to_user',
  'overheard_room_context',
  'system_api',
] as const;
export type GroupMemoryAddressMode = typeof GROUP_MEMORY_ADDRESS_MODES[number];
export type MemoryScopeKind =
  | 'conversation'
  | 'contact'
  | 'project'
  | 'north_star'
  | 'task_worker'
  | 'shard'
  | 'system';
export type MemoryScopeQueryMode = 'prefer' | 'only';
export type RetrievalMode = 'default' | 'temporal' | 'reflection';
export type RetrievalModeInput = RetrievalMode | readonly RetrievalMode[];
export type RetrievalAccessScope =
  | 'channel_participant'
  | 'companion_self_reflection'
  | 'companion_self_creation';
export interface MemoryFormationVAD {
  valence: number;
  arousal: number;
  dominance: number;
}
/**
 * Multi-signal emotional texture captured at memory formation
 * (bead 031.11.1). `formationVAD` already retains the VAD vector and
 * `emotionalValence` the dominant scalar; this preserves the rest of the mixed
 * state that was otherwise compressed away — the full discrete-emotion
 * distribution and the emotion confidence — so an emotional memory can stay
 * legible as a mixed state instead of collapsing to a single dominant tag.
 * Optional: absent on memories formed without an emotion snapshot.
 */
export interface MemoryEmotionalTexture {
  /** Discrete emotion distribution (label -> [0,1] score). */
  discrete: Record<string, number>;
  /** Emotion-signal confidence [0,1] at formation. */
  confidence: number;
}
/**
 * Who set this memory's consent flags, and on whose request
 * (psfn-framework-alco2, via psfn-framework-ccgdz.8).
 *
 * The consent gate was absolute long before anything populated the column it
 * reads, so a non-empty `consentFlags` with no recorded producer would be a
 * denial nobody can account for. Every field is an id, a closed-vocabulary
 * label, or a timestamp — never the reason text, which lives on the deletion
 * proposal's own audit trail.
 */
interface MemoryConsentProducer {
  /** Closed vocabulary: which production path set the flags. */
  producerId: 'memory.deletion_proposal';
  /** Operator-owned justification category id that made this a withdrawal. */
  justificationCategoryId: string;
  /** Authenticated actor whose decision set them (an id, never a name). */
  requestedBy: string;
  recordedAtMs: number;
}

export interface MemoryProvenance {
  channelId?: string;
  /**
   * Set when a production path wrote this memory's `consentFlags`. Absent on
   * every row written before a producer existed — absence means "nobody set
   * these", never "consent was granted".
   */
  consentProducer?: MemoryConsentProducer;
  /** Durable ICP relationship containing the source turns. */
  icpDyadId?: string;
  /** Bounded ICP activity episodes represented by the source turns. */
  sourceActivityIds?: string[];
  /** Exact authored turns represented by the extraction source range. */
  sourceTurnIds?: string[];
  /**
   * Runtime companion that owned a companion-room source when the memory was
   * formed. Room channel ids identify only a place, so this topology-derived
   * binding is the durable membership proof used by tenant authorization.
   */
  companionId?: string;
  turnId?: string;
  requestId?: string;
  toolName?: string;
  toolCallId?: string;
  templateId?: string;
  templateName?: string;
  sessionId?: string;
  mode?: string;
  shardId?: string;
  subagentId?: string;
  actor?: 'companion' | 'operator' | 'system' | 'shard' | 'subagent' | 'repl';
  reason?: string;
  triggerContactId?: string;
  routedContactId?: string;
  sourceContactId?: string;
  sourceAuthorId?: string;
  sourceSpeakerName?: string;
  subjectContactId?: string;
  /**
   * Set only by the subject-authorized write path for a trusted
   * companion-internal writer (process-local companion work with no contact
   * subject). It makes the memory companion-private; it is never a contact id.
   */
  subjectScope?: 'companion_internal';
  /** Explicitly attributed co-subjects. Room participation alone never populates this field. */
  subjectContactIds?: string[];
  subjectName?: string;
  addressMode?: GroupMemoryAddressMode;
  routingReason?: string;
  sourceMessageIds?: number[];
  sourceSpanStartMessageId?: number;
  sourceSpanEndMessageId?: number;
  /**
   * Latest source-message instant (epoch ms) of the conversation this memory was
   * extracted from — the memory's admission (conversation) time, NOT the
   * extraction instant (`PurrMemory.extractedAt`). Threaded from the source
   * messages' timestamps at extraction time so the disclosure collector can
   * resolve the source channel's classification epoch AS-OF the conversation,
   * not as-of a later (possibly deferred, post-demotion) extraction.
   *
   * The LATEST source-message instant is the safe bound: it is the last moment
   * content actually entered the memory, so counting a channel's demotions up to
   * it never counts a widening that post-dates the conversation (the deferred-
   * extraction bug, psfn-framework-qgqw.2 / bible §9.3). Absent ⇒ the epoch
   * as-of instant is UNKNOWN and `collectDisclosureMemorySources` fails closed
   * (stamps no epoch), denying auto-share to any since-demoted (epoch-tracked)
   * room while staying inert for never-demoted rooms. It must NEVER fall back to
   * `extractedAt`, which is exactly the widening this field prevents.
   */
  sourceConversationAt?: number;
  /**
   * Admission identity of the SOURCE bytes this memory was derived from
   * (psfn-framework-ccgdz.3): the intake envelope that admitted them and, when
   * the ingress path issued one, the content-addressed receipt
   * (psfn-framework-ccgdz.2).
   *
   * This is what lets `buildCogSecLineagePreview` classify a descendant of a
   * poisoned envelope as `tainted` by identity instead of by string-matching an
   * `intake-envelope:<id>` provenance ref. Absent on every memory written before
   * this bead and on every path with no upstream envelope; absence classifies as
   * `uncertain`, never as clean.
   *
   * Deliberately NOT a content hash of the stored source text: the receipt hashes
   * the ADMITTED bytes, while the persisted session entry may hold the screening's
   * `effectiveText` after marking or withholding. A hash of the latter would be a
   * false join key -- worse than an absent one.
   */
  sourceAdmissions?: CogSecStructuredProvenanceRef[];
  /**
   * `AutomataWorkerLineage.runId` of the derivation run that produced this
   * memory (psfn-framework-ccgdz.3). Memory extraction is a governed automata
   * class whose terminal handoff already records the run -> memory-id edge; this
   * is the reverse edge, so a memory can name the run that derived it without
   * scanning every handoff. Set only from an authoritative run record.
   */
  derivationRunId?: string;
}
export interface MemoryScopeRef {
  kind: MemoryScopeKind;
  id: string;
  label?: string;
}
export interface MemoryScopeQuery {
  refs?: MemoryScopeRef[];
  tags?: string[];
  mode?: MemoryScopeQueryMode;
}

export interface RetrievalCallerContext {
  retrievalMode?: RetrievalModeInput;
  /**
   * Access purpose is explicit and internal-only. Normal turns remain scoped
   * to the channel participant; scheduled private reflection may inspect the
   * companion's subject-authorized memory without external disclosure gates.
   */
  accessScope?: RetrievalAccessScope;
}

export interface AutonomousActionMemoryContext {
  sourceRef: string;
  provenanceRefs: string[];
  tags: string[];
  scopeRef: MemoryScopeRef;
  scopeTags: string[];
}

export const VALID_MEMORY_SCOPE_KINDS: MemoryScopeKind[] = [
  'conversation',
  'contact',
  'project',
  'north_star',
  'task_worker',
  'shard',
  'system',
];

export const DURABLE_RETENTION_TAG = 'durable';
export const PREFERENCE_MEMORY_TAG = 'preference';
export const DURABLE_PREFERENCE_MEMORY_TAG = 'durable_preference';
export const VALID_MEMORY_SOURCE_TYPES: MemorySourceType[] = [
  'unknown',
  'turn',
  'reflection',
  'heartbeat',
  'compaction_summary',
  'shard',
  'subagent',
  'tool_write',
  'autonomous_action',
];
export const CORE_DURABLE_MEMORY_TAGS = [
  'core_profile',
  'core_relationship',
  'relationship_core',
] as const;
const AUTO_DURABLE_RELATIONAL_TAG_HINTS = [
  'identity',
  'profile',
  'relationship',
  'partner',
  'spouse',
  'anniversary',
  'family',
] as const;
const DURABLE_RETENTION_TAG_SET = new Set<string>([
  DURABLE_RETENTION_TAG,
  DURABLE_PREFERENCE_MEMORY_TAG,
  ...CORE_DURABLE_MEMORY_TAGS,
]);
const AUTO_DURABLE_RELATIONAL_TAG_HINT_SET = new Set<string>(AUTO_DURABLE_RELATIONAL_TAG_HINTS);
const PREFERENCE_TAG_HINTS = new Set<string>([
  PREFERENCE_MEMORY_TAG,
  DURABLE_PREFERENCE_MEMORY_TAG,
  'favorite',
  'favourite',
  'like',
  'likes',
  'liked',
  'love',
  'loves',
  'loved',
  'enjoy',
  'enjoys',
  'preferred',
  'prefers',
  'dislike',
  'dislikes',
  'hates',
  'stable_preference',
]);
const STABLE_PREFERENCE_TAG_HINTS = new Set<string>([
  DURABLE_PREFERENCE_MEMORY_TAG,
  'favorite',
  'favourite',
  'stable_preference',
]);
const EXPLICIT_FAVORITE_TEXT_HINT =
  /\b(?:my|our|his|her|their|[a-z][a-z0-9_-]*'s)\s+favou?rite\b|\bfavou?rite\s+\w+\s+(?:is|are|was|were)\b/i;
const EXPLICIT_PREFERENCE_TEXT_HINT =
  /\b(?:i|we)\s+(?:really\s+)?(?:prefer|preferred|like|liked|love|loved|enjoy|enjoyed|hate|hated|dislike|disliked|don't like|do not like|can't stand|cannot stand)\b|\b(?:prefers|preferred|likes|liked|loves|loved|enjoys|enjoyed|hates|hated|dislikes|disliked)\b/i;
const PREFERENCE_CATEGORY_HINTS: ReadonlyArray<readonly [string, RegExp]> = [
  ['preference:color', /\b(?:colou?r|palette|shade|hue)\b/i],
  ['preference:outfit', /\b(?:outfit|clothes?|clothing|dress|shirt|jacket|wearing|wears?)\b/i],
  ['preference:moment', /\b(?:moment|memory|occasion|tradition|ritual)\b/i],
  ['preference:food', /\b(?:food|meal|coffee|tea|drink|dessert|snack|restaurant|cuisine)\b/i],
  ['preference:media', /\b(?:music|song|movie|film|book|game|show|artist|album)\b/i],
  ['preference:place', /\b(?:place|city|room|park|beach|mountain|home|venue)\b/i],
  ['preference:style', /\b(?:style|aesthetic|vibe|tone|format|communication)\b/i],
];
const CRITICAL_MEMORY_TAG_HINTS = new Set<string>([
  'critical',
  'core',
  'must_remember',
  'safety',
  'boundary',
  'urgent',
  'durable',
  'core_profile',
  'core_relationship',
  'relationship_core',
]);
const MEMORY_TYPE_TAG_HINTS: Readonly<Record<MemoryType, readonly string[]>> = {
  boundary: ['boundary', 'consent', 'limit', 'safety', 'refusal'],
  emotional: ['emotion', 'feeling', 'mood', 'sentiment', 'affect'],
  episodic: ['event', 'timeline', 'history', 'date', 'episode'],
  procedural: ['routine', 'procedure', 'workflow', 'habit', 'howto'],
  reflection: ['reflection', 'insight', 'lesson', 'meta'],
  relational: ['relationship', 'partner', 'family', 'friend', 'contact'],
  semantic: ['fact', 'profile', 'identity', 'preference', 'knowledge'],
};
const BOUNDARY_TEXT_HINT = /\b(boundary|limit|consent|do not|don't|cannot|can't|won't|must not)\b/i;
const EMOTIONAL_TEXT_HINT = /\b(feel|feeling|felt|emotion|mood|happy|sad|angry|anxious|excited)\b/i;
const PROCEDURAL_TEXT_HINT = /\b(always|usually|routine|process|step|workflow|procedure|habit)\b/i;
const REFLECTION_TEXT_HINT = /\b(learned|insight|realized|reflection|meta|lesson)\b/i;
const RELATIONAL_TEXT_HINT = /\b(partner|spouse|wife|husband|boyfriend|girlfriend|family|friend|sibling|parent|child)\b/i;
const EPISODIC_TEXT_HINT = /\b(yesterday|today|last\s+\w+|ago|on\s+\d{4}-\d{2}-\d{2}|when\s+we)\b/i;

export const VALID_MEMORY_TYPES: MemoryType[] = [
  ...MEMORY_POLICY_TYPES,
];

const PERSISTED_MEMORY_TYPE_REPAIR_VERSION = 1;
const LEGACY_FACT_PERSISTED_MEMORY_TYPE = 'fact';

/**
 * Persisted `type` values that {@link resolvePersistedMemoryType} does not
 * quarantine (valid types plus the mapped legacy alias). SQL read paths bind
 * this list so LIMIT/COUNT windows contain exactly the decodable rows.
 */
export const READABLE_PERSISTED_MEMORY_TYPES: readonly string[] = [
  ...VALID_MEMORY_TYPES,
  LEGACY_FACT_PERSISTED_MEMORY_TYPE,
];

type PersistedMemoryTypeResolution =
  | { disposition: 'valid'; type: MemoryType }
  | {
      disposition: 'mapped';
      originalType: string;
      type: MemoryType;
      repairVersion: typeof PERSISTED_MEMORY_TYPE_REPAIR_VERSION;
      reason: 'legacy_fact_category_is_semantic';
    }
  | {
      disposition: 'quarantine';
      originalType: string;
      repairVersion: typeof PERSISTED_MEMORY_TYPE_REPAIR_VERSION;
      reason: 'unsupported_memory_type';
    };

function isMemoryType(value: unknown): value is MemoryType {
  return typeof value === 'string'
    && VALID_MEMORY_TYPES.includes(value as MemoryType);
}

export function assertMemoryType(value: unknown, field = 'memory.type'): MemoryType {
  if (!isMemoryType(value)) {
    throw new Error(
      `Invalid ${field}: expected one of ${VALID_MEMORY_TYPES.join(', ')}`,
    );
  }
  return value;
}

/**
 * Classify a persisted L2 type without reading memory content. `fact` is the
 * sole legacy mapping: both the original registry documentation and the
 * canonical type-hint table define facts as semantic memory. Any other value
 * lacks evidence for a target category and must stay private in quarantine.
 */
export function resolvePersistedMemoryType(value: unknown): PersistedMemoryTypeResolution {
  if (isMemoryType(value)) return { disposition: 'valid', type: value };
  const originalType = typeof value === 'string' ? value : String(value);
  if (originalType === LEGACY_FACT_PERSISTED_MEMORY_TYPE) {
    return {
      disposition: 'mapped',
      originalType,
      type: 'semantic',
      repairVersion: PERSISTED_MEMORY_TYPE_REPAIR_VERSION,
      reason: 'legacy_fact_category_is_semantic',
    };
  }
  return {
    disposition: 'quarantine',
    originalType,
    repairVersion: PERSISTED_MEMORY_TYPE_REPAIR_VERSION,
    reason: 'unsupported_memory_type',
  };
}

export interface PurrMemory {
  id: string;
  text: string;
  type: MemoryType;
  importance: number;
  confidence: number;
  emotionalValence: number;
  formationVAD?: MemoryFormationVAD;
  emotionalTexture?: MemoryEmotionalTexture;
  salience: number;
  /** Epoch at which the stored salience snapshot was calculated. */
  salienceDecayAnchorAt?: number;
  embedding?: Float32Array;
  sourceRef: string;
  sourceType?: MemorySourceType;
  provenance?: MemoryProvenance;
  extractedAt: number;
  lastAccessed: number;
  accessCount: number;
  supersededBy?: string;
  tags: string[];
  scopeRef?: MemoryScopeRef;
  scopeTags?: string[];
  provenanceRefs?: string[];
  retentionClass?: MemoryRetentionClass;
  sensitivity: SensitivityLevel;    // default 'personal'
  consentFlags?: ConsentFlags;      // default {}
  contactId?: string;               // FK to contacts table (for relational memories)
  deletedAt?: number;
  deletedBy?: string;
  deleteReason?: string;
}

export interface ExtractedFact {
  text: string;
  type: MemoryType;
  importance: number;
  emotionalValence: number;
  confidence: number;
  tags: string[];
  retentionClass?: MemoryRetentionClass;
  sensitivity?: SensitivityLevel;
  consentFlags?: ConsentFlags;
  attribution?: ExtractedFactAttribution;
}

export interface ExtractedFactAttribution {
  sourceMessageIds?: number[];
  sourceSpanStartMessageId?: number;
  sourceSpanEndMessageId?: number;
  sourceSpeakerName?: string;
  subjectName?: string;
  subjectContactId?: string;
  addressMode?: GroupMemoryAddressMode;
}

export interface MemoryDecayProfile {
  retentionClass: MemoryRetentionClass;
  salienceFloor: number;
  halflifeMultiplier: number;
}

export interface SensitivityWriteThreshold {
  minSalience: number;
  minNovelty: number;
}

export interface MemoryPrivacyRiskBreakdown {
  sensitivity: number;
  tagBoost: number;
  sourceContextAdjustment: number;
  consentBoost: number;
}

export interface MemoryPrivacyRiskEvaluation {
  risk: number;
  breakdown: MemoryPrivacyRiskBreakdown;
}

const SENSITIVE_PRIVACY_TAG_HINTS = new Set<string>([
  'confidential',
  'private',
  'secret',
  'sensitive',
  'intimate',
  'medical',
  'health',
  'financial',
  'legal',
  'sexual',
  'trauma',
]);
const SENSITIVE_PRIVACY_TAG_HINT_LIST = [...SENSITIVE_PRIVACY_TAG_HINTS];

const PUBLIC_SOURCE_PREFIXES = ['twitter:', 'x:', 'mastodon:', 'bluesky:', 'public:'] as const;
const PRIVATE_SOURCE_PREFIXES = [
  'api:', 'companion-ui-thread:', 'subagent:', 'shard:', 'discord:', 'telegram:', 'signal:', 'dm:',
] as const;

// Embedding similarity thresholds for dedup per type
export const DEDUP_THRESHOLD: Record<MemoryType, number> = {
  episodic:   0.92,
  semantic:   0.90,
  emotional:  0.88,
  procedural: 0.97,
  boundary:   0.96,
  reflection: 0.85,
  relational: 0.90,
};

export const MEMORY_CONFIG = {
  extractionInterval: 5,
  maxRetrievalCount: 15,
  retrievalThreshold: 0.3,
  retrievalAccessFreshnessDays: 21,
  retrievalAccessCountCap: 8,
  retrievalAccessFreshnessWeight: 0.65,
  retrievalAccessReinforcementMaxBoost: 0.25,
  privacyRiskPenaltyWeight: 0.45,
  maintenanceIntervalMs: 3_600_000,
  durableSalienceFloor: 0.25,
  durableHalflifeMultiplier: 8,
  preferenceDurableSalienceFloor: 0.35,
  preferenceDurableHalflifeMultiplier: 12,
  emotionalIntensityPersistenceMinMultiplier: 1,
  durableAutoImportanceThreshold: 0.75,
  contradictionThresholdOffset: 0.15,
  salienceBumpOnAccess: 0.05,
  sensitivityWriteThresholds: {
    public: { minSalience: 0, minNovelty: 0 },
    personal: { minSalience: 0, minNovelty: 0 },
    intimate: { minSalience: 0.6, minNovelty: 0.18 },
    confidential: { minSalience: 0.72, minNovelty: 0.3 },
  },
} as const;

export function normalizeMemoryTags(tags: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of tags) {
    const tag = raw.trim().toLowerCase();
    if (tag.length > 0) out.add(tag);
  }
  return Array.from(out);
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeOptionalPositiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

// A conversation instant (epoch ms). Fail closed: anything non-finite or
// non-positive is dropped so the disclosure collector treats it as UNKNOWN
// rather than resolving a spurious epoch. Never coerces from `extractedAt`.
function normalizeOptionalFiniteTimestamp(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function normalizePositiveIntegerArray(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value)]
    .filter((item): item is number => (
      typeof item === 'number'
      && Number.isInteger(item)
      && item > 0
    ))
    .sort((left, right) => left - right);
}

function normalizeOptionalStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.flatMap(item => (
    typeof item === 'string' && item.trim() ? [item.trim()] : []
  )))].sort();
}

export function normalizeMemorySourceType(
  value: unknown,
  fallback: MemorySourceType = 'unknown',
): MemorySourceType {
  if (typeof value !== 'string') return fallback;
  const normalized = value.trim() as MemorySourceType;
  return VALID_MEMORY_SOURCE_TYPES.includes(normalized) ? normalized : fallback;
}

export function inferMemorySourceTypeFromSourceRef(sourceRef: string | undefined): MemorySourceType {
  const normalized = sourceRef?.trim().toLowerCase() ?? '';
  if (!normalized) return 'unknown';
  if (normalized.includes('trigger:pre_compaction')) return 'compaction_summary';
  if (normalized.includes('source:autonomous_action')) return 'autonomous_action';
  if (normalized.includes('source:heartbeat')) return 'heartbeat';
  if (normalized.includes('source:subagent:') || normalized.startsWith('subagent:')) return 'subagent';
  if (normalized.includes('source:shard:') || normalized.startsWith('shard:')) return 'shard';
  if (normalized.includes('operation:memory_') || normalized.includes('source:tool:') || normalized.includes('source:repl|operation:memory_')) {
    return 'tool_write';
  }
  if (normalized.includes('|operation:extract') || normalized.includes('|source:session|')) {
    return 'turn';
  }
  return 'unknown';
}

export function normalizeMemoryProvenance(value: unknown): MemoryProvenance | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const provenance: MemoryProvenance = {
    ...(normalizeOptionalString(record.channelId) ? { channelId: normalizeOptionalString(record.channelId) } : {}),
    ...(normalizeOptionalString(record.icpDyadId) ? { icpDyadId: normalizeOptionalString(record.icpDyadId) } : {}),
    ...(normalizeOptionalString(record.companionId) ? { companionId: normalizeOptionalString(record.companionId) } : {}),
    ...(normalizeOptionalString(record.turnId) ? { turnId: normalizeOptionalString(record.turnId) } : {}),
    ...(normalizeOptionalString(record.requestId) ? { requestId: normalizeOptionalString(record.requestId) } : {}),
    ...(normalizeOptionalString(record.toolName) ? { toolName: normalizeOptionalString(record.toolName) } : {}),
    ...(normalizeOptionalString(record.toolCallId) ? { toolCallId: normalizeOptionalString(record.toolCallId) } : {}),
    ...(normalizeOptionalString(record.templateId) ? { templateId: normalizeOptionalString(record.templateId) } : {}),
    ...(normalizeOptionalString(record.templateName) ? { templateName: normalizeOptionalString(record.templateName) } : {}),
    ...(normalizeOptionalString(record.sessionId) ? { sessionId: normalizeOptionalString(record.sessionId) } : {}),
    ...(normalizeOptionalString(record.mode) ? { mode: normalizeOptionalString(record.mode) } : {}),
    ...(normalizeOptionalString(record.shardId) ? { shardId: normalizeOptionalString(record.shardId) } : {}),
    ...(normalizeOptionalString(record.subagentId) ? { subagentId: normalizeOptionalString(record.subagentId) } : {}),
    ...(normalizeOptionalString(record.reason) ? { reason: normalizeOptionalString(record.reason) } : {}),
    ...(normalizeOptionalString(record.triggerContactId) ? { triggerContactId: normalizeOptionalString(record.triggerContactId) } : {}),
    ...(normalizeOptionalString(record.routedContactId) ? { routedContactId: normalizeOptionalString(record.routedContactId) } : {}),
    ...(normalizeOptionalString(record.sourceContactId) ? { sourceContactId: normalizeOptionalString(record.sourceContactId) } : {}),
    ...(normalizeOptionalString(record.sourceAuthorId) ? { sourceAuthorId: normalizeOptionalString(record.sourceAuthorId) } : {}),
    ...(normalizeOptionalString(record.sourceSpeakerName) ? { sourceSpeakerName: normalizeOptionalString(record.sourceSpeakerName) } : {}),
    ...(normalizeOptionalString(record.subjectContactId) ? { subjectContactId: normalizeOptionalString(record.subjectContactId) } : {}),
    ...(normalizeOptionalString(record.subjectName) ? { subjectName: normalizeOptionalString(record.subjectName) } : {}),
    ...(normalizeOptionalString(record.routingReason) ? { routingReason: normalizeOptionalString(record.routingReason) } : {}),
  };
  const subjectContactIds = normalizeOptionalStringArray(record.subjectContactIds);
  if (subjectContactIds.length > 0) {
    provenance.subjectContactIds = subjectContactIds;
  }
  const sourceActivityIds = normalizeOptionalStringArray(record.sourceActivityIds);
  if (sourceActivityIds.length > 0) {
    provenance.sourceActivityIds = sourceActivityIds;
  }
  const sourceTurnIds = normalizeOptionalStringArray(record.sourceTurnIds);
  if (sourceTurnIds.length > 0) {
    provenance.sourceTurnIds = sourceTurnIds;
  }
  const addressMode = normalizeOptionalString(record.addressMode);
  if (addressMode && GROUP_MEMORY_ADDRESS_MODES.includes(addressMode as GroupMemoryAddressMode)) {
    provenance.addressMode = addressMode as GroupMemoryAddressMode;
  }
  const sourceMessageIds = normalizePositiveIntegerArray(record.sourceMessageIds);
  if (sourceMessageIds.length > 0) {
    provenance.sourceMessageIds = sourceMessageIds;
  }
  const sourceSpanStartMessageId = normalizeOptionalPositiveInteger(record.sourceSpanStartMessageId);
  if (sourceSpanStartMessageId !== undefined) {
    provenance.sourceSpanStartMessageId = sourceSpanStartMessageId;
  }
  const sourceSpanEndMessageId = normalizeOptionalPositiveInteger(record.sourceSpanEndMessageId);
  if (sourceSpanEndMessageId !== undefined) {
    provenance.sourceSpanEndMessageId = sourceSpanEndMessageId;
  }
  const sourceConversationAt = normalizeOptionalFiniteTimestamp(record.sourceConversationAt);
  if (sourceConversationAt !== undefined) {
    provenance.sourceConversationAt = sourceConversationAt;
  }
  const sourceAdmissions = normalizeCogSecStructuredProvenanceRefs(record.sourceAdmissions);
  if (sourceAdmissions.length > 0) {
    provenance.sourceAdmissions = sourceAdmissions;
  }
  const derivationRunId = normalizeOptionalString(record.derivationRunId);
  if (derivationRunId) {
    provenance.derivationRunId = derivationRunId;
  }
  if (record.subjectScope === 'companion_internal') {
    provenance.subjectScope = 'companion_internal';
  }
  const actor = normalizeOptionalString(record.actor);
  if (actor && ['companion', 'operator', 'system', 'shard', 'subagent', 'repl'].includes(actor)) {
    provenance.actor = actor as MemoryProvenance['actor'];
  }
  const consentProducer = normalizeMemoryConsentProducer(record.consentProducer);
  if (consentProducer) {
    provenance.consentProducer = consentProducer;
  }
  return Object.keys(provenance).length > 0 ? provenance : undefined;
}

/**
 * Re-derive the consent producer from stored or transported data (alco2).
 *
 * All-or-nothing: a producer record missing any field is dropped entirely
 * rather than kept in part. A half-read producer would attach a denial to an
 * actor or a category that the row does not actually name, which is worse than
 * recording that nobody is named.
 */
function normalizeMemoryConsentProducer(value: unknown): MemoryConsentProducer | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.producerId !== 'memory.deletion_proposal') return undefined;
  const justificationCategoryId = normalizeOptionalString(record.justificationCategoryId);
  const requestedBy = normalizeOptionalString(record.requestedBy);
  const recordedAtMs = normalizeOptionalFiniteTimestamp(record.recordedAtMs);
  if (!justificationCategoryId || !requestedBy || recordedAtMs === undefined) return undefined;
  return {
    producerId: 'memory.deletion_proposal',
    justificationCategoryId,
    requestedBy,
    recordedAtMs,
  };
}

export function normalizeMemoryScopeTags(tags: readonly string[] | undefined): string[] {
  return normalizeMemoryTags(tags ?? []);
}

export function normalizeMemoryScopeRef(
  value: Partial<MemoryScopeRef> | { kind?: string; id?: string; label?: string } | undefined,
): MemoryScopeRef | undefined {
  if (!value) return undefined;
  const kind = typeof value.kind === 'string'
    ? value.kind.trim().toLowerCase() as MemoryScopeKind
    : undefined;
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  const label = typeof value.label === 'string' ? value.label.trim() : '';
  if (!kind || !VALID_MEMORY_SCOPE_KINDS.includes(kind) || id.length === 0) {
    return undefined;
  }
  return {
    kind,
    id,
    ...(label.length > 0 ? { label } : {}),
  };
}

function normalizeStructuredProvenanceText(value: string | undefined): string | undefined {
  const normalized = value?.trim().replace(/\s+/g, ' ');
  return normalized && normalized.length > 0 ? normalized : undefined;
}

export function buildAutonomousActionMemoryContext(input: {
  toolName: string;
  action: string;
  reason?: string;
  timestampMs?: number;
}): AutonomousActionMemoryContext {
  const toolName = input.toolName.trim();
  const action = input.action.trim();
  if (!toolName) {
    throw new Error('toolName is required for autonomous action provenance');
  }
  if (!action) {
    throw new Error('action is required for autonomous action provenance');
  }

  const timestampMs = typeof input.timestampMs === 'number' && Number.isFinite(input.timestampMs)
    ? input.timestampMs
    : Date.now();
  const timestamp = new Date(timestampMs).toISOString();
  const reason = normalizeStructuredProvenanceText(input.reason);
  const provenanceRefs = [
    'source_type=autonomous_action',
    `tool=${toolName}`,
    `action=${action}`,
    `timestamp=${timestamp}`,
    ...(reason ? [`reason=${reason}`] : []),
  ];

  return {
    sourceRef: `source:autonomous_action|tool:${toolName}|action:${action}|timestamp:${timestamp}`,
    provenanceRefs,
    tags: normalizeMemoryTags([
      'autonomous_action',
      'self_configuration',
      toolName,
      action,
    ]),
    scopeRef: {
      kind: 'system',
      id: 'self-configuration',
      label: 'Self-configuration',
    },
    scopeTags: normalizeMemoryScopeTags([
      'autonomous_action',
      'self_configuration',
      toolName,
      action,
    ]),
  };
}

export function normalizeMemoryScopeRefs(
  refs: readonly MemoryScopeRef[] | undefined,
): MemoryScopeRef[] {
  const deduped = new Map<string, MemoryScopeRef>();
  for (const candidate of refs ?? []) {
    const normalized = normalizeMemoryScopeRef(candidate);
    if (!normalized) continue;
    deduped.set(`${normalized.kind}:${normalized.id}`, normalized);
  }
  return [...deduped.values()];
}

export function normalizeMemoryScopeQuery(
  query: MemoryScopeQuery | undefined,
): MemoryScopeQuery | undefined {
  if (!query) return undefined;
  const refs = normalizeMemoryScopeRefs(query.refs);
  const tags = normalizeMemoryScopeTags(query.tags);
  const mode: MemoryScopeQueryMode = query.mode === 'only' ? 'only' : 'prefer';
  if (refs.length === 0 && tags.length === 0) return undefined;
  return {
    ...(refs.length > 0 ? { refs } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    mode,
  };
}

export function memoryMatchesScopeQuery(
  memory: Pick<PurrMemory, 'scopeRef' | 'scopeTags'>,
  query: MemoryScopeQuery | undefined,
): boolean {
  const normalized = normalizeMemoryScopeQuery(query);
  if (!normalized) return true;
  const refMatch = normalized.refs?.some((ref) => (
    memory.scopeRef?.kind === ref.kind
    && memory.scopeRef.id === ref.id
  )) ?? false;
  const memoryScopeTags = new Set(normalizeMemoryScopeTags(memory.scopeTags));
  const tagMatch = normalized.tags?.some(tag => memoryScopeTags.has(tag)) ?? false;
  if (normalized.mode === 'only') {
    // Only-mode mirrors the store-level scope filters: every specified
    // dimension must match, so refs AND tags are required when both are set.
    return (!normalized.refs || refMatch) && (!normalized.tags || tagMatch);
  }
  return refMatch || tagMatch;
}

export function computeMemoryScopeMatchStrength(
  memory: Pick<PurrMemory, 'scopeRef' | 'scopeTags'>,
  query: MemoryScopeQuery | undefined,
): number {
  const normalized = normalizeMemoryScopeQuery(query);
  if (!normalized) return 0;
  let strength = 0;
  if (normalized.refs?.some((ref) => (
    memory.scopeRef?.kind === ref.kind
    && memory.scopeRef.id === ref.id
  ))) {
    strength = Math.max(strength, 1);
  }
  const scopeTags = new Set(normalizeMemoryScopeTags(memory.scopeTags));
  if (normalized.tags?.some(tag => scopeTags.has(tag))) {
    strength = Math.max(strength, 0.6);
  }
  return strength;
}

export function normalizeFormationVAD(
  value: Partial<MemoryFormationVAD> | undefined,
): MemoryFormationVAD | undefined {
  if (!value) return undefined;
  const hasAnyDimension = (
    value.valence !== undefined
    || value.arousal !== undefined
    || value.dominance !== undefined
  );
  if (!hasAnyDimension) return undefined;

  return {
    valence: clampSigned(value.valence ?? 0),
    arousal: clampSigned(value.arousal ?? 0),
    dominance: clampSigned(value.dominance ?? 0),
  };
}

export function normalizeEmotionalTexture(
  value: MemoryEmotionalTexture | undefined,
): MemoryEmotionalTexture | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const rawDiscrete = (value as { discrete?: unknown }).discrete;
  const discrete: Record<string, number> = {};
  if (rawDiscrete && typeof rawDiscrete === 'object' && !Array.isArray(rawDiscrete)) {
    for (const [rawLabel, rawScore] of Object.entries(rawDiscrete as Record<string, unknown>)) {
      const label = rawLabel.trim().toLowerCase();
      if (!label) continue;
      if (typeof rawScore !== 'number' || !Number.isFinite(rawScore)) continue;
      const score = clampUnit(rawScore);
      if (score > 0) discrete[label] = score;
    }
  }
  const confidence = clampUnit((value as { confidence?: unknown }).confidence, 0);
  // Nothing meaningful captured -> omit the field rather than storing an empty husk.
  if (Object.keys(discrete).length === 0 && confidence <= 0) return undefined;
  return { discrete, confidence };
}

export function getSensitivityWriteThreshold(sensitivity: SensitivityLevel): SensitivityWriteThreshold {
  return MEMORY_CONFIG.sensitivityWriteThresholds[sensitivity];
}

export function evaluateMemoryPrivacyRisk(
  input: Pick<PurrMemory, 'sensitivity' | 'tags' | 'sourceRef' | 'consentFlags'>,
): MemoryPrivacyRiskEvaluation {
  const sensitivityBase: Record<SensitivityLevel, number> = {
    public: 0.05,
    personal: 0.22,
    intimate: 0.62,
    confidential: 0.82,
  };

  const normalizedTags = normalizeMemoryTags(input.tags);
  const tagMatches = normalizedTags.filter(tag => (
    SENSITIVE_PRIVACY_TAG_HINTS.has(tag)
    || SENSITIVE_PRIVACY_TAG_HINT_LIST.some(hint => tag.includes(hint))
  ));
  const tagBoost = Math.min(0.18, tagMatches.length * 0.06);

  const sourceRef = input.sourceRef.trim().toLowerCase();
  let sourceContextAdjustment = 0;
  if (PUBLIC_SOURCE_PREFIXES.some(prefix => sourceRef.startsWith(prefix))) {
    sourceContextAdjustment -= 0.08;
  } else if (PRIVATE_SOURCE_PREFIXES.some(prefix => sourceRef.startsWith(prefix))) {
    sourceContextAdjustment += 0.08;
  } else if (sourceRef.includes(':dm') || sourceRef.includes('private')) {
    sourceContextAdjustment += 0.04;
  }

  const consentFlags = input.consentFlags ?? {};
  const consentBoost = (
    (consentFlags.allowRecall === false ? 0.22 : 0)
    + (consentFlags.allowAbstraction === false ? 0.04 : 0)
    + (consentFlags.deleteOnRequest ? 0.04 : 0)
  );

  const risk = clampUnit(
    sensitivityBase[input.sensitivity]
    + tagBoost
    + sourceContextAdjustment
    + consentBoost,
    sensitivityBase[input.sensitivity],
  );

  return {
    risk,
    breakdown: {
      sensitivity: sensitivityBase[input.sensitivity],
      tagBoost,
      sourceContextAdjustment,
      consentBoost,
    },
  };
}

export function normalizeMemoryTypeValue(value: unknown): MemoryType | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase() as MemoryType;
  return VALID_MEMORY_TYPES.includes(normalized) ? normalized : undefined;
}

function hasPreferenceTag(tags: readonly string[], hints: ReadonlySet<string>): boolean {
  return tags.some(tag => hints.has(tag) || tag.startsWith('preference:'));
}

function normalizePreferenceText(value: string | undefined): string {
  return value?.trim().replace(/\s+/g, ' ') ?? '';
}

export function isPreferenceMemory(input: {
  type: MemoryType;
  tags?: readonly string[];
  text?: string;
}): boolean {
  if (input.type === 'boundary') return false;
  const tags = normalizeMemoryTags(input.tags ?? []);
  if (hasPreferenceTag(tags, PREFERENCE_TAG_HINTS)) return true;
  const text = normalizePreferenceText(input.text);
  if (!text) return false;
  return EXPLICIT_FAVORITE_TEXT_HINT.test(text) || EXPLICIT_PREFERENCE_TEXT_HINT.test(text);
}

export function applyRetentionClassTags(input: {
  type: MemoryType;
  tags?: readonly string[];
  text?: string;
}, retentionClass: MemoryRetentionClass): string[] {
  const tags = normalizeMemoryTags(input.tags ?? []);
  if (retentionClass === 'durable') {
    return normalizeMemoryTags([
      ...tags,
      DURABLE_RETENTION_TAG,
      ...(isPreferenceMemory(input) ? [DURABLE_PREFERENCE_MEMORY_TAG] : []),
    ]);
  }

  return normalizeMemoryTags(tags.filter((tag) => {
    return tag !== DURABLE_RETENTION_TAG && tag !== DURABLE_PREFERENCE_MEMORY_TAG;
  }));
}

export function inferPreferenceMemoryTags(input: {
  type: MemoryType;
  tags?: readonly string[];
  text?: string;
}): string[] {
  if (!isPreferenceMemory(input)) return [];

  const text = normalizePreferenceText(input.text);
  const tags = normalizeMemoryTags(input.tags ?? []);
  const tagSet = new Set(tags);
  const inferred = new Set<string>([PREFERENCE_MEMORY_TAG]);

  if (
    EXPLICIT_FAVORITE_TEXT_HINT.test(text)
    || tagSet.has('favorite')
    || tagSet.has('favourite')
  ) {
    inferred.add('favorite');
  }

  for (const [tag, pattern] of PREFERENCE_CATEGORY_HINTS) {
    if (pattern.test(text) || tagSet.has(tag) || tagSet.has(tag.replace('preference:', ''))) {
      inferred.add(tag);
    }
  }

  return [...inferred];
}

function shouldAutoDurablePreferenceMemory(input: {
  type: MemoryType;
  tags?: readonly string[];
  text?: string;
  importance?: number;
}): boolean {
  if (!isPreferenceMemory(input)) return false;
  const tags = normalizeMemoryTags(input.tags ?? []);
  if (hasPreferenceTag(tags, STABLE_PREFERENCE_TAG_HINTS)) return true;
  if (EXPLICIT_FAVORITE_TEXT_HINT.test(normalizePreferenceText(input.text))) return true;
  return (input.importance ?? 0) >= 0.6;
}

export function inferImportedMemoryType(input: {
  text: string;
  explicitType?: unknown;
  tags?: readonly string[];
}): MemoryType {
  const explicit = normalizeMemoryTypeValue(input.explicitType);
  if (explicit) return explicit;

  const normalizedTags = normalizeMemoryTags(input.tags ?? []);
  const tagSet = new Set(normalizedTags);
  const taggedType = VALID_MEMORY_TYPES.find(type => (
    MEMORY_TYPE_TAG_HINTS[type].some(tag => tagSet.has(tag))
  ));
  if (taggedType) return taggedType;

  const text = input.text.trim();
  if (!text) return 'semantic';
  if (BOUNDARY_TEXT_HINT.test(text)) return 'boundary';
  if (RELATIONAL_TEXT_HINT.test(text)) return 'relational';
  if (EMOTIONAL_TEXT_HINT.test(text)) return 'emotional';
  if (PROCEDURAL_TEXT_HINT.test(text)) return 'procedural';
  if (REFLECTION_TEXT_HINT.test(text)) return 'reflection';
  if (EPISODIC_TEXT_HINT.test(text)) return 'episodic';
  return 'semantic';
}

export function estimateImportedMemoryCriticality(input: {
  type: MemoryType;
  importance: number;
  tags?: readonly string[];
  text?: string;
}): number {
  const normalizedTags = normalizeMemoryTags(input.tags ?? []);
  let score = 0;
  if (input.type === 'boundary') score += 0.4;
  if (input.type === 'relational') score += 0.2;
  if (input.importance >= 0.85) score += 0.25;
  if (normalizedTags.some(tag => CRITICAL_MEMORY_TAG_HINTS.has(tag))) score += 0.3;
  if (isPreferenceMemory(input)) score += 0.15;
  if (input.text && BOUNDARY_TEXT_HINT.test(input.text)) score += 0.2;
  return clampUnit(score, 0);
}

export function initializeImportedMemorySalience(input: {
  importance?: number;
  salience?: number;
  type: MemoryType;
  tags?: readonly string[];
  text?: string;
  extractedAt?: number;
  lastAccessed?: number;
  now?: number;
}): number {
  const importance = clampUnit(input.importance ?? 0.5, 0.5);
  if (Number.isFinite(input.salience)) {
    return clampUnit(input.salience ?? importance, importance);
  }

  const now = Number.isFinite(input.now) ? input.now as number : Date.now();
  const recencyTimestamp = Number.isFinite(input.lastAccessed)
    ? input.lastAccessed as number
    : (Number.isFinite(input.extractedAt) ? input.extractedAt as number : now);
  const ageMs = Math.max(0, now - recencyTimestamp);
  const ageDays = ageMs / (1000 * 60 * 60 * 24);
  const recencyWeight = 1 / (1 + ageDays / 28);
  const criticality = estimateImportedMemoryCriticality({
    type: input.type,
    importance,
    tags: input.tags,
    text: input.text,
  });

  const recencyFloor = ageDays > 365 ? 0.18 : ageDays > 180 ? 0.28 : 0.38;
  const importanceFloor = criticality >= 0.75 ? 0.72 : Math.max(recencyFloor, importance * 0.4);
  const blendedScore = (
    importance * 0.55
    + recencyWeight * 0.3
    + criticality * 0.15
  );

  return clampUnit(Math.max(importanceFloor, blendedScore), importanceFloor);
}

export function isDurableMemory(memory: Pick<PurrMemory, 'tags' | 'retentionClass'>): boolean {
  if (memory.retentionClass === 'durable') return true;
  const normalizedTags = normalizeMemoryTags(memory.tags);
  return normalizedTags.some(tag => DURABLE_RETENTION_TAG_SET.has(tag));
}

export function inferMemoryRetentionClass(input: {
  type: MemoryType;
  tags?: readonly string[];
  text?: string;
  importance?: number;
  retentionClass?: MemoryRetentionClass;
}): MemoryRetentionClass {
  if (input.retentionClass === 'durable') return 'durable';

  const normalizedTags = normalizeMemoryTags(input.tags ?? []);
  if (normalizedTags.some(tag => DURABLE_RETENTION_TAG_SET.has(tag))) {
    return 'durable';
  }

  if (shouldAutoDurablePreferenceMemory(input)) {
    return 'durable';
  }

  if (
    input.type === 'relational'
    && (input.importance ?? 0) >= MEMORY_CONFIG.durableAutoImportanceThreshold
    && normalizedTags.some(tag => AUTO_DURABLE_RELATIONAL_TAG_HINT_SET.has(tag))
  ) {
    return 'durable';
  }

  return 'standard';
}

export function isDurablePreferenceMemory(
  memory: Pick<PurrMemory, 'type' | 'tags' | 'retentionClass'> & Partial<Pick<PurrMemory, 'text' | 'importance'>>,
): boolean {
  return isPreferenceMemory(memory) && isDurableMemory(memory);
}

type MemoryDecayProfileInput = Pick<PurrMemory, 'type' | 'tags' | 'retentionClass'> & Partial<Pick<PurrMemory, 'text' | 'importance' | 'emotionalValence' | 'formationVAD'>>;

export function computeMemoryEmotionalIntensity(
  memory: Partial<Pick<PurrMemory, 'emotionalValence' | 'formationVAD'>>,
): number {
  const valenceIntensity = Math.abs(clampSigned(memory.emotionalValence ?? 0, 0));
  const formationVAD = normalizeFormationVAD(memory.formationVAD);
  if (!formationVAD) return valenceIntensity;

  const vadIntensity = clampUnit(
    (Math.abs(formationVAD.arousal) * 0.7) + (Math.abs(formationVAD.valence) * 0.3),
    valenceIntensity,
  );
  return Math.max(valenceIntensity, vadIntensity);
}

export function getEmotionalIntensityPersistenceMultiplier(
  memory: Partial<Pick<PurrMemory, 'emotionalValence' | 'formationVAD'>>,
  policyInput?: MemoryRetrievalPolicy,
): number {
  const policy = resolveMemoryRetrievalPolicy(policyInput);
  const minMultiplier = Math.max(0.1, MEMORY_CONFIG.emotionalIntensityPersistenceMinMultiplier);
  const maxMultiplier = Math.max(
    minMultiplier,
    policy.emotionalIntensityPersistenceMaxMultiplier,
  );
  const intensity = computeMemoryEmotionalIntensity(memory);
  return minMultiplier + ((maxMultiplier - minMultiplier) * intensity);
}

export function getMemoryDecayProfile(
  memory: MemoryDecayProfileInput,
  policyInput?: MemoryRetrievalPolicy,
): MemoryDecayProfile {
  const policy = resolveMemoryRetrievalPolicy(policyInput);
  const retentionClass = inferMemoryRetentionClass({
    type: memory.type,
    tags: memory.tags,
    text: memory.text,
    importance: memory.importance,
    retentionClass: memory.retentionClass,
  });
  const durablePreference = retentionClass === 'durable' && isPreferenceMemory(memory);
  const retentionHalflifeMultiplier = durablePreference
    ? MEMORY_CONFIG.preferenceDurableHalflifeMultiplier
    : retentionClass === 'durable'
      ? MEMORY_CONFIG.durableHalflifeMultiplier
      : 1;
  const emotionalPersistenceMultiplier = memory.type === 'emotional'
    ? getEmotionalIntensityPersistenceMultiplier(memory, policy)
    : 1;
  const halflifeMultiplier = retentionHalflifeMultiplier * emotionalPersistenceMultiplier;
  const policySalienceFloor = resolveMemorySalienceFloor(
    policy,
    memory.type,
    memory.emotionalValence ?? 0,
  );

  if (retentionClass === 'durable') {
    return {
      retentionClass,
      salienceFloor: Math.max(
        policySalienceFloor,
        durablePreference
          ? MEMORY_CONFIG.preferenceDurableSalienceFloor
          : MEMORY_CONFIG.durableSalienceFloor,
      ),
      halflifeMultiplier,
    };
  }

  return {
    retentionClass,
    salienceFloor: policySalienceFloor,
    halflifeMultiplier,
  };
}
