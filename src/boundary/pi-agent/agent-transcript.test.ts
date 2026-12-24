import { describe, expect, it } from 'vitest';
import type { AssistantMessageEvent, Message } from '@earendil-works/pi-ai';
import { Agent, replaceAgentTranscript, type SubstrateStreamContext } from './index.js';
import { installAgentToolSchedulerPatch } from './agent-loop-patch.js';
import { convertToLlm } from '../../core/agent/messages.js';

// Leading and trailing whitespace, blank lines and non-ASCII text: the prompt
// cache boundaries hash these exact bytes.
const SYSTEM_PROMPT = '\n  You are Wren.\r\n\n\n<rules>\tnever trim — ünïcode 🜁</rules>\n\n ';

function userMessage(content: string): Message {
  return { role: 'user', content, timestamp: 1 };
}

function assistantReply(text: string): AssistantMessageEvent {
  return {
    type: 'done',
    reason: 'stop',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      api: 'openai-completions',
      provider: 'openrouter',
      model: 'test/model',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 2,
    },
  };
}

function scheduledAgent(contexts: SubstrateStreamContext[]): Agent {
  const agent = new Agent({
    streamFn: (async (_model: unknown, context: SubstrateStreamContext) => {
      contexts.push({ ...context, messages: [...context.messages] });
      return (async function* () { yield assistantReply('ok'); })();
    }) as never,
    convertToLlm,
  });
  installAgentToolSchedulerPatch(agent, {});
  return agent;
}

describe('replaceAgentTranscript', () => {
  it('returns the system prompt byte for byte through agent state', () => {
    const agent = scheduledAgent([]);

    replaceAgentTranscript(agent, [userMessage('hi')], SYSTEM_PROMPT);

    expect(agent.state.systemPrompt).toBe(SYSTEM_PROMPT);
  });

  it('keeps the current prompt when only the messages are replaced', () => {
    const agent = scheduledAgent([]);
    replaceAgentTranscript(agent, [userMessage('first')], SYSTEM_PROMPT);

    replaceAgentTranscript(agent, [userMessage('second')]);

    expect(agent.state.systemPrompt).toBe(SYSTEM_PROMPT);
    expect(agent.state.messages.filter(message => message.role === 'user')).toEqual([
      userMessage('second'),
    ]);
  });

  it('replaces the prompt instead of appending to it', () => {
    const agent = scheduledAgent([]);
    replaceAgentTranscript(agent, [], SYSTEM_PROMPT);

    replaceAgentTranscript(agent, [], 'Another prompt.');

    expect(agent.state.systemPrompt).toBe('Another prompt.');
    expect(agent.state.messages).toHaveLength(1);
  });

  it('hands a model call the prompt once, outside its messages', async () => {
    const contexts: SubstrateStreamContext[] = [];
    const agent = scheduledAgent(contexts);
    replaceAgentTranscript(agent, [userMessage('earlier')], SYSTEM_PROMPT);

    await agent.prompt(userMessage('now'));

    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.systemPrompt).toBe(SYSTEM_PROMPT);
    expect(contexts[0]?.messages.map(({ role, content }) => ({ role, content }))).toEqual([
      { role: 'user', content: 'earlier' },
      { role: 'user', content: 'now' },
    ]);
  });
});
