import {
  FLEET_AUTH_ACTIONS,
  findFleetAuthAccountRosterEntry,
  type FleetAuthAccountRosterEntry,
  type FleetAuthAction,
  type FleetAuthConfig,
  type FleetAuthRole,
} from '../../system/config/fleet-auth-config.js';
import { hasExactKeys, isRecord, isRfc4122Uuid } from '../../shared/utils/types.js';
import { fleetAuthRoleAllowsAction } from '../fleet-auth/role-action-policy.js';
import type { RequestCapabilityAuthContext } from '../fleet-auth/request-capability.js';

export type FleetAuthorizationDenialReason =
  | 'malformed_request'
  | 'unknown_action'
  | 'unknown_companion'
  | 'wrong_audience'
  | 'session_absent'
  | 'session_ambiguous'
  | 'session_revoked'
  | 'session_replaced'
  | 'session_expired'
  | 'session_authn_stale'
  | 'session_authz_stale'
  | 'session_epoch_stale'
  | 'principal_not_active'
  | 'principal_not_live'
  | 'principal_merged'
  | 'principal_tombstoned'
  | 'authority_generation_stale'
  | 'provider_subject_absent'
  | 'provider_subject_ambiguous'
  | 'provider_subject_not_active'
  | 'provider_subject_not_live'
  | 'provider_subject_tombstoned'
  | 'contact_authority_fenced'
  | 'companion_absent'
  | 'companion_ambiguous'
  | 'companion_not_active'
  | 'companion_not_live'
  | 'companion_tombstoned'
  | 'binding_absent'
  | 'binding_ambiguous'
  | 'binding_not_active'
  | 'binding_not_live'
  | 'binding_tombstoned'
  | 'binding_version_stale'
  | 'role_absent'
  | 'role_ambiguous'
  | 'role_not_active'
  | 'role_not_live'
  | 'role_tombstoned'
  | 'grant_version_stale'
  | 'policy_version_stale'
  | 'role_action_denied'
  | 'evidence_absent'
  | 'evidence_misbound'
  | 'evidence_not_positive'
  | 'evidence_stale'
  | 'authorization_store_error';

export interface FleetAuthorizationRequest {
  sessionToken: string;
  audience: 'fleet';
  companionId: string;
  action: FleetAuthAction;
  discordEvidence?: { evidenceId: string };
  correlationId?: string;
  /**
   * Set by a connection that asks, again and again, whether its admission still
   * holds: the audit event of that admission. A yes is then part of that event
   * and adds no audit row. A no is recorded like any other.
   */
  confirmsEventId?: string;
}

export type FleetAuthorizationRequestParseResult =
  | { ok: true; request: FleetAuthorizationRequest }
  | {
      ok: false;
      reasonCode: FleetAuthorizationDenialReason;
      audit: {
        action?: FleetAuthAction;
        companionId?: string;
        correlationId?: string;
        evidenceRequested: boolean;
      };
    };

