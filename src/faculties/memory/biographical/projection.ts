// ── Biographical Profile projection: companion self-nickname tracer (o61vb.3) ──
//
// This deep projection module owns storage access, read-time source revalidation,
// destination policy, deterministic rendering, ranking, and CogSec disclosure
// lineage construction behind one small interface. Rendering and lineage are
// produced together: if either cannot be produced for a claim, neither is
// admitted.
//
// This first tracer selects only companion-self `nickname` claims (`scope:
// 'self'`). Raw private memories never cross rooms; only independently
// validated, source-snapshot-bound, sensitivity-gated claims project, and only
// the exact nicknames the companion has chosen to publish (via an exact
// digest-bound grant) may appear in a public group. A companion may have zero,
// one, or many such nicknames; the system invents or auto-selects none.
//
// Everything fails closed: missing source data, missing companion publication
// choice, source/claim digest drift, or a destination that does not admit the
// claim's effective sensitivity withholds that projection. Withheld reasons are
// returned for operator inspection without leaking source bodies.

import type { ConversationScope } from '../../../core/session/conversation-scope.js';
import type {
  DisclosureDestination,
  DisclosureDestinationConstraint,
  DisclosureSourceContribution,
} from '../../../core/cogsec/disclosure/contracts.js';
import type { MessageAddressingMetadata } from '../../../shared/contracts/message-addressing.js';
import { isOwnSession, type OwnConversation } from '../../../shared/contracts/own-conversation.js';
import { evaluateMemoryPolicy, isWithheldFromCompanionDm } from '../../../system/trust/policy.js';
import {
  sensitivityOrd,
  type SensitivityLevel,
  type TrustLevel,
} from '../../../system/trust/types.js';
import type {
  BiographicalClaim,
  BiographicalSensitivityGrant,
  BiographicalSubjectRef,
} from './types.js';
import {
  applyLoweringGrant,
  computeAutomaticSensitivity,
  computeSourceSetDigest,
} from './kernel.js';
import type { BiographicalProfileStorePort } from './store-port.js';
import {
  resolveVerifiedCurrentAuthor,
  sameSubject,
  selectCurrentAuthorClaims,
  type CurrentAuthorResolution,
} from './current-author-selection.js';
import {
  presentBiographicalClaim,
  renderBiographicalPresentations,
  type BiographicalClaimPresentation,
} from './projection-rendering.js';
import {
  hasExplicitSubjectAddressing,
  selectExplicitSubjects,
  type CanonicalAddressedContactResolver,
  type ExplicitSubjectSelectionWithheld,
  type VerifiedExplicitSubject,
} from './explicit-subject-selection.js';
import type {
  BiographicalRebuildEnqueueInput,
  BiographicalRebuildEnqueueResult,
  BiographicalRebuildReason,
  BiographicalSourceLifecycleReason,
} from './rebuild-contracts.js';
import type { BiographicalLifecycleSourceRevalidator } from './lifecycle.js';

// ── Source revalidation ──

/**
 * Read-time source revalidator. The projection does not trust the stored
 * effective-sensitivity cache: it re-resolves each source ref to its current
 * revision, evidence, subject-evidence, consent, and sensitivity, then
 * recomputes the source-set digest. A current digest that no longer matches
 * the digest a publication grant was bound to invalidates that grant, so the
 * claim reverts to its automatic sensitivity and is withheld from destinations
 * that require the grant.
 *
 * A revalidator that cannot prove a source is still valid returns one closed
 * lifecycle reason, which withholds the claim and queues the same structured
 * reason for deterministic rebuild.
 */
export interface BiographicalSourceRevalidator extends BiographicalLifecycleSourceRevalidator {}
export type { SourceRevalidationOutcome } from './lifecycle.js';

// ── Destination policy ──

/**
 * The outward destination a turn resolves to, derived from the conversation
 * scope. A private group collapses to `companion_self` (the private sink): no
 * outward projection. Self-nicknames are never forced into a private group.
 */
export type BiographicalDestination = DisclosureDestination;

/**
 * Derive the destination a biographical claim would project into from the
 * conversation scope. Mirrors the disclosure population seam's session-history
 * rule: DM → that contact's DM, invite-only or private group → that room as an
 * invite-only destination (strictly admitting at most `personal`, never
 * `intimate`/`confidential`), public group → that room.
 */
