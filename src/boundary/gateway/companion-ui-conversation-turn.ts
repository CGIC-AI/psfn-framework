import type {
  ApiChatCompletionRpcSuccess,
  ApiRuntimeChatRequest,
  ApiServerRuntime,
  OpenAIMessageContent,
} from '../../channels/api/types.js';
import {
  CompanionUiContactUnlinkedError,
  CompanionUiInteractionCancelledError,
} from '../../channels/api/companion-ui-action-failure.js';
import type { CompanionUiSocketHooks } from './companion-ui-action-broker.js';

/** Who the agent is told is speaking; each admission derives its own. */
export type CompanionUiTurnAuthority = Omit<
  ApiRuntimeChatRequest,
  'request' | 'signal' | 'onDelta' | 'mayFinish' | 'companionId' | 'companionUiPage'
>;

/** How the agent refuses a sign-in whose contact does not exist, or whose app identity is another contact's. */
const CONTACT_UNLINKED: ReadonlySet<string> = new Set(['identity_claim_contact_not_found', 'identity_claim_conflict']);

/**
 * One main-conversation Companion UI turn, shared by the operator-key and fleet
 * SSO paths (psfn-framework-mg891). The prompt is the exact
 * signed frame content; each path supplies only its own server-derived
 * authority. When the requesting socket negotiated reply deltas, the turn
 * streams through the gateway's request-bound API stream and every delta goes
 * to that socket's own sink. An interrupt that cancels the turn yields a
 * typed cancellation the socket reports as a terminal without closing.
 */
export async function runCompanionUiConversationTurn(input: Readonly<{
  runtime: Pick<ApiServerRuntime, 'handleChatCompletion'>;
  /** The companion the frame was compiled for; the turn is routed to its agent only. */
  companionId: string;
  content: OpenAIMessageContent;
  authority: CompanionUiTurnAuthority;
  socket: CompanionUiSocketHooks;
}>): Promise<Omit<ApiChatCompletionRpcSuccess['response'], 'companionId'>> {
  const { signal, onReplyDelta, mayFinish, page } = input.socket;
  const result = await input.runtime.handleChatCompletion({
    ...input.authority,
    companionId: input.companionId,
    request: {
      model: input.companionId,
      messages: [{ role: 'user', content: input.content }],
      system_prompt_mode: 'default',
      ...(onReplyDelta ? { stream: true } : {}),
    },
    ...(signal ? { signal } : {}),
    companionUiPage: page,
    ...(onReplyDelta ? { onDelta: onReplyDelta } : {}),
    ...(mayFinish ? { mayFinish } : {}),
  });
  if (!result.ok) {
    // An interrupted turn may end as a cancellation or as the error its
    // aborted run produced; either way the browser asked for it to stop.
    if (signal?.aborted) throw new CompanionUiInteractionCancelledError(result.error.type !== 'request_cancelled');
    if (CONTACT_UNLINKED.has(result.error.type)) throw new CompanionUiContactUnlinkedError(result.error.type);
    throw new Error(result.error.type);
  }
  // Routing provenance stays at the gateway; the browser receives only its
  // canonical response fields for the selected socket.
  const { companionId: _companionId, ...response } = result.response;
  return response;
}
