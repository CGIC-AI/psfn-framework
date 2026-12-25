import { fromPartial } from '@total-typescript/shoehorn';
import { Type } from '@sinclair/typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentTool } from '../../boundary/pi-agent/index.js';
import { chatCompletionStream } from '../../primitives/llm/provider-wire.test-fixtures.js';
import { createApiTurnHarness } from './agent-backend.test-support.js';

/**
 * A turn's record keeps the request that opened it. What later rounds sent is in
 * no record, and each of them is the whole conversation once more, so the model
 * client must not hand those back. It tells them by the tool result they end with.
 */
describe('the copy of the request in a turn\'s record', () => {
  let harness: ReturnType<typeof createApiTurnHarness>;
  afterEach(() => {
    harness.dispose();
    vi.unstubAllGlobals();
  });

  it('is made once, however many tool rounds follow', async () => {
    const sent: unknown[] = [];
    vi.stubGlobal('fetch', async (_url: unknown, init: { body: string }) => {
      sent.push(JSON.parse(init.body));
      return sent.length < 3
        ? chatCompletionStream([{
          tool_calls: [{ index: 0, id: `call-${sent.length}`, type: 'function', function: { name: 'lookup', arguments: '{}' } }],
        }], 'tool_calls')
        : chatCompletionStream([{ role: 'assistant', content: 'They are old plants.' }]);
    });
    harness = createApiTurnHarness();
    harness.agent.registerTool(fromPartial<AgentTool>({
      name: 'lookup',
      description: 'Look something up',
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: 'text', text: 'ferns: 360 million years' }], details: {} }),
    }));
    const copied: unknown[] = [];
    harness.eventBus.on('agent.provider.payload_captured', ({ payload }) => { copied.push(payload.body); });

    const result = await harness.backend.runChatCompletion(fromPartial({
      principal: { id: 'operator-key-a', mode: 'api_key' },
      headers: {},
      request: { model: 'test', messages: [{ role: 'user', content: 'How old are ferns?' }] },
    }));

    expect(result).toMatchObject({ ok: true, response: { content: 'They are old plants.' } });
    expect(sent).toHaveLength(3);
    expect(copied).toEqual([sent[0]]);
  });
});
