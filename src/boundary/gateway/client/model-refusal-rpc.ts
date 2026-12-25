import { JSONRPCErrorException } from 'json-rpc-2.0';
import type { ModelBudgetBlockedEvent } from '../../../shared/contracts/runtime.js';
import { parseModelBudgetBlockedEvent } from '../../../shared/contracts/model-budget.js';
import { ModelBudgetExceededError } from '../../../primitives/llm/model-budget.js';
import { markErrorAsNonRetryable } from '../../../primitives/llm/retry.js';
import { parseIcpConversationCostBreakerEvent } from '../../../shared/contracts/icp-conversation-cost.js';
import { IcpConversationCostBreakerError } from '../../../primitives/llm/icp-conversation-cost-breaker.js';
import {
  ModelCallPreemptedError,
  modelCallPreemptedErrorFromData,
} from '../../../primitives/llm/model-call-gate.js';
import { GatewayErrors } from '../protocol.js';

/**
 * zwwo0: rebuild the gateway's pre-dispatch budget refusal as the typed error
 * the gateway raised (non-retryable there too), so agent-side lanes can tell a
 * refused call from a failed one. An event that fails the strict parse stays
 * the raw RPC error and fires no budget telemetry.
 */
export function modelBudgetExceededErrorFromRpc(error: unknown): ModelBudgetExceededError | undefined {
  if (!(error instanceof JSONRPCErrorException) || error.code !== GatewayErrors.MODEL_BUDGET_BLOCKED) {
    return undefined;
  }
  let event: ModelBudgetBlockedEvent;
  try {
    event = parseModelBudgetBlockedEvent(error.data);
  } catch {
    return undefined;
  }
  const refusal = new ModelBudgetExceededError(event, error);
  markErrorAsNonRetryable(refusal);
  return refusal;
}

/**
 * mmo9.5.1: reconstruct the typed preemption error the gateway's model-call
 * gate raised, so a preempted background call defers (no attempt consumed)
 * instead of being misread as a generic provider failure. Without this the
 * gateway error arrives as a flattened -32603 and the agent's name-match
 * (`error.name === 'ModelCallPreemptedError'`) fails, exhausting retries and
 * losing the background cognition job.
 */
export function modelCallPreemptedErrorFromRpc(
  error: unknown,
): ModelCallPreemptedError | undefined {
  if (
    !(error instanceof JSONRPCErrorException)
    || error.code !== GatewayErrors.MODEL_CALL_PREEMPTED
  ) {
    return undefined;
  }
  return modelCallPreemptedErrorFromData(error.data);
}

export function icpConversationCostBreakerErrorFromRpc(
  error: unknown,
): IcpConversationCostBreakerError | undefined {
  if (
    !(error instanceof JSONRPCErrorException)
    || error.code !== GatewayErrors.ICP_CONVERSATION_COST_BLOCKED
  ) {
    return undefined;
  }
  try {
    const event = parseIcpConversationCostBreakerEvent(error.data);
    return event.outcome === 'blocked'
      ? new IcpConversationCostBreakerError({ ...event, outcome: 'blocked' })
      : undefined;
  } catch {
    return undefined;
  }
}