export function destinationFromScope(scope: ConversationScope): BiographicalDestination {
  if (scope.kind === 'dm') {
    return { kind: 'contact_dm', contactId: scope.contact.contactId };
  }
  if (scope.envelope.channelPrivacy === 'public') {
    return { kind: 'public_room', channelId: scope.channelId };
  }
  // Both invite_only and private group rooms project as invite_only_room
  // (admitting at most `personal`, never `intimate`/`confidential`).
  return { kind: 'invite_only_room', channelId: scope.channelId };
}

/**
 * The disclosure constraint a claim projected into `destination` authorizes.
 * `companion_self` authorizes no outward destination (it is the always-eligible
 * private sink handled by the assessor).
 */
export function destinationConstraint(
  destination: BiographicalDestination,
): DisclosureDestinationConstraint | null {
  switch (destination.kind) {
    case 'public_room':
      return { kind: 'public_room', channelIds: [destination.channelId] };
    case 'invite_only_room':
      return { kind: 'invite_only_room', channelIds: [destination.channelId] };
    case 'contact_dm':
      return { kind: 'contact_dm', contactIds: [destination.contactId] };
    case 'publication':
      return { kind: 'publication' };
    case 'companion_self':
      return null;
  }
}

/**
 * Eligibility of a claim's effective sensitivity for `destination`, following
 * the design's destination behavior:
 *   - `public`    → eligible in any destination;
 *   - `personal`  → invite-only groups and DMs (where trust and channel privacy
 *                   admit personal content), never a public room or publication;
 *   - `intimate`/`confidential` → origin room only: a DM whose channel is the
 *                   claim's source channel. (Self-nicknames default to
 *                   `personal`, so this branch is an edge case here; the
 *                   relationship tracer and lifecycle hardening tighten it
 *                   further.)
 */
function effectiveEligibleInDestination(
  effective: SensitivityLevel,
  destination: BiographicalDestination,
  originChannelId: string | undefined,
  destinationChannelId: string | undefined,
): boolean {
  if (effective === 'public') return true;
  if (effective === 'personal') {
    return destination.kind === 'invite_only_room' || destination.kind === 'contact_dm';
  }
  // intimate | confidential: origin room only.
  return destination.kind === 'contact_dm'
    && originChannelId !== undefined
    && originChannelId === destinationChannelId;
}

// ── Turn context and result ──

/**
 * Verified turn inputs the projection consumes. `companionSubject` is the
 * canonical companion self subject; the conversation scope fixes the
 * destination and its disclosure ceiling. `tokenBudget` and `estimateTokens`
 * are optional prompt-economy controls: when both are present, the lowest-
 * priority admitted claims are deterministically omitted.
 */
export interface TurnBiographicalContext {
  readonly companionSubject: BiographicalSubjectRef;
  /** Canonical author resolution performed at turn ingress. */
  readonly currentAuthor?: CurrentAuthorResolution;
  /** Transport-authoritative reply/mention metadata captured at ingress. */
  readonly messageAddressing?: MessageAddressingMetadata;
  /**
   * Canonical contact IDs proven present in this room by the runtime
   * (e.g. resolved recent room speakers). Used only for `subject_present` and
   * n-ary group presence checks — never to ambiently select unaddressed
   * single-contact profiles.
   */
  readonly presentContactIds?: readonly string[];
  readonly conversationScope: ConversationScope;
  /** The private channels that are one conversation with this turn; together they are its room. */
  readonly ownConversation?: OwnConversation;
  readonly tokenBudget?: number;
  readonly estimateTokens?: (text: string) => number;
  readonly now?: Date;
}

type BiographicalWithheldReason =
  | 'status-inactive'
  | 'source-drift'
  | 'source-invalid'
  | 'no-publication-choice'
  | 'destination-disallowed'
  /** No reviewer made this claim portable; it stays in the room it came from. */
  | 'portability-origin-only'
  /** Live sensitivity drifted above what any portable scope admits. */
  | 'portability-sensitivity'
  /** A subject_present claim whose bound person is not part of this turn. */
  | 'subject-not-present'
  /** A group claim whose exact participant set is not all present. */
  | 'group-participants-unverified'
  | 'token-budget-exhausted'
  | 'participation-unproven'
  | 'explicit-resolver-unavailable'
  | ExplicitSubjectSelectionWithheld['reason'];

