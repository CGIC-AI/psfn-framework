import {
  createJevDecisionService,
  JevDecisionRefusedError,
  type JevDecisionServiceOptions,
} from '../../boundary/decisions/jev-decision-service.js';
import { isExperientialSelfDirectedSessionId } from '../../core/session/session-id.js';
import { resolveCorrelationMetadata } from '../../primitives/llm/correlation.js';
import type { RemoteDecisionBackend } from '../../primitives/llm/decision/decide.js';
import { getRequestContext } from '../../primitives/llm/request-context.js';
import type { CorrelationMetadata } from '../../shared/contracts/runtime.js';
import type { ModelUsageRecorder } from '../../shared/telemetry/model-usage.js';
import { getRunChargeSnapshot } from '../../shared/telemetry/run-charge.js';

export interface CompanionJevDecisionOptions extends Pick<JevDecisionServiceOptions, 'budgetQuery' | 'healthEvents' | 'fetch'> {
  config: Pick<JevDecisionServiceOptions['config'], 'decisionBackend' | 'modelRegistry'>;
  companionId: string;
  apiKey: string;
  apiBaseUrl: string;
  usageRecorder: ModelUsageRecorder;
}

function isPrivate({ telemetryVisibility, channelId, sessionId }: Partial<CorrelationMetadata>): boolean {
  return telemetryVisibility === 'companion_private'
    || [channelId, sessionId].some(id => id && isExperientialSelfDirectedSessionId(id));
}

/** A standalone host owns its credential; only state and typed questions reach the Decisions API. */
export function createCompanionJevDecisionBackend(options: CompanionJevDecisionOptions): RemoteDecisionBackend {
  const service = createJevDecisionService({
    ...options,
    config: { ...options.config, openRouterApiBaseUrl: options.apiBaseUrl },
    resolveApiKey: () => options.apiKey.trim(),
    requireCompanionAttribution: true,
  });
  return {
    async decide({ siteId, state, questions, usage }, signal) {
      const ambient = getRequestContext();
      const declared = usage.correlation;
      // A nested call cannot downgrade its enclosing turn's visibility or change its owner.
      let companionPrivate = false;
      for (const source of [ambient, declared]) {
        if (!source) continue;
        companionPrivate ||= isPrivate(source);
        if (source.companionId && source.companionId !== options.companionId) {
          throw new JevDecisionRefusedError('companion_attribution_mismatch');
        }
      }
      const correlation = resolveCorrelationMetadata(ambient, declared, 'decision');
      if (correlation.companionId && correlation.companionId !== options.companionId) {
        throw new JevDecisionRefusedError('companion_attribution_mismatch');
      }
      return await service.decide({
        siteId, state, questions, companionId: options.companionId,
        ...(companionPrivate ? { telemetryVisibility: 'companion_private' as const } : {}),
        usageAttribution: {
          ...correlation,
          chargeLane: correlation.icpCorrelation?.chargeLane ?? getRunChargeSnapshot()?.lane ?? correlation.chargeLane,
          runtimeLaneClass: usage.lane,
        },
      }, signal);
    },
  };
}
