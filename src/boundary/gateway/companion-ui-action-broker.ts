import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { CompanionId } from '../../shared/routing/companion-id.js';
import {
  companionUiThreadChannelId,
  isBrowserSessionAttachmentSnapshot,
  type BrowserSessionAttachmentSnapshot,
} from '../../shared/contracts/browser-session-attachment.js';
import type { HubDeviceAttachmentSnapshot } from '../../shared/contracts/hub-device-ingress.js';
import type { CompanionUiPage } from '../../shared/contracts/runtime.js';
import type {
  SatelliteClientCertIdentity,
  SatelliteTelemetryScope,
} from '../../shared/contracts/satellite-registry.js';
import type { FleetAuthAction, FleetAuthConfig, FleetAuthRole } from '../../system/config/fleet-auth-config.js';
import { fleetAuthRoleAllowsAction } from '../fleet-auth/role-action-policy.js';
import {
  toRequestCapabilityAuthContext,
  type FleetAuthorizationContext,
} from './fleet-authorization-context.js';
import {
  compileCompanionUiAction,
  companionUiShardSelector,
  type CompanionUiPhysicalCapabilityCeiling,
  type CompiledCompanionUiAction,
} from '../fleet-auth/companion-ui-action.js';
import type {
  GatewayRequestCapabilitySigner,
  RequestCapabilityAuthorityVersions,
} from '../fleet-auth/request-capability.js';
import type {
  GatewayChildAssertionExchangeResult,
  GatewayFleetAuthChildAssertionBroker,
} from './fleet-auth-child-assertions.js';

/**
 * What the socket that sent a frame lends to its dispatch. The gateway owns
 * all of it; none of it is parsed from the browser frame.
 */
export interface CompanionUiSocketHooks {
  /** Present for a prompt turn; aborted when this socket interrupts it. */
  readonly signal?: AbortSignal;
  /** Reply-delta sink; present only when the socket negotiated deltas. */
  readonly onReplyDelta?: (text: string) => void;
  /** Stops one of this socket's own turns; false when it is not running that turn. */
  readonly interrupt: (interactionId: string) => boolean;
  /** What this page makes of her answer, as its last `session.ready` confirmed it. Absent behind a Hub. */
  readonly page?: CompanionUiPage;
  /** Names an operator key's socket to the agent; for a fleet human the attachment does. */
  readonly connectionId?: string;
}

/** One frame as its socket hands it on, not yet authorized. */
export interface CompanionUiSocketFrame extends CompanionUiSocketHooks {
  readonly rawBody: Uint8Array;
  readonly companionId: CompanionId;
  readonly physicalCeiling: CompanionUiPhysicalCapabilityCeiling;
}

/** An enrolled device and the authenticated Hub transport that speaks for it. */
export interface CompanionUiHubOrigin {
  readonly attachment: HubDeviceAttachmentSnapshot;
  readonly deviceTransport: Readonly<{
    principal: Readonly<{ id: string; mode: 'api_key'; scope: 'satellite' }>;
    headers: Readonly<Record<string, string | undefined>>;
    clientCert?: SatelliteClientCertIdentity;
  }>;
}

/** A signed-in person's own browser. No device and no transport stands behind it. */
interface CompanionUiBrowserOrigin {
  readonly attachment: BrowserSessionAttachmentSnapshot;
  readonly deviceTransport?: undefined;
}

export type CompanionUiFleetOrigin = CompanionUiHubOrigin | CompanionUiBrowserOrigin;

export type CompanionUiAgentDispatchInput = CompanionUiSocketHooks & CompanionUiFleetOrigin & Readonly<{
  compiled: CompiledCompanionUiAction;
  /** Agent-only assertion. The operator token is deliberately absent. */
  childAssertion: GatewayChildAssertionExchangeResult;
}>;

export interface CompanionUiAgentDispatchPort {
  dispatch(input: CompanionUiAgentDispatchInput): Promise<unknown>;
}

export type CompanionUiActionBrokerInput = CompanionUiSocketFrame & CompanionUiFleetOrigin & Readonly<{
  sessionToken: string;
}>;

export interface CompanionUiBrowserAdmission {
  readonly attachment: BrowserSessionAttachmentSnapshot;
  readonly physicalCeiling: CompanionUiPhysicalCapabilityCeiling;
  /** The audit event that recorded this admission. */
  readonly authorizationEventId: string;
}

export class CompanionUiActionDeniedError extends Error {
  constructor() {
    super('Companion UI action was denied');
    this.name = 'CompanionUiActionDeniedError';
  }
}