interface BiographicalWithheldEntry {
  readonly claimId?: string;
  readonly addressedParticipantId?: string;
  readonly reason: BiographicalWithheldReason;
  readonly detail: string;
  readonly sourceLifecycleReason?: BiographicalSourceLifecycleReason;
  readonly sourceRef?: string;
  readonly rebuildReason?: BiographicalRebuildReason;
  readonly rebuildStatus?: BiographicalRebuildEnqueueResult['status'];
}

export interface BiographicalProjectionResult {
  readonly promptSection: string;
  readonly disclosureSources: readonly DisclosureSourceContribution[];
  readonly admittedClaimIds: readonly string[];
  readonly withheld: readonly BiographicalWithheldEntry[];
}

/**
 * Render the companion self-shape prompt section from admitted claims. Pure and
 * deterministic: only the canonical structured nickname strings appear, never
 * source text or audit rationale. Returns the empty string when nothing is
 * admitted so callers add no empty heading.
 */
export function renderSelfNicknameSection(admitted: readonly BiographicalClaim[]): string {
  return renderBiographicalPresentations(
    admitted.flatMap(claim => {
      const presentation = presentBiographicalClaim(claim, 'companion-self');
      return presentation === undefined ? [] : [presentation];
    }),
  );
}

// ── Publication-grant detection ──

/**
 * Whether a non-revoked, currently-temporally-valid grant exists in `grants`
 * that lowers a claim to `public`. Used to distinguish "the companion never
 * chose to publish this nickname" (`no-publication-choice`) from "she chose,
 * but source drift invalidated the bound grant" (`source-drift`).
 */
function hasActivePublicationGrant(
  grants: readonly BiographicalSensitivityGrant[],
  nowMs: number,
): boolean {
  return grants.some(grant => {
    if (grant.revokedAt !== undefined) return false;
    if (Date.parse(grant.grantedAt) > nowMs) return false;
    if (grant.expiresAt !== undefined && Date.parse(grant.expiresAt) <= nowMs) return false;
    return grant.grantedSensitivity === 'public';
  });
}

// ── Deep projection ──

export interface BiographicalProjectionDeps {
  readonly store: BiographicalProfileStorePort;
  readonly revalidator: BiographicalSourceRevalidator;
  /** Owner-configured hard bound for durable pending rebuild work. */
  readonly rebuildQueueMaxPending: number;
  /** Required to project explicit reply/mention subjects; absence fails closed. */
  readonly explicitAddressing?: {
    readonly resolver: CanonicalAddressedContactResolver;
    readonly maxSubjects: number;
  };
}

interface ProjectionPresentation {
  readonly claim: BiographicalClaim;
  readonly sectionKey: string;
  readonly header: string;
  readonly line: string;
  readonly sortKey: string;
}

interface AdmittedClaim {
  readonly claim: BiographicalClaim;
  readonly presentation: ProjectionPresentation;
  /** Recomputed effective sensitivity (from current sources + applicable grant). */
  readonly effectiveSensitivity: SensitivityLevel;
  /** Publication grant actually authorizing this projection (against current sources). */
  readonly appliedGrantId?: string;
  /** Authoritative current-participation proof used for a non-public explicit subject. */
  readonly participationProofRef?: string;
}

interface ProjectionCandidate {
  readonly claim: BiographicalClaim;
  readonly presentation: ProjectionPresentation;
  readonly audienceRole:
    | 'companion-self'
    | 'current-author'
    | 'explicit-subject'
    | 'group-context';
  readonly trustLevel?: TrustLevel;
  readonly currentParticipation?: VerifiedExplicitSubject['currentParticipation'];
}

function projectionPresentation(
  presentation: BiographicalClaimPresentation,
): ProjectionPresentation {
  return { ...presentation, sectionKey: presentation.section };
}

