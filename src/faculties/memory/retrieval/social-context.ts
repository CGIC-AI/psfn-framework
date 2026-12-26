import { isCompanionDmChannel } from '../../../shared/contracts/companion-channels.js';
import { isHighTierTrustLevel } from '../../../system/trust/types.js';
import type { ContactStorePort } from '../../../core/contacts/contact-store-port.js';
import type { Contact, SocialRelationshipEdge } from '../../../core/contacts/types.js';
import type { EmotionalSnapshot } from '../../../core/contacts/store/emotional-baseline.js';
import { cloneMemory } from '../../../core/turns/snapshot.js';
import type { MemoryStorePort } from '../memory-store-port.js';
import type { PurrMemory } from '../types.js';
import { isInternalMemoryArtifact } from '../internal-artifacts.js';
import { resolveMemoriesByIds } from './memory-batch.js';
import { evaluateRetrievalAccessDecision, type RetrievalAccessOptions } from './access.js';
import {
  mergeRetrievalContactContext,
  normalizeRelationCue,
  querySuggestsContactFocus,
} from './social.js';
import { clamp, tokenizeForExplicitMatch } from './scoring.js';
import type {
  RetrievalContactContext,
  RetrievalSocialContext,
  ScoredMemory,
} from './types.js';

const EVOLUTION_CHAIN_SELECTED_LIMIT = 3;
const EVOLUTION_CHAIN_PER_MEMORY_LIMIT = 3;
const EVOLUTION_CHAIN_USEFUL_HINT = /\b(history|lineage|changed|change|updated|update|previous|old|correction|corrected|conflict|contradict|superseded|why)\b/i;

export async function resolveEmotionalSnapshot(
  contactStore: ContactStorePort | null,
  contactId: string,
): Promise<EmotionalSnapshot | undefined> {
  if (!contactStore) return undefined;

  const directSnapshot = await contactStore.getEmotionalSnapshot(contactId);
  if (directSnapshot) return directSnapshot;

  const contact = await contactStore.getById(contactId);
  if (!contact?.emotionalBaseline) return undefined;

  const baselineRaw = contact.emotionalBaseline;
  const baselineValence = clamp(baselineRaw.valenceBaseline ?? 0, -1, 1);
  const moodValence = clamp(baselineRaw.moodValence ?? 0, -1, 1);
  const moodDrift = Number.isFinite(baselineRaw.moodDrift ?? NaN)
    ? clamp(baselineRaw.moodDrift ?? 0, -1, 1)
    : clamp(moodValence - baselineValence, -1, 1);
  const moodSamples = Number.isFinite(baselineRaw.moodSamples ?? NaN)
    ? Math.max(0, Math.floor(baselineRaw.moodSamples ?? 0))
    : 0;
  const lastMoodUpdateEpochMs = Number.isFinite(baselineRaw.lastMoodUpdateEpochMs ?? NaN)
    ? Math.max(0, Math.floor(baselineRaw.lastMoodUpdateEpochMs ?? 0))
    : undefined;

  if (
    moodSamples === 0
    && Math.abs(baselineValence) < 1e-6
    && Math.abs(moodValence) < 1e-6
    && lastMoodUpdateEpochMs === undefined
  ) {
    return undefined;
  }

  return {
    baselineValence,
    moodValence,
    moodDrift,
    moodSamples,
    lastMoodUpdateEpochMs,
  };
}

export async function resolveRetrievalSocialContext(
  contactStore: ContactStorePort | null,
  canonicalContactId: string,
  access: RetrievalAccessOptions,
): Promise<RetrievalSocialContext | undefined> {
  if (!contactStore) return undefined;

  const canonicalContact = await contactStore.getById(canonicalContactId);
  if (!canonicalContact) return undefined;

  // Relationship facts record no source conversation, so a companion DM gets none.
  const canonicalEntity = isCompanionDmChannel(access.audienceChannelId)
    ? undefined
    : await contactStore.getSocialGraphEntityByContactId(canonicalContactId);
  if (!canonicalEntity) {
    return {
      canonicalContactId,
      canonicalDisplayName: canonicalContact.displayName,
      relatedContactsById: new Map(),
    };
  }

  const edges = await contactStore.listSocialRelationshipEdges({
    contactId: canonicalContactId,
    viewerTrustLevel: access.trustLevel,
    viewerChannelPrivacy: access.channelPrivacy,
  });
  const relatedContactsById = new Map<string, RetrievalContactContext>();
  for (const edge of edges) {
    const relatedContact = await resolveRelatedContactFromEdge(
      contactStore,
      canonicalEntity.id,
      edge,
    );
    if (!relatedContact) continue;

    const existing = relatedContactsById.get(relatedContact.id);
    relatedContactsById.set(
      relatedContact.id,
      mergeRetrievalContactContext(
        existing,
        buildRelatedContactContext(relatedContact, edge),
      ),
    );
  }

  return {
    canonicalContactId,
    canonicalDisplayName: canonicalContact.displayName,
    relatedContactsById,
  };
}

