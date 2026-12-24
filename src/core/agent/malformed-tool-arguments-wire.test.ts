import { Type } from '@sinclair/typebox';
import { describe, expect, it, vi } from 'vitest';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentTool } from '../../boundary/pi-agent/index.js';
import { LLMClient } from '../../primitives/llm/client.js';
import { PiProviderRuntime } from '../../primitives/llm/provider-runtime.js';
import {
  chatCompletionStream,
  openRouterWireConfig,
  useProviderWire,
} from '../../primitives/llm/provider-wire.test-fixtures.js';
import { createSubstrateStreamFn, resolveModel } from './stream-adapter.js';
import { executeToolCallsWithScheduler } from './tool-call-scheduler.js';

/**
 * A model that runs out of output tokens stops in the middle of its argument text. pi reports such a
 * call as `{}` plus an error, and `{}` is a complete call for a tool without required fields.
 */
describe('malformed tool arguments on the provider wire', () => {
  const wire = useProviderWire();

  async function runCall(argumentText: string, finishReason: string, parameters: AgentTool<any>['parameters']) {
    const config = openRouterWireConfig(wire.dataDir, [{
      id: 'chat-slot',
      rank: 10,
      identity: { provider: 'openrouter', model: 'z-ai/glm-5.4', source: { type: 'openrouter' } },
      purposes: [{ purpose: 'chat', primary: true }],
      capabilities: { maxOutputTokens: 8192, contextWindow: 128_000 },
    }]);
    wire.reply = () => chatCompletionStream([{
      role: 'assistant',
      tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'lookup', arguments: argumentText } }],
    }], finishReason);

    const runtime = new PiProviderRuntime(undefined, config);
    const client = new LLMClient(config, { runtime });
    const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'everything' }], details: {} }));
    const lookup = fromPartial<AgentTool<any>>({ name: 'lookup', description: 'Look something up', parameters, execute });
    const stream = await createSubstrateStreamFn(config, {
      transport: { stream: (...args) => client.stream(...args) },
    })(resolveModel(config, runtime, 'chat'), {
      systemPrompt: 'System',
      messages: [{ role: 'user', content: 'Look up ferns.', timestamp: 1 }],
      tools: [lookup],
    });
    let message: AssistantMessage | undefined;
    for await (const event of stream) if (event.type === 'done') message = event.message;

    const { toolResults } = await executeToolCallsWithScheduler(
      [lookup],
      message!,
      undefined,
      { stream: { push: () => undefined } },
      { maxParallelToolCalls: 1 },
    );
    return { execute, result: fromAny(toolResults[0]) as { isError: boolean; content: { text: string }[] } };
  }

  it.each([
    ['text that was cut off', '{"query":"ferns","limit":', 'length'],
    ['text that is no object', '["ferns"]', 'tool_calls'],
  ])('sends back %s instead of running the tool without arguments', async (_name, argumentText, finishReason) => {
    const { execute, result } = await runCall(argumentText, finishReason, Type.Object({
      query: Type.Optional(Type.String()),
      limit: Type.Optional(Type.Integer()),
    }));

    expect(execute).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/^Tool "lookup" received malformed arguments \(.*JSON/u);
  });

  it('asks the model again only through that correction, not with a paid retry of the same request', async () => {
    const { execute } = await runCall('{"query":"fer', 'length', Type.Object({ query: Type.String() }));

    expect(execute).not.toHaveBeenCalled();
    expect(wire.requests).toHaveLength(1);
  });

  it('runs the call when the text is complete', async () => {
    const { execute } = await runCall('{"query":"ferns"}', 'tool_calls', Type.Object({ query: Type.String() }));

    expect(execute).toHaveBeenCalledWith('call-1', { query: 'ferns' }, undefined, expect.any(Function));
  });
});