export interface FleetAuthorizationSnapshot {
  authority: {
    authorityGeneration: number;
    globalAuthEpoch: number;
  };
  sessions: Array<{
    recordId: string;
    principalId: string;
    provider: 'discord' | null;
    providerSubjectId: string | null;
    audience: string;
    assurance: 'oauth' | 'escalated' | 'break_glass';
    authnVersion: number;
    authzVersion: number;
    bindingVersion: number;
    grantVersion: number;
    policyVersion: number;
    globalAuthEpoch: number;
    idleExpiresAt: Date;
    absoluteExpiresAt: Date;
    replacedBy: string | null;
    revokedAt: Date | null;
    principal: {
      status: 'pending' | 'active' | 'suspended' | 'revoked' | 'quarantined';
      authnVersion: number;
      authzVersion: number;
      bindingVersion: number;
      grantVersion: number;
      policyVersion: number;
      authorityGeneration: number;
      restoreState: 'live' | 'quarantined';
      mergedIntoPrincipalId: string | null;
      tombstoned: boolean;
    };
  }>;
  providerSubjects: Array<{
    provider: 'discord';
    subjectId: string;
    state: 'pending' | 'active' | 'suspended' | 'revoked' | 'quarantined';
    authorityGeneration: number;
    restoreState: 'live' | 'quarantined';
    tombstoned: boolean;
    contactAuthorityFenced?: boolean;
  }>;
  companions: Array<{
    companionId: string;
    lifecycle: 'active' | 'removed' | 'quarantined';
    version: number;
    authorityGeneration: number;
    restoreState: 'live' | 'quarantined';
    hasAuthorityLineage: boolean;
    lineageFloorCurrent: boolean;
    tombstoned: boolean;
  }>;
  bindings: Array<{
    bindingId: string;
    companionId: string;
    contactId: string;
    state: 'pending' | 'active' | 'conflict' | 'suspended' | 'revoked' | 'quarantined';
    version: number;
    authorityGeneration: number;
    restoreState: 'live' | 'quarantined';
    tombstoned: boolean;
    contactAuthorityFenced?: boolean;
  }>;
  grants: Array<{
    grantId: string;
    companionId: string;
    role: FleetAuthRole;
    lifecycle: 'pending' | 'active' | 'suspended' | 'revoked' | 'quarantined';
    version: number;
    authorityGeneration: number;
    restoreState: 'live' | 'quarantined';
    tombstoned: boolean;
  }>;
  evidence?: {
    evidenceId: string;
    principalId: string;
    providerSubjectId: string;
    companionId: string;
    guildId: string;
    channelId: string | null;
    threadId: string | null;
    inputDigest: string;
    configDigest: string;
    mappingConfigVersion: number;
    globalAuthEpoch: number;
    psfnEvidenceResult: boolean;
    discordPermissionResult: boolean;
    memberSpecificDenyVeto: boolean;
    decisionReason: string | null;
    lifecycleState: 'active' | 'revoked';
    lifecycleGlobalAuthEpoch: number;
    expiresAt: Date;
    integrityValid: boolean;
    configCurrent: boolean;
  };
}

export interface FleetAuthorizationFacts {
  principalId: string;
  providerSubjectId: string;
  companionId: string;
  contact: {
    bindingId: string;
    contactId: string;
    bindingVersion: number;
  };
  operator: {
    grantId: string;
    role: FleetAuthRole;
    grantVersion: number;
  };
  session: {
    recordId: string;
    audience: 'fleet';
    assurance: 'oauth' | 'escalated' | 'break_glass';
    authnVersion: number;
    authzVersion: number;
    bindingVersion: number;
    grantVersion: number;
    policyVersion: number;
    provider: 'discord' | 'admin_token' | 'testing_harness';
    providerSubjectId: string;
  };
  authority: {
    authorityGeneration: number;
    globalAuthEpoch: number;
  };
  discordEvidence?: Omit<NonNullable<FleetAuthorizationSnapshot['evidence']>,
    'principalId' | 'providerSubjectId' | 'companionId' | 'psfnEvidenceResult'
    | 'discordPermissionResult' | 'memberSpecificDenyVeto' | 'decisionReason'
    | 'lifecycleState' | 'lifecycleGlobalAuthEpoch' | 'integrityValid' | 'configCurrent'>;
}

export type FleetAuthorizationEvaluation =
  | { decision: 'allow'; facts: FleetAuthorizationFacts }
  | { decision: 'deny'; reasonCode: FleetAuthorizationDenialReason };

export interface FleetAuthorizationContext {
  readonly principalId: string;
  readonly providerSubject: Readonly<{
    provider: 'discord' | 'admin_token' | 'testing_harness';
    subjectId: string;
  }>;
  readonly companionId: string;
  readonly contact: Readonly<{
    bindingId: string;
    contactId: string;
    bindingVersion: number;
  }>;
  readonly operator: Readonly<{
    grantId: string;
    role: FleetAuthRole;
    grantVersion: number;
  }>;
  readonly session: Readonly<FleetAuthorizationFacts['session']>;
  readonly authorization: Readonly<{
    action: FleetAuthAction;
    decision: 'allow';
  }>;
  readonly authority: Readonly<FleetAuthorizationFacts['authority']>;
  readonly discordEvidence?: Readonly<{
    evidenceId: string;
    guildId: string;
    channelId: string | null;
    threadId: string | null;
    inputDigest: string;
    configDigest: string;
    mappingConfigVersion: number;
    globalAuthEpoch: number;
    expiresAt: string;
  }>;
  readonly provenance: Readonly<{
    source: 'gateway_fleet_authorization_snapshot' | 'gateway_admin_token' | 'gateway_testing_harness';
    authorizationEventId: string;
    resolvedAt: string;
    correlationId?: string;
  }>;
}