function presentExplicitSubjectClaim(
  claim: BiographicalClaim,
  subject: VerifiedExplicitSubject['subject'],
): ProjectionPresentation | undefined {
  const presentation = presentBiographicalClaim(claim, 'current-author');
  if (presentation === undefined) return undefined;
  return {
    claim,
    sectionKey: `explicit-subject:${subject.contactId}:${subject.subjectVersion}`,
    header: '## Explicitly relevant contact',
    line: presentation.line.replace(
      'The current author',
      'This explicitly addressed contact',
    ),
    sortKey: `explicit-subject:${subject.contactId}:${presentation.sortKey}`,
  };
}

function compareProjectionPresentations(
  left: ProjectionPresentation,
  right: ProjectionPresentation,
): number {
  if (left.sortKey !== right.sortKey) return left.sortKey < right.sortKey ? -1 : 1;
  return left.claim.claimDigest < right.claim.claimDigest
    ? -1
    : left.claim.claimDigest > right.claim.claimDigest ? 1 : 0;
}

function renderProjectionPresentations(
  presentations: readonly ProjectionPresentation[],
): string {
  if (presentations.length === 0) return '';
  const sorted = [...presentations].sort(compareProjectionPresentations);
  const lines: string[] = [];
  let sectionKey: string | undefined;
  for (const presentation of sorted) {
    if (presentation.sectionKey !== sectionKey) {
      lines.push(presentation.header);
      sectionKey = presentation.sectionKey;
    }
    lines.push(presentation.line);
  }
  return `${lines.join('\n')}\n`;
}

/** Project eligible companion-self and verified-current-author claims. Subject
 * selection, kind rendering, sensitivity admission, prompt construction, and
 * CogSec lineage stay behind this one interface; no caller can render a claim
 * without receiving its matching disclosure contribution. */