export async function buildSelectedContactContext(
  contactStore: ContactStorePort | null,
  selected: readonly ScoredMemory[],
  audienceChannelId: string | undefined,
  socialContext?: RetrievalSocialContext,
): Promise<ReadonlyMap<string, RetrievalContactContext> | undefined> {
  if (!contactStore || isCompanionDmChannel(audienceChannelId)) {
    return socialContext?.relatedContactsById;
  }

  const contexts = new Map<string, RetrievalContactContext>(socialContext?.relatedContactsById ?? []);
  for (const item of selected) {
    const contactId = item.memory.contactId?.trim();
    if (!contactId || contactId === socialContext?.canonicalContactId || contexts.has(contactId)) {
      continue;
    }
    const contact = await contactStore.getById(contactId);
    if (!contact) continue;
    contexts.set(contactId, {
      contactId,
      displayName: contact.displayName,
      trustLevel: contact.trustLevel,
      relationshipType: contact.relationshipType,
      relationshipLabels: [],
      relatedToCanonical: false,
    });
  }

  return contexts.size > 0 ? contexts : undefined;
}

export async function attachEvolutionChains(
  memoryStore: MemoryStorePort,
  selected: readonly ScoredMemory[],
  contextText: string,
  access: RetrievalAccessOptions,
  isMemoryQuarantined: (memory: PurrMemory) => boolean,
): Promise<ScoredMemory[]> {
  if (!shouldExpandEvolutionChains(contextText, access)) {
    return [...selected];
  }

  const expanded = [...selected];
  const selectedIds = new Set(expanded.map(item => item.memory.id));
  for (let index = 0; index < Math.min(expanded.length, EVOLUTION_CHAIN_SELECTED_LIMIT); index++) {
    const item = expanded[index];
    if (item === undefined) continue;
    const links = (await memoryStore.getEvolutionLinksForSourceMemory(item.memory.id))
      .slice(0, EVOLUTION_CHAIN_PER_MEMORY_LIMIT);
    // Resolve every chain target for this source in one authorized batch rather
    // than one detail query per link.
    const targetsById = new Map(
      (await resolveMemoriesByIds(
        memoryStore,
        links
          .map(link => link.targetMemoryId)
          .filter(targetId => !selectedIds.has(targetId)),
      )).map(memory => [memory.id, memory] as const),
    );
    const chain: NonNullable<ScoredMemory['evolutionChain']> = [];
    for (const link of links) {
      if (selectedIds.has(link.targetMemoryId)) continue;
      const target = targetsById.get(link.targetMemoryId);
      if (!target || target.deletedAt !== undefined) continue;
      if (isMemoryQuarantined(target)) continue;
      if (!evaluateRetrievalAccessDecision(target, access).allowed) continue;
      chain.push({
        relation: link.relation,
        confidence: link.confidence,
        reason: link.reason,
        memory: target,
      });
    }
    if (chain.length > 0) {
      expanded[index] = {
        ...item,
        evolutionChain: chain,
      };
    }
  }

  return expanded;
}

export async function applySocialContextRankingAdjustments(
  contactStore: ContactStorePort | null,
  candidates: readonly ScoredMemory[],
  contextText: string,
  socialContext?: RetrievalSocialContext,
): Promise<ScoredMemory[]> {
  if (!socialContext) return [...candidates];

  const queryTokens = new Set(tokenizeForExplicitMatch(contextText));
  // Many memories belong to a few people. Each of them is read once, and one after the other: a
  // search takes no more than two of the connections that everybody shares.
  const multipliers = new Map<string | undefined, number>();
  const adjusted: ScoredMemory[] = [];
  for (const candidate of candidates) {
    const contactId = candidate.memory.contactId?.trim();
    let multiplier = multipliers.get(contactId);
    if (multiplier === undefined) {
      multiplier = await resolveSocialContextScoreMultiplier(contactStore, contactId, queryTokens, socialContext);
      multipliers.set(contactId, multiplier);
    }
    adjusted.push({ ...candidate, score: candidate.score * multiplier });
  }
  return adjusted.sort((left, right) => right.score - left.score);
}