function authorityVersions(context: FleetAuthorizationContext): RequestCapabilityAuthorityVersions {
  return Object.freeze({
    authorityGeneration: context.authority.authorityGeneration,
    globalAuthEpoch: context.authority.globalAuthEpoch,
    sessionAuthnVersion: context.session.authnVersion,
    sessionAuthzVersion: context.session.authzVersion,
    bindingVersion: context.session.bindingVersion,
    grantVersion: context.session.grantVersion,
    policyVersion: context.session.policyVersion,
  });
}

/**
 * What a role must be allowed to read before the gateway pushes a scope's
 * events. A push has no frame of its own for the broker to refuse.
 */
const TELEMETRY_SCOPE_ACTION: Readonly<Partial<Record<SatelliteTelemetryScope, FleetAuthAction>>> = Object.freeze({
  status: 'companion.read',
  approvals: 'confirmations.read',
  artifacts: 'artifacts.read',
  tool_activity: 'tool_activity.read',
  emotion: 'companion.read',
});

/** The agent refuses an invalid attachment, so one is never admitted here either. */
function browserSessionAttachment(
  context: FleetAuthorizationContext,
  connectionId: string,
): BrowserSessionAttachmentSnapshot {
  const { contact, operator, providerSubject, session } = context;
  const attachment: unknown = {
    deviceActor: { kind: 'browser_session', sessionRecordId: session.recordId, connectionId },
    actor: {
      kind: 'human',
      principalId: context.principalId,
      companionId: context.companionId,
      providerSubject: { provider: providerSubject.provider, subjectId: providerSubject.subjectId },
      contact: {
        bindingId: contact.bindingId,
        contactId: contact.contactId,
        bindingVersion: contact.bindingVersion,
      },
      operator: { grantId: operator.grantId, role: operator.role, grantVersion: operator.grantVersion },
      session: {
        recordId: session.recordId,
        authorityGeneration: context.authority.authorityGeneration,
        globalAuthEpoch: context.authority.globalAuthEpoch,
      },
    },
    channel: {
      source: 'server',
      id: companionUiThreadChannelId(context.companionId, context.principalId),
      companionId: context.companionId,
    },
  };
  if (!isBrowserSessionAttachmentSnapshot(attachment)) throw new CompanionUiActionDeniedError();
  return attachment;
}

function attachmentIsCurrent(origin: CompanionUiFleetOrigin, context: FleetAuthorizationContext): boolean {
  if (origin.deviceTransport) return exactHumanAttachmentIsCurrent(origin.attachment, context);
  const { attachment } = origin;
  return isDeepStrictEqual(
    attachment,
    browserSessionAttachment(context, attachment.deviceActor.connectionId),
  );
}

function exactHumanAttachmentIsCurrent(
  attachment: HubDeviceAttachmentSnapshot,
  context: FleetAuthorizationContext,
): boolean {
  const actor = attachment.actor;
  return actor.kind === 'human'
    && attachment.channel.companionId === context.companionId
    && attachment.deviceActor.principal.companionId === context.companionId
    && actor.companionId === context.companionId
    && actor.principalId === context.principalId
    && actor.providerSubject.subjectId === context.providerSubject.subjectId
    && actor.contact.bindingId === context.contact.bindingId
    && actor.contact.contactId === context.contact.contactId
    && actor.contact.bindingVersion === context.contact.bindingVersion
    && actor.operator.grantId === context.operator.grantId
    && actor.operator.role === context.operator.role
    && actor.operator.grantVersion === context.operator.grantVersion
    && actor.session.recordId === context.session.recordId
    && actor.session.authorityGeneration === context.authority.authorityGeneration
    && actor.session.globalAuthEpoch === context.authority.globalAuthEpoch;
}

/**
 * Gateway-owned browser action broker. It resolves current human authority for
 * every frame, intersects it with the server-resolved ceiling, signs an
 * operator parent, exchanges that parent for a linked agent-only child, and
 * dispatches only the child plus separate human/device provenance.
 */
export class GatewayCompanionUiActionBroker {
  constructor(private readonly options: {
    resolveAuthorizationContext(input: unknown): Promise<FleetAuthorizationContext>;
    disabledActionsByRole: FleetAuthConfig['rolePolicy']['disabledActionsByRole'];
    signer: GatewayRequestCapabilitySigner;
    childAssertions: GatewayFleetAuthChildAssertionBroker;
    dispatch: CompanionUiAgentDispatchPort;
    approvalOwner: Readonly<{ ownerOf(id: string): string | undefined }>;
    shardDeployment?: Readonly<{
      ownerOfLiveShard(shardId: string, parentCompanionId: CompanionId): Promise<string | undefined>;
    }>;
  }) {}