export async function projectBiographicalContext(
  deps: BiographicalProjectionDeps,
  turn: TurnBiographicalContext,
): Promise<BiographicalProjectionResult> {
  if (turn.companionSubject.kind !== 'companion') {
    throw new Error('projectBiographicalContext requires a companion self subject');
  }
  const now = turn.now ?? new Date();
  const nowMs = now.getTime();
  const destination = destinationFromScope(turn.conversationScope);
  // The private sink (a private group, or no outward audience) has no outward
  // destination for cross-room recognition: the projection is inert there and
  // the companion's raw self-knowledge remains available through the ordinary
  // memory path.
  if (destination.kind === 'companion_self') {
    return { promptSection: '', disclosureSources: [], admittedClaimIds: [], withheld: [] };
  }
  const destinationChannelId = turn.conversationScope.channelId;
  const audienceChannelId = turn.conversationScope.audienceChannelId ?? destinationChannelId;

  const currentAuthor = resolveVerifiedCurrentAuthor(turn);
  const explicitSelection = deps.explicitAddressing === undefined
    ? {
      subjects: [],
      withheld: hasExplicitSubjectAddressing(turn.messageAddressing)
        ? [{
          reason: 'explicit-resolver-unavailable' as const,
          detail: 'explicit addressing cannot project without a canonical-contact resolver',
        }]
        : [],
    }
    : await selectExplicitSubjects({
      conversationScope: turn.conversationScope,
      messageAddressing: turn.messageAddressing,
      resolver: deps.explicitAddressing.resolver,
      maxSubjects: deps.explicitAddressing.maxSubjects,
    });
  // Every canonical contact this turn can prove is part of it: the verified
  // current author, every explicitly addressed verified contact, and any
  // runtime-verified present room speakers. Unverified rosters and display
  // names are never accepted here.
  const presentContactIds = new Set<string>([
    ...(currentAuthor !== undefined ? [currentAuthor.subject.contactId] : []),
    ...explicitSelection.subjects.map(subject => subject.subject.contactId),
    ...(turn.presentContactIds ?? []),
  ]);
  // One list for the whole turn: every selection below is a view of it.
  const claims = await deps.store.listClaims({
    subjects: [
      turn.companionSubject,
      ...(currentAuthor !== undefined ? [currentAuthor.subject] : []),
      ...explicitSelection.subjects.map(({ subject }) => subject),
    ],
    status: 'active',
  });
  const selfClaims = claims.filter(claim => sameSubject(claim.subject, turn.companionSubject));
  const currentAuthorClaims = currentAuthor === undefined
    ? []
    : selectCurrentAuthorClaims({
      claims,
      companionSubject: turn.companionSubject,
      currentAuthor,
    });
  const explicitClaimsBySubject = explicitSelection.subjects.map(subject => ({
    subject,
    claims: selectCurrentAuthorClaims({
      claims,
      companionSubject: turn.companionSubject,
      currentAuthor: subject,
    }),
  }));
  // N-ary group claims (o61vb.15). Selected by canonical participant identity,
  // never by room membership: a group fact is a candidate only when someone
  // this turn can prove is present is one of its bound participants, and the
  // presence gate below still demands the whole set.
  const groupClaims = selfClaims.filter(claim => (
    claim.participants?.some(
      subject => subject.kind === 'contact' && presentContactIds.has(subject.contactId),
    )
  ));

  const candidates: ProjectionCandidate[] = [
    ...groupClaims.flatMap(claim => {
      const presentation = presentBiographicalClaim(claim, 'group-context');
      return presentation === undefined
        ? []
        : [{
          claim,
          presentation: projectionPresentation(presentation),
          audienceRole: 'group-context' as const,
          ...(currentAuthor === undefined ? {} : { trustLevel: currentAuthor.trustLevel }),
        }];
    }),
    ...selfClaims.flatMap(claim => {
      const presentation = presentBiographicalClaim(claim, 'companion-self', now);
      return presentation === undefined
        ? []
        : [{
          claim,
          presentation: projectionPresentation(presentation),
          audienceRole: 'companion-self' as const,
          ...(currentAuthor === undefined ? {} : { trustLevel: currentAuthor.trustLevel }),
        }];
    }),
    ...currentAuthorClaims.flatMap(claim => {
      const presentation = presentBiographicalClaim(claim, 'current-author');
      return presentation === undefined
        ? []
        : [{
          claim,
          presentation: projectionPresentation(presentation),
          audienceRole: 'current-author' as const,
          ...(currentAuthor === undefined ? {} : { trustLevel: currentAuthor.trustLevel }),
        }];
    }),
    ...explicitClaimsBySubject.flatMap(({ subject, claims }) => claims.flatMap(claim => {
      const presentation = presentExplicitSubjectClaim(claim, subject.subject);
      return presentation === undefined
        ? []
        : [{
          claim,
          presentation,
          audienceRole: 'explicit-subject' as const,
          trustLevel: subject.trustLevel,
          currentParticipation: subject.currentParticipation,
        }];
    })),
  ];

  const admitted: AdmittedClaim[] = [];
  const withheld: BiographicalWithheldEntry[] = explicitSelection.withheld.map(entry => ({
    ...entry,
  }));
  // One claim may be selected through both current-author and explicit
  // addressing. Its first, more direct eligibility path owns the projection.
  const consideredClaimIds = new Set<string>();
  const considered = candidates.filter(({ claim }) => {
    if (consideredClaimIds.has(claim.id)) return false;
    consideredClaimIds.add(claim.id);
    return true;
  });
  // Read-time source revalidation. Missing source data fails closed.
  const revalidations = await deps.revalidator.revalidate(
    considered.map(({ claim }) => claim.sources),
    now,
  );
  const grantsByClaimDigest = Map.groupBy(
    await deps.store.listGrants(considered.flatMap(({ claim }, index) => (
      revalidations[index]?.status === 'valid' ? [claim.claimDigest] : []
    ))),
    grant => grant.claimDigest,
  );
  // Broken claims are queued together after the loop; each keeps the place of
  // its withheld entry, which reports what became of its request.
  const rebuilds: (BiographicalRebuildEnqueueInput & { readonly withheldIndex: number })[] = [];

  for (const [index, candidate] of considered.entries()) {
    const { claim } = candidate;
    const revalidation = revalidations[index];
    if (revalidation === undefined) {
      throw new Error('biographical source revalidation left a claim unanswered');
    }
    if (revalidation.status === 'invalid') {
      rebuilds.push({
        claim,
        reason: revalidation.reason,
        sourceRef: revalidation.sourceRef,
        withheldIndex: withheld.length,
      });
      withheld.push({
        claimId: claim.id,
        reason: 'source-invalid',
        detail: 'a source lifecycle check failed closed',
        sourceLifecycleReason: revalidation.reason,
        sourceRef: revalidation.sourceRef,
        rebuildReason: revalidation.reason,
      });
      continue;
    }
    const currentSources = revalidation.currentSources;

    // Recompute the source-set digest and automatic sensitivity from CURRENT
    // sources. A drifted source set yields a different digest, so a publication
    // grant bound to the prior source-set digest no longer matches and the
    // claim reverts to its automatic sensitivity.
    const currentSourceSetDigest = computeSourceSetDigest(currentSources);
    const drifted = currentSourceSetDigest !== claim.sourceSetDigest;
    const { sensitivity: automaticSensitivity } = computeAutomaticSensitivity({
      kind: claim.kind,
      proposedSensitivity: claim.proposedSensitivity,
      sources: currentSources,
      now,
    });
    const grants = grantsByClaimDigest.get(claim.claimDigest) ?? [];
    const { effectiveSensitivity, appliedGrant } = applyLoweringGrant({
      claimDigest: claim.claimDigest,
      sourceSetDigest: currentSourceSetDigest,
      automaticSensitivity,
      grants,
      now,
    });
    if (drifted && appliedGrant === undefined) {
      const priorAutomatic = computeAutomaticSensitivity({
        kind: claim.kind,
        proposedSensitivity: claim.proposedSensitivity,
        sources: claim.sources,
        now,
      }).sensitivity;
      const sensitivityReason: BiographicalSourceLifecycleReason | undefined =
        sensitivityOrd(automaticSensitivity) > sensitivityOrd(priorAutomatic)
          ? 'sensitivity-increased'
          : sensitivityOrd(automaticSensitivity) < sensitivityOrd(priorAutomatic)
            ? 'sensitivity-decreased'
            : undefined;
      const rebuildReason = sensitivityReason ?? 'source-set-drift';
      rebuilds.push({
        claim,
        reason: rebuildReason,
        currentSourceSetDigest,
        withheldIndex: withheld.length,
      });
      withheld.push({
        claimId: claim.id,
        reason: 'source-drift',
        detail: sensitivityReason === 'sensitivity-increased'
          ? 'source sensitivity increased and tightened access immediately'
          : sensitivityReason === 'sensitivity-decreased'
            ? 'source sensitivity decreased but access remains restricted pending audited rebuild'
            : 'source-set digest drifted and exact grants no longer apply',
        ...(sensitivityReason !== undefined ? { sourceLifecycleReason: sensitivityReason } : {}),
        rebuildReason,
      });
      continue;
    }

    // ── Reviewed portability (o61vb.15) ──
    //
    // Applied after revalidation and drift so a drifted claim still reports the
    // drift reason, and before the destination gate so scope narrows the
    // audience rather than pretending to widen it: a portable claim still has
    // to clear sensitivity, trust, ContextEnvelope and CogSec exactly as before.
    // An `origin_only` claim is permitted inside its own origin room (when every
    // live source originates in `destinationChannelId`), and withheld everywhere
    // else.
    const allSourcesInOriginRoom = currentSources.length > 0
      && currentSources.every(source => (
        source.sourceChannelId !== undefined
        && (source.sourceChannelId === destinationChannelId
          || isOwnSession(turn.ownConversation, source.sourceChannelId))
      ));
    if (claim.portabilityScope === 'origin_only' && !allSourcesInOriginRoom) {
      withheld.push({
        claimId: claim.id,
        reason: 'portability-origin-only',
        detail: 'no reviewer made this claim portable beyond its origin room',
      });
      continue;
    }
    // Portability never carries a human DM into a companion DM; only a
    // publication choice for this exact claim does (psfn-framework-2dkv1).
    if (
      appliedGrant?.grantedSensitivity !== 'public'
      && currentSources.some(source => (
        isWithheldFromCompanionDm(audienceChannelId, { channelId: source.sourceChannelId })
      ))
    ) {
      withheld.push({
        claimId: claim.id,
        reason: 'destination-disallowed',
        detail: 'a source may be a private human DM, which never reaches a companion DM',
      });
      continue;
    }
    if (effectiveSensitivity !== 'public' && effectiveSensitivity !== 'personal') {
      withheld.push({
        claimId: claim.id,
        reason: 'portability-sensitivity',
        detail: `effective sensitivity ${effectiveSensitivity} is never portable`,
      });
      continue;
    }
    if (claim.portabilityScope === 'subject_present') {
      const presence = subjectPresence(claim, candidate, presentContactIds);
      if (presence !== undefined) {
        withheld.push({ claimId: claim.id, ...presence });
        continue;
      }
    }

    const originChannelId = currentSources[0]?.sourceChannelId;
    const eligible = effectiveEligibleInDestination(
      effectiveSensitivity,
      destination,
      originChannelId,
      destinationChannelId,
    );

    if (!eligible) {
      withheld.push(
        withholdReasonFor(
          claim,
          candidate.audienceRole,
          grants,
          effectiveSensitivity,
          automaticSensitivity,
          nowMs,
        ),
      );
      continue;
    }

    if (
      candidate.audienceRole === 'explicit-subject'
      && effectiveSensitivity !== 'public'
      && candidate.currentParticipation?.status !== 'authoritative'
    ) {
      withheld.push({
        claimId: claim.id,
        reason: 'participation-unproven',
        detail: 'a non-public explicit-subject claim requires authoritative current participation proof',
      });
      continue;
    }

    if (candidate.trustLevel !== undefined) {
      const policy = evaluateMemoryPolicy({
        trustLevel: candidate.trustLevel,
        channelPrivacy: turn.conversationScope.envelope.channelPrivacy,
        broadcast: turn.conversationScope.envelope.broadcast,
        memorySensitivity: effectiveSensitivity,
      });
      if (policy.decision !== 'allow') {
        withheld.push({
          claimId: claim.id,
          reason: 'destination-disallowed',
          detail: `subject trust or context envelope denied this claim: ${policy.reason}`,
        });
        continue;
      }
    }

    // Atomic admit: a claim in the prompt section has a matching disclosure
    // contribution on the same result, and vice versa.
    admitted.push({
      claim,
      presentation: candidate.presentation,
      effectiveSensitivity,
      ...(appliedGrant !== undefined ? { appliedGrantId: appliedGrant.id } : {}),
      ...(candidate.audienceRole === 'explicit-subject'
        && effectiveSensitivity !== 'public'
        && candidate.currentParticipation?.status === 'authoritative'
        ? { participationProofRef: candidate.currentParticipation.proofRef }
        : {}),
    });
  }

  const enqueued = await deps.store.enqueueRebuilds(rebuilds, {
    maxPending: deps.rebuildQueueMaxPending,
    now,
  });
  for (const [index, { withheldIndex }] of rebuilds.entries()) {
    const entry = withheld[withheldIndex];
    if (entry) withheld[withheldIndex] = { ...entry, rebuildStatus: enqueued[index]?.status };
  }

  // Deterministic order, then optional prompt-economy trimming.
  admitted.sort((left, right) =>
    compareProjectionPresentations(left.presentation, right.presentation));
  const { admitted: budgeted, trimmed } = applyTokenBudget(admitted, turn);

  for (const entry of trimmed) {
    withheld.push({
      claimId: entry.claim.id,
      reason: 'token-budget-exhausted',
      detail: 'omitted as the lowest-priority claim after the prompt token budget was reached',
    });
  }

  const promptSection = renderProjectionPresentations(
    budgeted.map(entry => entry.presentation),
  );
  const disclosureSources = budgeted.map(entry =>
    claimDisclosureContribution(entry, destination),
  );

  return {
    promptSection,
    disclosureSources,
    admittedClaimIds: budgeted.map(entry => entry.claim.id),
    withheld,
  };
}