export type FleetAuthorizationStoreDecision =
  | { decision: 'allow'; context: FleetAuthorizationContext }
  | { decision: 'deny'; reasonCode: FleetAuthorizationDenialReason };

export interface FleetAuthorizationContextStore {
  resolve(request: FleetAuthorizationRequest): Promise<FleetAuthorizationStoreDecision>;
  recordRequestDenial(input: Extract<FleetAuthorizationRequestParseResult, { ok: false }>): Promise<void>;
}

export class FleetAuthorizationDeniedError extends Error {
  readonly status = 403;

  constructor(readonly code: FleetAuthorizationDenialReason) {
    super('Fleet authorization context was denied');
    this.name = 'FleetAuthorizationDeniedError';
  }
}

export class GatewayFleetAuthorizationContextResolver {
  private readonly knownCompanionIds: ReadonlySet<string>;

  constructor(
    private readonly store: FleetAuthorizationContextStore,
    knownCompanionIds: readonly string[],
  ) {
    if (knownCompanionIds.length === 0 || knownCompanionIds.some(id => !isRfc4122Uuid(id))) {
      throw new Error('Fleet authorization context resolver requires known RFC-4122 companion IDs');
    }
    this.knownCompanionIds = new Set(knownCompanionIds);
    if (this.knownCompanionIds.size !== knownCompanionIds.length) {
      throw new Error('Fleet authorization context resolver companion IDs must be unique');
    }
  }

  async resolve(input: unknown): Promise<FleetAuthorizationContext> {
    const parsed = parseFleetAuthorizationRequest(input, this.knownCompanionIds);
    if (parsed.ok === false) {
      await this.store.recordRequestDenial(parsed);
      throw new FleetAuthorizationDeniedError(parsed.reasonCode);
    }
    const decision = await this.store.resolve(parsed.request);
    if (decision.decision === 'deny') {
      throw new FleetAuthorizationDeniedError(decision.reasonCode);
    }
    return decision.context;
  }
}

function isSafeCorrelationId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length >= 1
    && value.length <= 128
    && !/[\u0000-\u001f\u007f]/u.test(value);
}

export function parseFleetAuthorizationRequest(
  input: unknown,
  knownCompanionIds: ReadonlySet<string>,
): FleetAuthorizationRequestParseResult {
  const knownActions = new Set<string>(FLEET_AUTH_ACTIONS);
  const candidateAction = isRecord(input) && typeof input.action === 'string'
    && knownActions.has(input.action) ? input.action as FleetAuthAction : undefined;
  const candidateCompanionId = isRecord(input) && isRfc4122Uuid(input.companionId)
    && knownCompanionIds.has(input.companionId)
    ? input.companionId : undefined;
  const candidateCorrelationId = isRecord(input) && isSafeCorrelationId(input.correlationId)
    ? input.correlationId : undefined;
  const audit = {
    ...(candidateAction ? { action: candidateAction } : {}),
    ...(candidateCompanionId ? { companionId: candidateCompanionId } : {}),
    ...(candidateCorrelationId ? { correlationId: candidateCorrelationId } : {}),
    evidenceRequested: isRecord(input) && input.discordEvidence !== undefined,
  };
  if (!isRecord(input)
    || !hasExactKeys(
      input,
      ['sessionToken', 'audience', 'companionId', 'action',
        ...(input.discordEvidence === undefined ? [] : ['discordEvidence']),
        ...(input.correlationId === undefined ? [] : ['correlationId']),
        ...(input.confirmsEventId === undefined ? [] : ['confirmsEventId'])],
    )
    || typeof input.sessionToken !== 'string'
    || !/^[A-Za-z0-9_-]{43}$/u.test(input.sessionToken)
    || !isRfc4122Uuid(input.companionId)
    || (input.correlationId !== undefined && !isSafeCorrelationId(input.correlationId))
    || (input.confirmsEventId !== undefined && !isRfc4122Uuid(input.confirmsEventId))) {
    return { ok: false, reasonCode: 'malformed_request', audit };
  }
  if (input.audience !== 'fleet') {
    return { ok: false, reasonCode: 'wrong_audience', audit };
  }
  if (typeof input.action !== 'string' || !knownActions.has(input.action)) {
    return { ok: false, reasonCode: 'unknown_action', audit };
  }
  if (!knownCompanionIds.has(input.companionId)) {
    return { ok: false, reasonCode: 'unknown_companion', audit };
  }
  let discordEvidence: FleetAuthorizationRequest['discordEvidence'];
  if (input.discordEvidence !== undefined) {
    if (!isRecord(input.discordEvidence)
      || !hasExactKeys(input.discordEvidence, ['evidenceId'])
      || !isRfc4122Uuid(input.discordEvidence.evidenceId)) {
      return { ok: false, reasonCode: 'malformed_request', audit };
    }
    discordEvidence = { evidenceId: input.discordEvidence.evidenceId };
  }
  return {
    ok: true,
    request: {
      sessionToken: input.sessionToken,
      audience: 'fleet',
      companionId: input.companionId,
      action: input.action as FleetAuthAction,
      ...(discordEvidence ? { discordEvidence } : {}),
      ...(typeof input.correlationId === 'string' ? { correlationId: input.correlationId } : {}),
      ...(typeof input.confirmsEventId === 'string' ? { confirmsEventId: input.confirmsEventId } : {}),
    },
  };
}

