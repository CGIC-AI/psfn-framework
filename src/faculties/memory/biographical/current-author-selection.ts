import type { ConversationScope } from '../../../core/session/conversation-scope.js';
import type { TrustLevel } from '../../../system/trust/types.js';
import type {
  BiographicalClaim,
  BiographicalSubjectRef,
} from './types.js';

export type CurrentAuthorResolution =
  | {
    readonly status: 'verified';
    readonly subject: BiographicalSubjectRef;
    readonly trustLevel: TrustLevel;
  }
  | { readonly status: 'missing' | 'ambiguous' };

export interface VerifiedCurrentAuthor {
  readonly subject: Extract<BiographicalSubjectRef, { kind: 'contact' }>;
  readonly trustLevel: TrustLevel;
}

export function sameSubject(left: BiographicalSubjectRef, right: BiographicalSubjectRef): boolean {
  if (left.kind !== right.kind || left.subjectVersion !== right.subjectVersion) return false;
  return left.kind === 'companion'
    ? right.kind === 'companion' && left.companionId === right.companionId
    : right.kind === 'contact' && left.contactId === right.contactId;
}

/**
 * Resolve the only contact eligible for this tracer. A room roster and recent
 * speakers are deliberately absent from the decision: only the ingress-bound,
 * verified author may select contact claims in a group turn.
 */
export function resolveVerifiedCurrentAuthor(input: {
  readonly conversationScope: ConversationScope;
  readonly currentAuthor?: CurrentAuthorResolution;
}): VerifiedCurrentAuthor | undefined {
  if (input.currentAuthor?.status !== 'verified') return undefined;
  if (input.currentAuthor.subject.kind !== 'contact') return undefined;
  if (input.conversationScope.kind === 'dm'
    && input.currentAuthor.subject.contactId !== input.conversationScope.contact.contactId) {
    return undefined;
  }
  return {
    subject: input.currentAuthor.subject,
    trustLevel: input.currentAuthor.trustLevel,
  };
}

/**
 * Select those of the turn's active claims whose exact subject pair contains
 * the verified current author and companion. Claim kinds are intentionally not
 * interpreted here; the rendering registry owns that closed vocabulary. This
 * keeps reply/mention subject eligibility and future stable kinds independent
 * of each other.
 */
export function selectCurrentAuthorClaims(input: {
  readonly claims: readonly BiographicalClaim[];
  readonly companionSubject: BiographicalSubjectRef;
  readonly currentAuthor: VerifiedCurrentAuthor;
}): BiographicalClaim[] {
  const { claims, companionSubject, currentAuthor } = input;
  const directToCompanion = claims.filter(claim =>
    sameSubject(claim.subject, currentAuthor.subject)
    && (claim.relatedSubject === undefined
      || sameSubject(claim.relatedSubject, companionSubject)));
  const attributedToAuthor = claims.filter(claim =>
    sameSubject(claim.subject, companionSubject)
    && claim.relatedSubject !== undefined
    && sameSubject(claim.relatedSubject, currentAuthor.subject));
  return [...directToCompanion, ...attributedToAuthor];
}