/**
 * Whether a `subject_present` claim's bound people are actually part of this
 * turn, or the reason it is withheld.
 *
 * A dyad renders only while the bound contact is the current author or was
 * explicitly addressed. A group claim needs its *exact* participant set present
 * — a partial set would let a fact about four people surface in front of two,
 * which is precisely the collapse the n-ary shape exists to prevent.
 */
function subjectPresence(
  claim: BiographicalClaim,
  candidate: ProjectionCandidate,
  presentContactIds: ReadonlySet<string>,
): Pick<BiographicalWithheldEntry, 'reason' | 'detail'> | undefined {
  const participants = claim.participants;
  if (participants !== undefined) {
    const missing = participants.filter(
      subject => subject.kind !== 'contact' || !presentContactIds.has(subject.contactId),
    );
    return missing.length === 0
      ? undefined
      : {
        reason: 'group-participants-unverified',
        detail: `${missing.length} of ${participants.length} bound participants are not part of this turn`,
      };
  }
  const bound = [claim.subject, claim.relatedSubject].flatMap(
    subject => (subject?.kind === 'contact' ? [subject] : []),
  );
  if (bound.length === 0) {
    // subject_present with no bound contact cannot be satisfied by anyone.
    return { reason: 'subject-not-present', detail: 'this claim binds no canonical contact' };
  }
  const present = bound.every(subject => presentContactIds.has(subject.contactId));
  if (present) return undefined;
  return {
    reason: 'subject-not-present',
    detail: candidate.audienceRole === 'companion-self'
      ? 'the bound person is not the current author and was not explicitly addressed'
      : 'this claim binds a person who is not part of the current turn',
  };
}