function deny(reasonCode: FleetAuthorizationDenialReason): FleetAuthorizationEvaluation {
  return { decision: 'deny', reasonCode };
}

function denySession(reasonCode: FleetAuthorizationDenialReason): FleetAuthorizationSessionEvaluation {
  return { decision: 'deny', reasonCode };
}

export type FleetAuthorizationSessionEvaluation =
  | {
      decision: 'allow';
      session: FleetAuthorizationSnapshot['sessions'][number];
      subject: FleetAuthorizationSnapshot['providerSubjects'][number];
    }
  | { decision: 'deny'; reasonCode: FleetAuthorizationDenialReason };

/**
 * Evaluate the principal/session/provider portion shared by exact companion
 * authorization and the portal's one-shot fleet batch. Contact-authority
 * fencing is companion-local and is therefore checked by the exact companion
 * evaluator after this shared session decision.
 */
export function evaluateFleetAuthorizationSessionSnapshot(input: {
  snapshot: FleetAuthorizationSnapshot;
  now: Date;
}): FleetAuthorizationSessionEvaluation {
  const { snapshot, now } = input;
  if (snapshot.sessions.length === 0) return denySession('session_absent');
  if (snapshot.sessions.length !== 1) return denySession('session_ambiguous');
  const session = snapshot.sessions[0]!;
  if (session.audience !== 'fleet') return denySession('wrong_audience');
  if (session.revokedAt !== null) return denySession('session_revoked');
  if (session.replacedBy !== null) return denySession('session_replaced');
  if (session.idleExpiresAt.getTime() <= now.getTime()
    || session.absoluteExpiresAt.getTime() <= now.getTime()) return denySession('session_expired');
  if (session.principal.mergedIntoPrincipalId !== null) return denySession('principal_merged');
  if (session.principal.tombstoned) return denySession('principal_tombstoned');
  if (session.principal.status !== 'active') return denySession('principal_not_active');
  if (session.principal.restoreState !== 'live') return denySession('principal_not_live');
  if (session.authnVersion !== session.principal.authnVersion) {
    return denySession('session_authn_stale');
  }
  if (session.authzVersion !== session.principal.authzVersion) {
    return denySession('session_authz_stale');
  }
  if (session.bindingVersion !== session.principal.bindingVersion) {
    return denySession('binding_version_stale');
  }
  if (session.grantVersion !== session.principal.grantVersion) {
    return denySession('grant_version_stale');
  }
  if (session.policyVersion !== session.principal.policyVersion) {
    return denySession('policy_version_stale');
  }
  if (session.globalAuthEpoch !== snapshot.authority.globalAuthEpoch) {
    return denySession('session_epoch_stale');
  }

  const exactSubjects = snapshot.providerSubjects.filter(subject => (
    subject.provider === session.provider && subject.subjectId === session.providerSubjectId
  ));
  if (exactSubjects.length === 0) return denySession('provider_subject_absent');
  if (exactSubjects.length !== 1) return denySession('provider_subject_ambiguous');
  const subject = exactSubjects[0]!;
  if (subject.tombstoned) return denySession('provider_subject_tombstoned');
  if (subject.restoreState !== 'live') return denySession('provider_subject_not_live');
  if (subject.state !== 'active') return denySession('provider_subject_not_active');
  return { decision: 'allow', session, subject };
}

