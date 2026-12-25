import { Type } from '@sinclair/typebox';
import { describe, expect, it, vi } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import { Agent, replaceAgentTranscript, type AgentTool } from '../../boundary/pi-agent/index.js';
import { installAgentToolSchedulerPatch } from '../../boundary/pi-agent/agent-loop-patch.js';
import type { ModelRegistryEntry } from '../../shared/contracts/runtime.js';
import { LLMClient } from '../../primitives/llm/client.js';
import { PiProviderRuntime } from '../../primitives/llm/provider-runtime.js';
import {
  chatCompletionStream,
  openRouterWireConfig,
  useProviderWire,
} from '../../primitives/llm/provider-wire.test-fixtures.js';
import { convertToLlm } from './messages.js';
import { createSubstrateStreamFn, resolveModel } from './stream-adapter.js';

/**
 * One whole tool round trip of a model that thinks: the real agent loop, stream adapter, gateway
 * client and pi, with only the network stubbed. The second request is what a provider judges.
 */
describe('a tool round trip with thinking on, on the provider wire', () => {
  const wire = useProviderWire();

  async function runRoundTrip(model: string, tuning: ModelRegistryEntry['tuning']) {
    const config = openRouterWireConfig(wire.dataDir, [{
      id: 'chat-slot',
      rank: 10,
      identity: { provider: 'openrouter', model, source: { type: 'openrouter' } },
      purposes: [{ purpose: 'chat', primary: true }],
      capabilities: { maxOutputTokens: 8192, contextWindow: 1_048_576 },
      tuning: { maxOutputTokens: 8192, ...tuning },
    }]);
    wire.reply = () => (wire.requests.length === 1
      ? chatCompletionStream([
        { role: 'assistant', content: '', reasoning: 'Ferns: look them up.' },
        { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"query":"ferns"}' } }] },
      ], 'tool_calls')
      : chatCompletionStream([{ role: 'assistant', content: 'They are old plants.' }]));

    const runtime = new PiProviderRuntime(undefined, config);
    const client = new LLMClient(config, { runtime });
    const agent = new Agent({
      initialState: {
        model: resolveModel(config, runtime, 'chat'),
        tools: [fromPartial<AgentTool<any>>({
          name: 'lookup',
          description: 'Look something up',
          parameters: Type.Object({ query: Type.String() }),
          execute: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ferns: 360 million years' }], details: {} })),
        })],
      },
      convertToLlm,
      streamFn: createSubstrateStreamFn(config, { transport: { stream: (...args) => client.stream(...args) } }),
    });
    installAgentToolSchedulerPatch(agent, { maxParallelToolCalls: 1 });
    replaceAgentTranscript(agent, [], 'System');
    await agent.prompt('How old are ferns?');
    return wire.requests.map(request => request.body);
  }

  // Only the fact that the model thought is sent back, and only to a model that insists on it: the
  // agent's thinking blocks do not keep the provider's field name, so pi has no text to replay.
  it.each([
    ['z-ai/glm-5.4', { thinkingEffort: 'low' }, { reasoning: { effort: 'low' } }, {}],
    ['deepseek/deepseek-v4.1-flash-1214', { thinkingEffort: 'low' }, { reasoning: { effort: 'low' } }, { reasoning_content: '' }],
    // Asked for nothing, DeepSeek thinks by default and insists all the same.
    ['deepseek/deepseek-v4.1-flash-1214', {}, {}, { reasoning_content: '' }],
  ] as const)('%s tuned %j', async (model, tuning, control, assistantExtra) => {
    const bodies = await runRoundTrip(model, tuning);

    const request = {
      model,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 8192,
      tools: [{
        type: 'function',
        function: {
          name: 'lookup',
          description: 'Look something up',
          parameters: { type: 'object', required: ['query'], properties: { query: { type: 'string' } } },
        },
      }],
      ...control,
    };
    const opening = [{ role: 'system', content: 'System' }, { role: 'user', content: 'How old are ferns?' }];
    expect(bodies).toEqual([
      { ...request, messages: opening },
      {
        ...request,
        messages: [
          ...opening,
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"query":"ferns"}' } }],
            ...assistantExtra,
          },
          { role: 'tool', content: 'ferns: 360 million years', tool_call_id: 'call-1' },
        ],
      },
    ]);
  });
});
