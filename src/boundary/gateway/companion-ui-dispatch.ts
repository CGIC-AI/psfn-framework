import type { ApiServerRuntime } from '../../channels/api/types.js';
import type { ApiAuthPrincipal } from '../../channels/backplane/http/auth.js';
import type { CompanionEventRelay } from '../../channels/backplane/companion-relay/relay.js';
import {
  companionUiPromptContent,
  compileCompanionUiAction,
  type CompanionUiActionResource,
  type CompiledCompanionUiAction,
} from '../fleet-auth/companion-ui-action.js';
import type { PrimaryEmbodimentAuthorityPort } from '../fleet-auth/primary-embodiment.js';
import {
  CompanionUiActionDeniedError,
  type CompanionUiActionBrokerInput,
  type CompanionUiAgentDispatchInput,
  type CompanionUiAgentDispatchPort,
  type CompanionUiSocketHooks,
} from './companion-ui-action-broker.js';
import { dispatchCompanionUiApproval, type CompanionUiApprovalGatewayPort } from './companion-ui-approvals.js';
import { runCompanionUiConversationTurn, type CompanionUiTurnAuthority } from './companion-ui-conversation-turn.js';
import { dispatchCompanionUiPrimaryEmbodiment } from './companion-ui-primary-embodiment.js';
import { dispatchCompanionUiShard, type CompanionUiShardRuntimePort } from './companion-ui-shards.js';

/** All a Hub guest may send: talk, and stop its own reply. */
const GUEST_RESOURCES: ReadonlySet<CompanionUiActionResource> = new Set([
  'conversation.status',
  'conversation.interact',
  'conversation.interrupt',
  'conversation.touch',
  'conversation.audio',
]);

/** Who the agent is told is speaking when a Hub device stands behind the socket. */
function hubAuthority(
  input: Pick<CompanionUiAgentDispatchInput, 'attachment' | 'deviceTransport'>,
): CompanionUiTurnAuthority {
  const { attachment, deviceTransport } = input;
  return {
    principal: deviceTransport.principal,
    headers: { ...deviceTransport.headers },
    ...(deviceTransport.clientCert ? { clientCert: deviceTransport.clientCert } : {}),
    hubDevicePrincipal: attachment.deviceActor.principal,
    hubDeviceAttachment: attachment,
  };
}

/**
 * Carries out Companion UI frames. Each admission (operator key, fleet human,
 * Hub guest) only decides the authority the agent is told; what a frame then
 * does is decided once, in `carryOut`.
 */
export class CompanionUiFrameDispatcher implements CompanionUiAgentDispatchPort {
  constructor(private readonly options: Readonly<{
    runtime: Pick<ApiServerRuntime, 'handleHealth' | 'handleChatCompletion'> & CompanionUiShardRuntimePort;
    gateway: CompanionUiApprovalGatewayPort;
    relay: Pick<CompanionEventRelay, 'getPreviewSource'>;
    primaryEmbodiments?: PrimaryEmbodimentAuthorityPort;
  }>) {}

  /** A frame the action broker authorized for a current fleet human. */
  async dispatch(input: CompanionUiAgentDispatchInput): Promise<unknown> {
    const { childAssertion, compiled } = input;
    return await this.carryOut(compiled, {
      ...hubAuthority(input),
      companionUiCapability: {
        token: childAssertion.token,
        requestId: childAssertion.requestId,
        decisionId: childAssertion.decisionId,
        versions: childAssertion.versions,
        parent: childAssertion.parent,
        rawBodyBase64Url: Buffer.from(compiled.target.body).toString('base64url'),
      },
    }, input);
  }

  /**
   * Key path (psfn-framework-7oh9y): the bearer is the human authority, so the
   * frame runs as the key principal exactly as the REST API would run it.
   */
  async dispatchOperatorKey(
    input: Pick<CompanionUiActionBrokerInput, 'rawBody' | 'companionId' | 'physicalCeiling'>
      & CompanionUiSocketHooks & Readonly<{ principal: ApiAuthPrincipal }>,
  ): Promise<unknown> {
    const compiled = compileCompanionUiAction(input.rawBody, input.companionId, input.physicalCeiling);
    return await this.carryOut(compiled, { principal: input.principal, headers: {} }, input);
  }

  /** An anonymous guest behind an authenticated Hub device. */
  async dispatchGuest(input: Omit<CompanionUiActionBrokerInput, 'sessionToken'>): Promise<unknown> {
    const compiled = compileCompanionUiAction(input.rawBody, input.companionId, input.physicalCeiling);
    if (input.attachment.actor.kind !== 'guest' || !GUEST_RESOURCES.has(compiled.frame.resource)) {
      throw new CompanionUiActionDeniedError();
    }
    return await this.carryOut(compiled, hubAuthority(input), input);
  }

  private async carryOut(
    compiled: CompiledCompanionUiAction,
    authority: CompanionUiTurnAuthority,
    socket: CompanionUiSocketHooks,
  ): Promise<unknown> {
    const { runtime, gateway, primaryEmbodiments } = this.options;
    const { frame, target } = compiled;
    if (frame.resource === 'conversation.status') return await runtime.handleHealth();
    if (frame.resource === 'tool_activity.subscribe') return { subscribed: true };
    if (frame.resource === 'conversation.interrupt') {
      const { interactionId } = frame.body as Readonly<{ interactionId: string }>;
      return { interrupted: socket.interrupt(interactionId), interactionId };
    }
    if (frame.resource === 'artifact.preview') {
      return this.previewArtifact((frame.body as Readonly<{ id: string }>).id, target.companionId);
    }
    const shard = await dispatchCompanionUiShard({ compiled, authority, socket, runtime });
    if (shard.handled) return shard.result;
    const embodiment = await dispatchCompanionUiPrimaryEmbodiment({
      compiled,
      ...(authority.hubDeviceAttachment ? { attachment: authority.hubDeviceAttachment } : {}),
      ...(primaryEmbodiments ? { authority: primaryEmbodiments } : {}),
    });
    if (embodiment.handled) return embodiment.result;
    const approval = await dispatchCompanionUiApproval({ compiled, gateway });
    if (approval.handled) return approval.result;
    const content = companionUiPromptContent(frame);
    if (!content) throw new Error('Companion UI action has no dispatcher');
    return await runCompanionUiConversationTurn({
      runtime,
      companionId: target.companionId,
      content,
      authority,
      socket,
    });
  }

  private previewArtifact(artifactId: string, companionId: string): Readonly<Record<string, unknown>> {
    const preview = this.options.relay.getPreviewSource(artifactId, companionId);
    if (!preview?.previewable || !preview.bytes) throw new CompanionUiActionDeniedError();
    return Object.freeze({
      artifactId: preview.artifactId,
      mediaType: preview.mediaType,
      sizeBytes: preview.sizeBytes,
      dataBase64: preview.bytes.toString('base64'),
    });
  }
}