function withholdReasonFor(
  claim: BiographicalClaim,
  audienceRole: ProjectionCandidate['audienceRole'],
  grants: readonly BiographicalSensitivityGrant[],
  effective: SensitivityLevel,
  automatic: SensitivityLevel,
  nowMs: number,
): BiographicalWithheldEntry {
  if (!hasActivePublicationGrant(grants, nowMs)) {
    return {
      claimId: claim.id,
      reason: 'no-publication-choice',
      detail: audienceRole === 'companion-self'
        ? 'the companion has not recorded an exact publication choice lowering this nickname to public'
        : 'the claim subject has not recorded an exact publication choice lowering this claim to public',
    };
  }
  return {
    claimId: claim.id,
    reason: 'destination-disallowed',
    detail: `effective sensitivity ${effective} (automatic ${automatic}) is not admissible in this destination`,
  };
}

function applyTokenBudget(
  admitted: readonly AdmittedClaim[],
  turn: TurnBiographicalContext,
): { admitted: AdmittedClaim[]; trimmed: AdmittedClaim[] } {
  if (turn.tokenBudget === undefined || turn.estimateTokens === undefined) {
    return { admitted: [...admitted], trimmed: [] };
  }
  const budget = Number.isFinite(turn.tokenBudget) && turn.tokenBudget >= 0
    ? turn.tokenBudget
    : 0;
  const estimate = turn.estimateTokens;
  let running = 0;
  const kept: AdmittedClaim[] = [];
  const trimmed: AdmittedClaim[] = [];
  const admittedSections = new Set<string>();
  let budgetExceeded = false;
  for (const entry of admitted) {
    if (budgetExceeded) {
      trimmed.push(entry);
      continue;
    }
    const headerCost = admittedSections.has(entry.presentation.sectionKey)
      ? 0
      : estimate(`${entry.presentation.header}\n`);
    const marginal = headerCost + estimate(`${entry.presentation.line}\n`);
    if (running + marginal > budget) {
      budgetExceeded = true;
      trimmed.push(entry);
      continue;
    }
    running += marginal;
    admittedSections.add(entry.presentation.sectionKey);
    kept.push(entry);
  }
  return { admitted: kept, trimmed };
}

/**
 * Build the CogSec disclosure contribution for one admitted claim. The
 * contribution carries the claim's effective sensitivity, the destination it
 * projects into, and provenance refs for the claim, the applied publication
 * grant, and every source — never the source bodies.
 */
function claimDisclosureContribution(
  entry: AdmittedClaim,
  destination: BiographicalDestination,
): DisclosureSourceContribution {
  const claim = entry.claim;
  const constraint = destinationConstraint(destination);
  const provenanceRefs: string[] = [`biographical-claim:${claim.id}`];
  if (entry.appliedGrantId !== undefined) {
    provenanceRefs.push(`biographical-grant:${entry.appliedGrantId}`);
  }
  if (entry.participationProofRef !== undefined) {
    provenanceRefs.push(`biographical-participation:${entry.participationProofRef}`);
  }
  for (const source of claim.sources) {
    provenanceRefs.push(source.ref);
  }
  return {
    ref: `biographical:${claim.id}`,
    sensitivity: entry.effectiveSensitivity,
    permittedDestinations: constraint === null ? [] : [constraint],
    provenanceRefs,
    classified: true,
  };
}
