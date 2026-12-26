import {
  resolveSessionEntryTurnContext,
  type SessionEntryTurnContext,
} from '../../core/session/turn-provenance.js';
import type { SessionEntry } from '../../core/session/types.js';
import type { TurnRecord } from '../../shared/contracts/runtime.js';

export class TurnRecordEligibilitySnapshotChangedError extends Error {
  constructor() {
    super('TurnRecord eligibility snapshot changed while acquiring consumed-record fences');
    this.name = 'TurnRecordEligibilitySnapshotChangedError';
  }
}

export class TurnRecordEligibilitySnapshotInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TurnRecordEligibilitySnapshotInvalidError';
  }
}

export type SourceTurnRecordEligibilityKind = SourceTurnRecordEligibility['kind'];

export type SourceTurnRecordEligibility =
  | { readonly kind: 'missing' }
  | { readonly kind: 'ineligible' }
  | { readonly kind: 'eligible'; readonly record: TurnRecord };

export function sessionEntrySnapshotMatches(
  left: readonly SessionEntry[],
  right: readonly SessionEntry[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((entry, index) => {
    const candidate = right[index]!;
    return entry.id === candidate.id
      && entry.channelId === candidate.channelId
      && entry.role === candidate.role
      && entry.content === candidate.content
      && entry.authorId === candidate.authorId
      && entry.authorName === candidate.authorName
      && entry.timestamp === candidate.timestamp
      && entry.discordMessageId === candidate.discordMessageId
      && entry.metadata === candidate.metadata
      && entry.originChannelId === candidate.originChannelId
      && entry.channelVisibility === candidate.channelVisibility;
  });
}

interface ConsumedTurnReference {
  sourceChannelId: string;
  turnId: string;
  turnIdSource: SessionEntryTurnContext['turnIdSource'];
  turnRecordExpectation: SessionEntryTurnContext['turnRecordExpectation'];
}

function consumedTurnReference(entry: SessionEntry): ConsumedTurnReference {
  const turn = resolveSessionEntryTurnContext(entry);
  return {
    sourceChannelId: entry.originChannelId?.trim() || entry.channelId,
    turnId: turn.turnId,
    turnIdSource: turn.turnIdSource,
    turnRecordExpectation: turn.turnRecordExpectation,
  };
}

function referenceKey(reference: Pick<ConsumedTurnReference, 'sourceChannelId' | 'turnId'>): string {
  return `${reference.sourceChannelId}\u0000${reference.turnId}`;
}

/** The turns behind these entries that the records are asked about: all but those only observed. */
function turnsToLookUp(entries: readonly SessionEntry[]): ReadonlyMap<string, ConsumedTurnReference> {
  const uniqueConsumed = new Map<string, ConsumedTurnReference>();
  for (const entry of entries) {
    const reference = consumedTurnReference(entry);
    const key = referenceKey(reference);
    const existing = uniqueConsumed.get(key);
    if (!existing
      || existing.turnRecordExpectation === 'none'
      || (existing.turnRecordExpectation === 'not_expected'
        && reference.turnRecordExpectation === 'required')
      || (existing.turnRecordExpectation === reference.turnRecordExpectation
        && existing.turnIdSource === 'backfilled'
        && reference.turnIdSource === 'persisted')) {
      uniqueConsumed.set(key, reference);
    }
  }
  return new Map([...uniqueConsumed].filter(([, reference]) => (
    reference.turnIdSource !== 'persisted'
    || reference.turnRecordExpectation !== 'not_expected'
  )));
}

/** The channels whose records {@link selectEligibleTurnRecordSnapshotEntries} asks for these entries. */
export function sourceChannelsToLookUp(entries: readonly SessionEntry[]): readonly string[] {
  return [...new Set([...turnsToLookUp(entries).values()].map(reference => reference.sourceChannelId))];
}

/**
 * Exposes only entries whose canonical source remains eligible.
 *
 * Observed context that did not execute locally bypasses TurnRecord lookup and
 * remains available to bounded consumers. A missing record is omittable when
 * the entry lacks a persisted TurnID (deterministic backfill identity) or when
 * the caller specifies required source TurnIDs and a surrounding non-required
 * context entry has no recorded TurnRecord (for example, an orphaned pre-crash
 * user entry whose turn never reached `recordTurn`). In both cases the
 * unverified entry's content is withheld from the consumer rather than
 * permanently poisoning subsequent turns. Required TurnIDs — and any
 * duplicated, tombstoned, or cross-session TurnRecord — still fail closed.
 *
 * A missing record is expected, and the entry exposed, when its writer stated
 * that none will ever exist (`turnRecordExpectation: 'none'`). The lookup still
 * runs: the statement explains a missing record, never an ineligible one.
 */
export async function selectEligibleTurnRecordSnapshotEntries(input: {
  entries: readonly SessionEntry[];
  requiredTurnIds?: readonly string[];
  /** Answers for all TurnIDs of the window together, by source channel. */
  lookupEligibility: (
    turnIdsBySource: ReadonlyMap<string, readonly string[]>,
  ) => Promise<ReadonlyMap<string, ReadonlyMap<string, SourceTurnRecordEligibilityKind>>>;
}): Promise<readonly SessionEntry[]> {
  const requiredTurnIdSet = new Set(
    (input.requiredTurnIds ?? [])
      .map(turnId => turnId.trim())
      .filter(turnId => turnId.length > 0),
  );
  const lookedUp = turnsToLookUp(input.entries);
  const turnIdsBySource = new Map<string, string[]>();
  for (const { sourceChannelId, turnId } of lookedUp.values()) {
    const turnIds = turnIdsBySource.get(sourceChannelId);
    if (turnIds) turnIds.push(turnId);
    else turnIdsBySource.set(sourceChannelId, [turnId]);
  }
  const eligibilityBySource = await input.lookupEligibility(turnIdsBySource);

  const omittedReferences = new Set<string>();
  for (const [key, reference] of lookedUp) {
    const eligibility = eligibilityBySource
      .get(reference.sourceChannelId)
      ?.get(reference.turnId);
    if (!eligibility) throw new Error('TurnRecord eligibility lookup left a TurnID unanswered');
    if (eligibility === 'missing' && reference.turnRecordExpectation === 'none') {
      continue;
    }
    if (eligibility === 'missing'
      && (reference.turnIdSource === 'backfilled'
        || (requiredTurnIdSet.size > 0 && !requiredTurnIdSet.has(reference.turnId)))) {
      omittedReferences.add(key);
      continue;
    }
    if (eligibility !== 'eligible') {
      throw new TurnRecordEligibilitySnapshotInvalidError(
        eligibility === 'missing'
          ? 'Consumed TurnRecord is missing for an explicitly bound TurnID'
          : 'Consumed TurnRecord is duplicated, tombstoned, or belongs to another session',
      );
    }
  }

  return input.entries.filter(entry => (
    !omittedReferences.has(referenceKey(consumedTurnReference(entry)))
  ));
}
