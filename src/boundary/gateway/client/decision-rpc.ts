// `llm.decide` client capability (epic 4lf3r): one typed decision through the
// gateway-owned remote (Jev) backend. The site id, JSON state and typed
// questions cross, with a content-free usage attribution for the gateway's
// usage row (psfn-framework-d5e0p.26); Jev receives the state and questions
// only. The gateway re-checks the owner policy and refuses before any network
// call.

import type { LLMWorkSpec } from '../../../shared/contracts/runtime.js';
import type {
  DecisionUsageAttribution,
  GatewayCorrelationParams,
  LLMDecideParams,
  LLMDecideResult,
} from '../protocol.js';
import type { GatewayClientTransportRuntime } from './transport-runtime.js';

export interface GatewayDecisionParams extends Omit<LLMDecideParams, 'companionId' | 'usageAttribution'> {
  /** The decision's work spec: its lane and correlation attribute the usage row. */
  usage?: Pick<LLMWorkSpec, 'lane' | 'correlation'>;
}

/**
 * Narrow the outbound usage correlation (companion-private stripping and the
 * run-charge lane already applied) to the fields a decision row records.
 */
export function toDecisionUsageAttribution(
  correlation: GatewayCorrelationParams,
  lane: LLMWorkSpec['lane'],
): DecisionUsageAttribution {
  return {
    ...(correlation.sessionId ? { sessionId: correlation.sessionId } : {}),
    ...(correlation.turnId ? { turnId: correlation.turnId } : {}),
    ...(correlation.requestId ? { requestId: correlation.requestId } : {}),
    ...(correlation.channelId ? { channelId: correlation.channelId } : {}),
    ...(correlation.channelType ? { channelType: correlation.channelType } : {}),
    ...(correlation.callType ? { callType: correlation.callType } : {}),
    ...(correlation.chargeLane ? { chargeLane: correlation.chargeLane } : {}),
    runtimeLaneClass: lane,
  };
}

export async function requestGatewayDecision(
  transport: Pick<GatewayClientTransportRuntime, 'requestWithAbortSignal'>,
  companionId: string | undefined,
  params: Omit<LLMDecideParams, 'companionId'>,
  signal?: AbortSignal,
): Promise<LLMDecideResult> {
  return await transport.requestWithAbortSignal<LLMDecideResult>(
    'llm.decide',
    { ...params, ...(companionId ? { companionId } : {}) },
    signal,
  );
}