export async function collectEmotionalContinuityMemories(
  memoryStore: MemoryStorePort,
  canonicalContactId: string,
  access: RetrievalAccessOptions,
  selectedIds: ReadonlySet<string>,
  sourceOverride: readonly PurrMemory[] | undefined,
  filterQuarantinedMemories: (memories: readonly PurrMemory[]) => PurrMemory[],
): Promise<PurrMemory[]> {
  const source = filterQuarantinedMemories(
    (sourceOverride?.map(cloneMemory) ?? await collectContactEmotionalMemories(memoryStore, canonicalContactId))
      .filter(memory => !isInternalMemoryArtifact(memory)),
  );
  if (source.length === 0) return [];

  return source
    .filter(memory => memory.type === 'emotional')
    .filter(memory => !selectedIds.has(memory.id))
    .filter(memory => evaluateRetrievalAccessDecision(memory, access).allowed)
    .sort((left, right) => right.extractedAt - left.extractedAt)
    .slice(0, 3);
}

export async function collectContactEmotionalMemories(
  memoryStore: MemoryStorePort,
  canonicalContactId: string,
): Promise<PurrMemory[]> {
  return selectContactEmotionalMemories(await memoryStore.getMemoriesByContact(canonicalContactId, 12));
}

/** The first of a contact's memories, in the order the store lists them. */
export function selectContactEmotionalMemories(contactMemories: readonly PurrMemory[]): PurrMemory[] {
  return contactMemories
    .slice(0, 12)
    .filter(memory => !isInternalMemoryArtifact(memory));
}

/** What may be recalled unasked: memories with the contact, else of the channel, else the last used. */
export async function collectProactiveRecallCandidates(
  memoryStore: MemoryStorePort,
  channelId: string,
  contactMemories: readonly PurrMemory[] = [],
): Promise<PurrMemory[]> {
  const byContact = contactMemories.filter(memory => !isInternalMemoryArtifact(memory));
  if (byContact.length > 0) return byContact;

  const byChannel = (await memoryStore
    .getMemoriesByChannel(channelId, 24))
    .filter(memory => !isInternalMemoryArtifact(memory));
  if (byChannel.length > 0) return byChannel;

  // Bounded SQL slice (psfn-framework-dnaqt): the store excludes internal
  // artifacts and orders by lastAccessed; never the whole active corpus.
  return (await memoryStore
    .getRecentlyAccessedMemories(24))
    .filter(memory => !isInternalMemoryArtifact(memory));
}

function shouldExpandEvolutionChains(
  contextText: string,
  access: Pick<RetrievalAccessOptions, 'trustLevel' | 'channelPrivacy'>,
): boolean {
  return access.channelPrivacy === 'private'
    && isHighTierTrustLevel(access.trustLevel)
    && EVOLUTION_CHAIN_USEFUL_HINT.test(contextText);
}

async function resolveRelatedContactFromEdge(
  contactStore: ContactStorePort,
  canonicalEntityId: string,
  edge: SocialRelationshipEdge,
): Promise<Contact | undefined> {
  const otherEntityId = edge.sourceEntityId === canonicalEntityId
    ? edge.targetEntityId
    : edge.sourceEntityId;
  const otherEntity = await contactStore.getSocialGraphEntityById(otherEntityId);
  if (!otherEntity?.contactId) return undefined;
  return contactStore.getById(otherEntity.contactId);
}

function buildRelatedContactContext(
  contact: Contact,
  edge: SocialRelationshipEdge,
): RetrievalContactContext {
  return {
    contactId: contact.id,
    displayName: contact.displayName,
    trustLevel: contact.trustLevel,
    relationshipType: contact.relationshipType,
    relationshipLabels: [normalizeRelationCue(edge.relationshipType)],
    relatedToCanonical: true,
  };
}

async function resolveSocialContextScoreMultiplier(
  contactStore: ContactStorePort | null,
  contactId: string | undefined,
  queryTokens: ReadonlySet<string>,
  socialContext: RetrievalSocialContext,
): Promise<number> {
  if (!contactId) return 1;
  if (contactId === socialContext.canonicalContactId) return 1.1;

  const related = socialContext.relatedContactsById.get(contactId);
  if (related) {
    return querySuggestsContactFocus(queryTokens, related) ? 1.05 : 0.85;
  }

  const contact = contactStore ? await contactStore.getById(contactId) : undefined;
  if (contact && querySuggestsContactFocus(queryTokens, {
    displayName: contact.displayName,
    relationshipType: contact.relationshipType,
    relationshipLabels: [],
  })) {
    return 0.9;
  }

  return 0.45;
}
