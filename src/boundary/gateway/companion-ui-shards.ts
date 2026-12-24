import type { CompiledCompanionUiAction } from '../fleet-auth/companion-ui-action.js';
import { CompanionUiInteractionCancelledError } from '../../channels/api/companion-ui-action-failure.js';
import type {
  ApiCompanionUiKeyShardActionRpcParams,
  ApiCompanionUiShardAction,
  ApiCompanionUiShardActionRpcResult,
} from '../../channels/api/types.js';
import { CompanionUiActionDeniedError, type CompanionUiSocketHooks } from './companion-ui-action-broker.js';
import type { CompanionUiTurnAuthority } from './companion-ui-conversation-turn.js';

export interface CompanionUiShardRuntimePort {
  handleCompanionUiShardAction(
    companionId: string,
    input: ApiCompanionUiShardAction,
  ): Promise<ApiCompanionUiShardActionRpcResult>;
  handleCompanionUiKeyShardAction(
    companionId: string,
    input: Omit<ApiCompanionUiKeyShardActionRpcParams, 'requestId'>,
  ): Promise<ApiCompanionUiShardActionRpcResult>;
}

/**
 * Agent-owned frames: `shards.*` (psfn-framework-m1is8) and the main-thread
 * history (psfn-framework-jtr6e). A fleet human travels with the child
 * capability that signs the exact raw frame; an operator key is its own
 * authority, exactly as on the REST API, and travels as its principal. The
 * agent re-applies the ceiling and its own parent/shard binding.
 */
export async function dispatchCompanionUiShard(input: Readonly<{
  compiled: CompiledCompanionUiAction;
  authority: CompanionUiTurnAuthority;
  socket: CompanionUiSocketHooks;
  runtime: CompanionUiShardRuntimePort;
}>): Promise<Readonly<{ handled: false }> | Readonly<{ handled: true; result: unknown }>> {
  const { socket } = input;
  const { frame, target } = input.compiled;
  if (!frame.resource.startsWith('shards.') && frame.resource !== 'conversation.history') {
    return Object.freeze({ handled: false });
  }
  if (input.authority.browserAttachment && frame.resource !== 'conversation.history') {
    // A live shard has one conversation, and whoever reaches the shard reads all
    // of it. A person's own browser is kept out. The app asks for the directory
    // on every connect, so that question gets an answer: nothing to choose from.
    if (frame.resource !== 'shards.list') throw new CompanionUiActionDeniedError();
    return Object.freeze({ handled: true, result: Object.freeze([]) });
  }
  if (frame.resource === 'shards.interrupt') {
    const { shardId, interactionId } = frame.body as Readonly<{ shardId: string; interactionId: string }>;
    // Ends this socket's own wait for the reply; the agent then stops the turn.
    if (!socket.interrupt(interactionId)) {
      return Object.freeze({
        handled: true,
        result: Object.freeze({
          interrupted: false,
          interactionId,
          attribution: Object.freeze({ parentCompanionId: target.companionId, shardId }),
        }),
      });
    }
  }
  const result = await requestAgent(input);
  if (!result.ok) {
    if (socket.signal?.aborted) throw new CompanionUiInteractionCancelledError();
    throw new Error(result.error.type);
  }
  return Object.freeze({ handled: true, result: result.response });
}

async function requestAgent(input: Readonly<{
  compiled: CompiledCompanionUiAction;
  authority: CompanionUiTurnAuthority;
  socket: CompanionUiSocketHooks;
  runtime: CompanionUiShardRuntimePort;
}>): Promise<ApiCompanionUiShardActionRpcResult> {
  const { compiled, authority, socket, runtime } = input;
  const { companionId } = compiled.target;
  const { browserAttachment, companionUiCapability, hubDevicePrincipal, hubDeviceAttachment } = authority;
  const fleetHuman = { principal: authority.principal, headers: authority.headers };
  if (browserAttachment) {
    if (!companionUiCapability) throw new CompanionUiActionDeniedError();
    return await runtime.handleCompanionUiShardAction(companionId, {
      ...fleetHuman, browserAttachment, companionUiCapability,
    });
  }
  if (hubDeviceAttachment) {
    // A Hub attachment channel is per connection, so it has no durable thread
    // to read (the gateway never grants one).
    if (compiled.frame.resource === 'conversation.history'
      || !hubDevicePrincipal
      || !companionUiCapability) throw new CompanionUiActionDeniedError();
    return await runtime.handleCompanionUiShardAction(companionId, {
      ...fleetHuman,
      ...(authority.clientCert ? { clientCert: authority.clientCert } : {}),
      hubDevicePrincipal,
      hubDeviceAttachment,
      companionUiCapability,
    });
  }
  if (authority.principal.mode !== 'api_key' || !socket.connectionId) {
    throw new Error('Companion UI key shard action requires an api_key principal on a named socket');
  }
  return await runtime.handleCompanionUiKeyShardAction(companionId, {
    principal: authority.principal,
    connectionId: socket.connectionId,
    rawBodyBase64Url: Buffer.from(compiled.target.body).toString('base64url'),
  });
}