/**
 * Admin-unconditional roster path (operator decision, 2026-07-20).
 *
 * Grants the roster role directly from fleet-auth.json when — and only when —
 * the request rides an AUTHENTICATED fleet browser session (its token digest
 * matched exactly one stored session row minted by the real Discord OAuth
 * flow) that is unrevoked, unreplaced, and unexpired, and the session's
 * token-verified Discord subject exactly matches a roster entry for exactly
 * the requested companion. It deliberately bypasses the principal/provider
 * lifecycle states and the version/generation/epoch consistency gauntlet —
 * those are the layers that repeatedly locked the operator out.
 *
 * It never denies: any non-match returns undefined so non-rostered subjects
 * flow through the unchanged full gauntlet. Discord-evidence-gated requests
 * also fall through — the roster does not vouch for guild evidence.
 */
export function evaluateAccountRosterAuthorization(input: {
  request: FleetAuthorizationRequest;
  snapshot: FleetAuthorizationSnapshot;
  accountRoster: readonly FleetAuthAccountRosterEntry[] | undefined;
  disabledActionsByRole: FleetAuthConfig['rolePolicy']['disabledActionsByRole'];
  now: Date;
}): Extract<FleetAuthorizationEvaluation, { decision: 'allow' }> | undefined {
  const { request, snapshot, accountRoster, now } = input;
  if (!accountRoster || accountRoster.length === 0) return undefined;
  if (request.discordEvidence !== undefined) return undefined;
  if (snapshot.sessions.length !== 1) return undefined;
  const session = snapshot.sessions[0]!;
  if (session.audience !== 'fleet') return undefined;
  if (session.revokedAt !== null) return undefined;
  if (session.replacedBy !== null) return undefined;
  if (session.idleExpiresAt.getTime() <= now.getTime()
    || session.absoluteExpiresAt.getTime() <= now.getTime()) return undefined;
  const entry = findFleetAuthAccountRosterEntry(
    accountRoster,
    session.provider,
    session.providerSubjectId,
    request.companionId,
  );
  if (!entry) return undefined;
  if (!fleetAuthRoleAllowsAction(entry.role, request.action)
    || input.disabledActionsByRole[entry.role].includes(request.action)) {
    return undefined;
  }
  const companionBindings = snapshot.bindings.filter(binding => (
    binding.companionId === request.companionId
  ));
  const activeBindings = companionBindings.filter(binding => (
    binding.state === 'active'
    && binding.restoreState === 'live'
  ));
  let contact: FleetAuthorizationFacts['contact'];
  if (companionBindings.length === 0) {
    if (!entry.contactId) return undefined;
    contact = {
      bindingId: `roster-binding-${entry.companionId}`,
      contactId: entry.contactId,
      bindingVersion: session.bindingVersion,
    };
  } else {
    if (activeBindings.length !== 1) return undefined;
    const binding = activeBindings[0]!;
    if (binding.tombstoned || binding.contactAuthorityFenced) return undefined;
    contact = {
      bindingId: binding.bindingId,
      contactId: binding.contactId,
      bindingVersion: binding.version,
    };
  }
  return {
    decision: 'allow',
    facts: {
      principalId: session.principalId,
      providerSubjectId: entry.providerSubjectId,
      companionId: entry.companionId,
      contact,
      operator: {
        grantId: `roster-grant-${entry.companionId}`,
        role: entry.role,
        grantVersion: session.grantVersion,
      },
      session: {
        recordId: session.recordId,
        audience: 'fleet',
        assurance: session.assurance,
        provider: 'discord',
        providerSubjectId: entry.providerSubjectId,
        authnVersion: session.authnVersion,
        authzVersion: session.authzVersion,
        bindingVersion: session.bindingVersion,
        grantVersion: session.grantVersion,
        policyVersion: session.policyVersion,
      },
      authority: { ...snapshot.authority },
    },
  };
}

