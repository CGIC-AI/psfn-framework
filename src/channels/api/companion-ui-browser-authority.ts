import {
  companionUiDeviceFreeCeiling,
  compileCompanionUiAction,
  type CompanionUiPhysicalCapabilityCeiling,
  type CompiledCompanionUiAction,
} from '../../boundary/fleet-auth/companion-ui-action.js';
import type {
  RequestCapabilityVerifier,
  VerifiedRequestCapability,
} from '../../boundary/fleet-auth/request-capability.js';
import {
  isBrowserSessionAttachmentSnapshot,
  type BrowserSessionAttachmentSnapshot,
} from '../../shared/contracts/browser-session-attachment.js';
import type { CompanionId } from '../../shared/routing/companion-id.js';
import type { ApiChatCompletionRpcParams, CompanionUiAgentCapability } from './types.js';

interface AgentCapabilityContext {
  /** This agent's own identity; undefined leaves every signed frame refused. */
  readonly companionId: string | undefined;
  readonly verifier: RequestCapabilityVerifier | undefined;
}

/** Recompiles the exact browser bytes and checks the gateway's signature over them. */
export function compileSignedCompanionUiFrame(
  capability: CompanionUiAgentCapability,
  ceiling: CompanionUiPhysicalCapabilityCeiling,
  { companionId, verifier }: AgentCapabilityContext,
): Readonly<{ compiled: CompiledCompanionUiAction; signed: VerifiedRequestCapability }> {
  if (!verifier || !companionId) throw new Error('Companion UI verifier unavailable');
  const rawBody = Buffer.from(capability.rawBodyBase64Url, 'base64url');
  if (rawBody.toString('base64url') !== capability.rawBodyBase64Url) {
    throw new Error('non-canonical body');
  }
  const compiled = compileCompanionUiAction(rawBody, companionId as CompanionId, ceiling);
  const signed = verifier.verifyAgent({
    token: capability.token,
    target: compiled.target,
    requestId: capability.requestId,
    decisionId: capability.decisionId,
    versions: capability.versions,
    parent: capability.parent,
  });
  return { compiled, signed };
}

function isSignedFor(
  { authContext, versions }: VerifiedRequestCapability,
  { actor }: BrowserSessionAttachmentSnapshot,
): boolean {
  return authContext.principalId === actor.principalId
    && authContext.companionId === actor.companionId
    && authContext.provider === actor.providerSubject.provider
    && authContext.providerSubjectId === actor.providerSubject.subjectId
    && authContext.contactBindingId === actor.contact.bindingId
    && authContext.contactId === actor.contact.contactId
    && authContext.operatorGrantId === actor.operator.grantId
    && authContext.role === actor.operator.role
    && authContext.sessionRecordId === actor.session.recordId
    && versions.authorityGeneration === actor.session.authorityGeneration
    && versions.globalAuthEpoch === actor.session.globalAuthEpoch;
}

/**
 * The agent's own check of a signed-in browser. The gateway admitted the
 * person; the agent acts only when the RPC principal, the attachment and the
 * signature over the exact frame all name that same person, on the thread the
 * agent derives for them itself. A header, certificate, Hub device or Garden
 * contact would be a second authority, so none may travel along.
 */
export function compileSignedBrowserFrame(
  call: Omit<ApiChatCompletionRpcParams, 'requestId' | 'request'>,
  context: AgentCapabilityContext,
): CompiledCompanionUiAction {
  const { browserAttachment: attachment, companionUiCapability: capability, principal } = call;
  if (!capability
    || !isBrowserSessionAttachmentSnapshot(attachment)
    || attachment.actor.companionId !== context.companionId
    || principal.id !== attachment.actor.principalId
    || principal.mode !== 'api_key'
    || principal.scope !== undefined
    || Object.keys(call.headers).length > 0
    || call.clientCert !== undefined
    || call.hubDevicePrincipal !== undefined
    || call.hubDeviceAttachment !== undefined
    || call.fleetGardenContact !== undefined) {
    throw new Error('browser session authority denied');
  }
  const { compiled, signed } = compileSignedCompanionUiFrame(
    capability,
    companionUiDeviceFreeCeiling(true),
    context,
  );
  if (!isSignedFor(signed, attachment)) throw new Error('browser session was not signed for this person');
  return compiled;
}
