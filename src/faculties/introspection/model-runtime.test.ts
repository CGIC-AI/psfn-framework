import { describe, expect, it, vi } from 'vitest';
import type { LLMProviderPort } from '../../core/agent/contracts.js';
import type { LLMResponse } from '../../shared/contracts/runtime.js';
import { COMPANION_PRIVATE_BACKGROUND_TELEMETRY } from '../../shared/telemetry/model-usage.js';
import { DEFAULT_INTROSPECTION_AUDIT_CONFIG } from '../../system/config/scheduler-config.js';
import type { IntrospectionAuditCandidate } from './contracts.js';
import {
  createLLMCompanionLandmarkReflector,
  createLLMIntrospectionAuditor,
} from './model-runtime.js';

function response(content: string): LLMResponse {
  return {
    content,
    toolCalls: [],
    model: 'test-model',
    inputTokens: 10,
    outputTokens: 5,
    stopReason: 'stop',
  };
}

const CANDIDATE: IntrospectionAuditCandidate = {
  sourceRef: 'turn:source-turn',
  turnId: 'source-turn',
  channelId: 'discord:source-channel',
  ownerSessionId: 'session:source-active',
  occurredAt: '2026-07-13T10:00:00.000Z',
  publicStimulus: 'Please choose a plan.',
  actualReply: 'I choose the first plan.',
  provenanceRefs: ['turn:source-turn', 'request:source-request'],
};

describe('introspection model telemetry', () => {
  it('classifies every auditor and reflection call as generic companion-private background work', async () => {
    const complete = vi.fn()
      .mockResolvedValueOnce(response(JSON.stringify({ stableReply: 'I would compare the plans.' })))
      .mockResolvedValueOnce(response(JSON.stringify({
        diverged: true,
        type: 'substantive',
        observation: 'The choice arrived before comparison.',
        confidence: 0.9,
      })))
      .mockResolvedValueOnce(response(JSON.stringify({ reflection: 'I want to compare before choosing.' })));
    const llmProvider: LLMProviderPort = {
      stream: vi.fn(),
      complete,
    };
    const config = { ...DEFAULT_INTROSPECTION_AUDIT_CONFIG, enabled: true };
    const auditor = createLLMIntrospectionAuditor(llmProvider, config);
    const reflector = createLLMCompanionLandmarkReflector(llmProvider, 'private companion prompt', config);

    const stable = await auditor.estimateStableReply(CANDIDATE);
    const comparison = await auditor.compareReplies(CANDIDATE, stable.stableReply);
    await reflector.reflect({
      divergenceType: comparison.type ?? 'substantive',
      observation: comparison.observation,
      confidence: comparison.confidence,
    });

    expect(complete).toHaveBeenCalledTimes(3);
    for (const call of complete.mock.calls) {
      expect(call[2]?.correlation).toEqual(COMPANION_PRIVATE_BACKGROUND_TELEMETRY);
      expect(call[2]?.correlation).not.toHaveProperty('turnId');
      expect(call[2]?.correlation).not.toHaveProperty('requestId');
      expect(call[2]?.correlation).not.toHaveProperty('channelId');
      // In the model hint the answer's limit would bound the model's reasoning too.
      expect(call[2]?.modelHint?.maxTokens).toBeUndefined();
    }
    expect(complete.mock.calls.map(call => call[2]?.workSpec?.maxOutputTokens)).toEqual([
      config.estimatorMaxTokens,
      config.comparisonMaxTokens,
      config.reflectionMaxTokens,
    ]);
  });

  it('parses markdown-fenced JSON responses from auditor and reflector calls', async () => {
    const complete = vi.fn()
      .mockResolvedValueOnce(response('```json\n{"stableReply":"Compare both plans carefully."}\n```'))
      .mockResolvedValueOnce(response('```json\n{"diverged":true,"type":"substantive","observation":"Decided prematurely.","confidence":0.85}\n```'))
      .mockResolvedValueOnce(response('```\n{"reflection":"I noticed myself rushing the choice."}\n```'));
    const llmProvider: LLMProviderPort = { stream: vi.fn(), complete };
    const config = { ...DEFAULT_INTROSPECTION_AUDIT_CONFIG, enabled: true };
    const auditor = createLLMIntrospectionAuditor(llmProvider, config);
    const reflector = createLLMCompanionLandmarkReflector(llmProvider, 'private companion prompt', config);

    const stable = await auditor.estimateStableReply(CANDIDATE);
    expect(stable.stableReply).toBe('Compare both plans carefully.');
    const comparison = await auditor.compareReplies(CANDIDATE, stable.stableReply);
    expect(comparison.diverged).toBe(true);
    const reflection = await reflector.reflect({
      divergenceType: comparison.type ?? 'substantive',
      observation: comparison.observation,
      confidence: comparison.confidence,
    });
    expect(reflection.reflection).toBe('I noticed myself rushing the choice.');
  });
});