export function evaluateFleetAuthorizationSnapshot(input: {
  request: FleetAuthorizationRequest;
  snapshot: FleetAuthorizationSnapshot;
  disabledActionsByRole: FleetAuthConfig['rolePolicy']['disabledActionsByRole'];
  now: Date;
  accountRoster?: readonly FleetAuthAccountRosterEntry[];
}): FleetAuthorizationEvaluation {
  const { request, snapshot, now } = input;
  const rosterEvaluation = evaluateAccountRosterAuthorization({
    request,
    snapshot,
    accountRoster: input.accountRoster,
    disabledActionsByRole: input.disabledActionsByRole,
    now,
  });
  if (rosterEvaluation) return rosterEvaluation;
  const sessionEvaluation = evaluateFleetAuthorizationSessionSnapshot({ snapshot, now });
  if (sessionEvaluation.decision === 'deny') return sessionEvaluation;
  const { session, subject } = sessionEvaluation;
  if (subject.contactAuthorityFenced) return deny('contact_authority_fenced');

  const exactCompanions = snapshot.companions.filter(companion => (
    companion.companionId === request.companionId
  ));
  if (exactCompanions.length === 0) return deny('companion_absent');
  if (exactCompanions.length !== 1) return deny('companion_ambiguous');
  const companion = exactCompanions[0]!;
  if (companion.restoreState !== 'live') return deny('companion_not_live');
  if (companion.lifecycle !== 'active') return deny('companion_not_active');
  if (companion.hasAuthorityLineage && !companion.lineageFloorCurrent) {
    return deny('companion_tombstoned');
  }
  if (companion.tombstoned && !companion.lineageFloorCurrent) {
    return deny('companion_tombstoned');
  }

  const companionBindings = snapshot.bindings.filter(binding => (
    binding.companionId === request.companionId
  ));
  const activeBindings = companionBindings.filter(binding => (
    binding.state === 'active' && binding.restoreState === 'live'
  ));
  if (activeBindings.length === 0) {
    if (companionBindings.length === 0) return deny('binding_absent');
    if (companionBindings.some(binding => binding.restoreState !== 'live')) {
      return deny('binding_not_live');
    }
    return deny('binding_not_active');
  }
  if (activeBindings.length !== 1) return deny('binding_ambiguous');
  const binding = activeBindings[0]!;
  if (binding.tombstoned) return deny('binding_tombstoned');
  if (binding.contactAuthorityFenced) return deny('contact_authority_fenced');

  const companionGrants = snapshot.grants.filter(grant => grant.companionId === request.companionId);
  const activeGrants = companionGrants.filter(grant => (
    grant.lifecycle === 'active' && grant.restoreState === 'live'
  ));
  if (activeGrants.length === 0) {
    if (companionGrants.length === 0) return deny('role_absent');
    if (companionGrants.some(grant => grant.restoreState !== 'live')) return deny('role_not_live');
    return deny('role_not_active');
  }
  if (activeGrants.length !== 1) return deny('role_ambiguous');
  const grant = activeGrants[0]!;
  if (grant.tombstoned) return deny('role_tombstoned');
  if (!fleetAuthRoleAllowsAction(grant.role, request.action)
    || input.disabledActionsByRole[grant.role].includes(request.action)) {
    return deny('role_action_denied');
  }

  const evidence = snapshot.evidence;
  if (request.discordEvidence && !evidence) return deny('evidence_absent');
  if (evidence) {
    if ((request.discordEvidence && evidence.evidenceId !== request.discordEvidence.evidenceId)
      || evidence.principalId !== session.principalId
      || evidence.providerSubjectId !== subject.subjectId
      || evidence.companionId !== request.companionId) return deny('evidence_misbound');
    if (!evidence.psfnEvidenceResult
      || !evidence.discordPermissionResult
      || evidence.memberSpecificDenyVeto
      || evidence.decisionReason !== null
      || !evidence.integrityValid) return deny('evidence_not_positive');
    if (evidence.lifecycleState !== 'active'
      || !evidence.configCurrent
      || evidence.globalAuthEpoch !== snapshot.authority.globalAuthEpoch
      || evidence.lifecycleGlobalAuthEpoch !== snapshot.authority.globalAuthEpoch
      || evidence.expiresAt.getTime() <= now.getTime()) return deny('evidence_stale');
  }

  return {
    decision: 'allow',
    facts: {
      principalId: session.principalId,
      providerSubjectId: subject.subjectId,
      companionId: request.companionId,
      contact: {
        bindingId: binding.bindingId,
        contactId: binding.contactId,
        bindingVersion: binding.version,
      },
      operator: {
        grantId: grant.grantId,
        role: grant.role,
        grantVersion: grant.version,
      },
      session: {
        recordId: session.recordId,
        audience: 'fleet',
        assurance: session.assurance,
        provider: 'discord',
        providerSubjectId: subject.subjectId,
        authnVersion: session.authnVersion,
        authzVersion: session.authzVersion,
        bindingVersion: session.bindingVersion,
        grantVersion: session.grantVersion,
        policyVersion: session.policyVersion,
      },
      authority: { ...snapshot.authority },
      ...(evidence ? {
        discordEvidence: {
          evidenceId: evidence.evidenceId,
          guildId: evidence.guildId,
          channelId: evidence.channelId,
          threadId: evidence.threadId,
          inputDigest: evidence.inputDigest,
          configDigest: evidence.configDigest,
          mappingConfigVersion: evidence.mappingConfigVersion,
          globalAuthEpoch: evidence.globalAuthEpoch,
          expiresAt: evidence.expiresAt,
        },
      } : {}),
    },
  };
}