  /**
   * Who a browser that reached the gateway by itself speaks for, and the part
   * of `physicalCeiling` their role may use. The socket calls this again, with
   * the event of its admission, to learn that nothing changed; `execute` checks
   * on its own for every frame.
   */
  async admitBrowserSession(input: Readonly<{
    sessionToken: string;
    companionId: CompanionId;
    connectionId: string;
    physicalCeiling: CompanionUiPhysicalCapabilityCeiling;
    confirmsEventId?: string;
  }>): Promise<CompanionUiBrowserAdmission> {
    const context = await this.options.resolveAuthorizationContext({
      sessionToken: input.sessionToken,
      audience: 'fleet',
      companionId: input.companionId,
      action: 'companion.read',
      correlationId: input.connectionId,
      ...(input.confirmsEventId ? { confirmsEventId: input.confirmsEventId } : {}),
    });
    if (context.companionId !== input.companionId) throw new CompanionUiActionDeniedError();
    return Object.freeze({
      authorizationEventId: context.provenance.authorizationEventId,
      attachment: browserSessionAttachment(context, input.connectionId),
      physicalCeiling: Object.freeze({
        capabilities: input.physicalCeiling.capabilities,
        telemetryScopes: Object.freeze(input.physicalCeiling.telemetryScopes.filter(
          scope => this.roleMayRead(context.operator.role, scope),
        )),
      }),
    });
  }

  private roleMayRead(role: FleetAuthRole, scope: SatelliteTelemetryScope): boolean {
    const action = TELEMETRY_SCOPE_ACTION[scope];
    return action !== undefined
      && fleetAuthRoleAllowsAction(role, action)
      && !this.options.disabledActionsByRole[role].includes(action);
  }

  async execute(input: CompanionUiActionBrokerInput): Promise<unknown> {
    const compiled = compileCompanionUiAction(
      input.rawBody,
      input.companionId,
      input.physicalCeiling,
    );
    const context = await this.options.resolveAuthorizationContext({
      sessionToken: input.sessionToken,
      audience: 'fleet',
      companionId: input.companionId,
      action: compiled.frame.action,
      correlationId: compiled.frame.requestId,
    });
    if (!attachmentIsCurrent(input, context)) throw new CompanionUiActionDeniedError();
    if (compiled.frame.resource === 'confirmations.resolve' && context.operator.role === 'guest') {
      throw new CompanionUiActionDeniedError();
    }
    if (compiled.frame.resource === 'confirmations.resolve') {
      const body = compiled.frame.body as Readonly<{ id: string }>;
      if (this.options.approvalOwner.ownerOf(body.id) !== context.companionId) {
        throw new CompanionUiActionDeniedError();
      }
    }
    const shardId = companionUiShardSelector(compiled.frame);
    if (shardId) {
      const storedOwner = await this.options.shardDeployment?.ownerOfLiveShard(
        shardId,
        input.companionId,
      );
      if (storedOwner !== context.companionId) {
        throw new CompanionUiActionDeniedError();
      }
    }
    const versions = authorityVersions(context);
    const parentRequestId = randomUUID();
    const parent = Object.freeze({
      target: compiled.target,
      requestId: parentRequestId,
      decisionId: context.provenance.authorizationEventId,
      // Companion-UI actions are not a human admin surface; sign the
      // restrictive multi-admin access mode unconditionally (fail closed).
      authContext: Object.freeze({
        ...toRequestCapabilityAuthContext(context),
        fleetAccessMode: 'multi_admin' as const,
      }),
      versions,
    });
    const parentToken = this.options.signer.signOperator(parent);
    const childAssertion = await this.options.childAssertions.exchange({
      operator: Object.freeze({
        kind: 'operator_process',
        operatorId: `operator:${input.companionId}`,
        companionId: input.companionId,
      }),
      parent: Object.freeze({ token: parentToken, ...parent }),
      child: Object.freeze({ target: compiled.target, requestId: randomUUID() }),
    });
    if (childAssertion.target.targetDigest !== compiled.target.targetDigest
      || childAssertion.parent.targetDigest !== compiled.target.targetDigest) {
      throw new CompanionUiActionDeniedError();
    }
    return await this.options.dispatch.dispatch({
      compiled,
      childAssertion,
      ...(input.deviceTransport
        ? { attachment: input.attachment, deviceTransport: input.deviceTransport }
        : { attachment: input.attachment }),
      interrupt: input.interrupt,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.onReplyDelta ? { onReplyDelta: input.onReplyDelta } : {}),
      ...(input.page ? { page: input.page } : {}),
    });
  }
}