export function createImmutableFleetAuthorizationContext(input: {
  request: FleetAuthorizationRequest;
  facts: FleetAuthorizationFacts;
  authorizationEventId: string;
  resolvedAt: Date;
  correlationDigest?: string;
  provenanceSource?: FleetAuthorizationContext['provenance']['source'];
}): FleetAuthorizationContext {
  const context: FleetAuthorizationContext = {
    principalId: input.facts.principalId,
    providerSubject: Object.freeze({
      provider: input.facts.session.provider,
      subjectId: input.facts.providerSubjectId,
    }),
    companionId: input.facts.companionId,
    contact: Object.freeze({ ...input.facts.contact }),
    operator: Object.freeze({ ...input.facts.operator }),
    session: Object.freeze({ ...input.facts.session }),
    authorization: Object.freeze({ action: input.request.action, decision: 'allow' }),
    authority: Object.freeze({ ...input.facts.authority }),
    ...(input.facts.discordEvidence
      ? {
          discordEvidence: Object.freeze({
            ...input.facts.discordEvidence,
            expiresAt: input.facts.discordEvidence.expiresAt.toISOString(),
          }),
        }
      : {}),
    provenance: Object.freeze({
      source: input.provenanceSource ?? 'gateway_fleet_authorization_snapshot',
      authorizationEventId: input.authorizationEventId,
      resolvedAt: input.resolvedAt.toISOString(),
      ...(input.correlationDigest ? { correlationId: input.correlationDigest } : {}),
    }),
  };
  return Object.freeze(context);
}

/** Select the exact signed actor projection used by Garden request capabilities. */
export function toRequestCapabilityAuthContext(
  context: FleetAuthorizationContext,
): Omit<RequestCapabilityAuthContext, 'fleetAccessMode'> {
  return Object.freeze({
    principalId: context.principalId,
    provider: context.providerSubject.provider,
    providerSubjectId: context.providerSubject.subjectId,
    companionId: context.companionId,
    contactBindingId: context.contact.bindingId,
    contactId: context.contact.contactId,
    operatorGrantId: context.operator.grantId,
    role: context.operator.role,
    sessionRecordId: context.session.recordId,
    sessionAssurance: context.session.assurance,
    authorizationEventId: context.provenance.authorizationEventId,
    resolvedAt: context.provenance.resolvedAt,
  });
}
