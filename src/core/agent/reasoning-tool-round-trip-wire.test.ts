import type { AssistantMessage } from '@earendil-works/pi-ai';
import { Type } from '@sinclair/typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromAny, fromPartial } from '@total-typescript/shoehorn';
import { Agent, replaceAgentTranscript, type AgentMessage, type AgentTool } from '../../boundary/pi-agent/index.js';
import { installAgentToolSchedulerPatch } from '../../boundary/pi-agent/agent-loop-patch.js';
import { GatewayLLMRequestCancellation } from '../../boundary/gateway/llm-request-cancellation.js';
import { GatewayMcpInvocationAuthority } from '../../boundary/gateway/mcp/invocation-authority.js';
import { registerLLMMethods } from '../../boundary/gateway/methods/llm.js';
import type { GatewayMethodRuntime } from '../../boundary/gateway/methods/types.js';
import { createGatewayRpcBoundary } from '../../boundary/gateway/rpc-boundary.test-support.js';
import type { ModelRegistryEntry } from '../../shared/contracts/runtime.js';
import { sanitizeCoreSubstrateConfig, type SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { LLMClient } from '../../primitives/llm/client.js';
import { PiProviderRuntime } from '../../primitives/llm/provider-runtime.js';
import {
  chatCompletionStream,
  openRouterWireConfig,
  useProviderWire,
} from '../../primitives/llm/provider-wire.test-fixtures.js';
import { runWithRequestContext } from '../../primitives/llm/request-context.js';
import { MESSAGE_CLASSES } from './message-classes.js';
import { convertToLlm } from './messages.js';
import { createSubstrateStreamFn, resolveModel } from './stream-adapter.js';
import { AGENT_LOOP_ASSISTANT_STEP_CHECK_IN_AT } from './turn-limits.js';

const ZAI_URL = 'https://api.z.ai/api/coding/paas/v4';
const OPENING = [{ role: 'system', content: 'System' }, { role: 'user', content: 'How old are ferns?' }];
const TOOL_CALLS = [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"query":"ferns"}' } }];
const TOOL_RESULT = { role: 'tool', content: 'ferns: 360 million years', tool_call_id: 'call-1' };

function slot(provider: string, model: string, tuning: ModelRegistryEntry['tuning'], rank = 1): ModelRegistryEntry {
  return {
    id: `chat-slot-${rank}`,
    rank,
    identity: { provider, model, source: { type: provider } },
    purposes: [{ purpose: 'chat', primary: rank === 1 }],
    capabilities: { maxOutputTokens: 8192, contextWindow: 1_048_576, ...(provider === 'shared' ? { supportsReasoning: true } : {}) },
    ...(provider === 'shared' ? { apiKind: 'openai-completions' as const } : {}),
    tuning: { maxOutputTokens: 8192, ...tuning },
  };
}

const TRIGGER = {
  role: 'custom',
  type: 'systemNote',
  messageClass: MESSAGE_CLASSES.systemNote,
  content: '[SYSTEM: Free Time] Look around.',
  timestamp: 0,
} as AgentMessage;

/** A thinking model's request for the tool; the provider picks the field it streams its thinking in. */
function toolCallReply(thinking: Record<string, unknown> = {}): Response {
  return chatCompletionStream([
    { role: 'assistant', content: '', ...thinking },
    { tool_calls: [{ index: 0, ...TOOL_CALLS[0] }] },
  ], 'tool_calls');
}

/**
 * Whole tool round trips of a model that thinks: the real agent loop, stream adapter, model client and
 * pi, with only the network stubbed. The requests after the first are what a provider judges. Every case
 * runs in one process and again with the model client behind the real gateway RPC methods.
 */
describe.each(['in one process', 'over the gateway RPC'] as const)('a tool round trip on the provider wire, %s', (path) => {
  const wire = useProviderWire();
  const boundaries: Array<{ destroy(): void }> = [];
  afterEach(() => {
    for (const boundary of boundaries.splice(0)) boundary.destroy();
  });

  function configFor(models: ModelRegistryEntry[], zaiType: 'openai' | 'generic_openai' = 'openai'): SubstrateConfig {
    const config = openRouterWireConfig(wire.dataDir, models);
    return {
      ...config,
      retryMaxAttempts: 0,
      providerRegistry: {
        schemaVersion: 1,
        providers: [{
          id: zaiType === 'openai' ? 'zai' : 'shared',
          type: zaiType,
          enabled: true,
          apiBaseUrl: ZAI_URL,
          apiKeyRef: config.openRouterApiKeyRef,
        }],
      },
    };
  }

  async function run(
    config: SubstrateConfig,
    prompt: string | AgentMessage = 'How old are ferns?',
    { history = [], followUp, toolNames = ['lookup'] }: { history?: AgentMessage[]; followUp?: AgentMessage; toolNames?: string[] } = {},
  ) {
    const runtime = new PiProviderRuntime(undefined, config);
    const client = new LLMClient(config, { runtime, usageRecorder: { recordUsageEvent: async () => {} } });
    let stream: LLMClient['stream'] = client.stream.bind(client);
    let agentConfig = config;
    if (path === 'over the gateway RPC') {
      const boundary = createGatewayRpcBoundary();
      boundaries.push(boundary);
      registerLLMMethods(fromAny<GatewayMethodRuntime, Partial<GatewayMethodRuntime>>({
        target: fromAny(boundary.server),
        llmProvider: client,
        notifyRequester: () => undefined,
        nextStreamRequestId: () => 'gateway-stream',
        mayFinish: async () => undefined,
        authenticatedCompanionId: () => undefined,
        llmRequestCancellation: new GatewayLLMRequestCancellation(),
        mcpInvocationAuthority: new GatewayMcpInvocationAuthority(),
        audited: (_method, handler) => handler,
      }));
      stream = boundary.client.stream.bind(boundary.client);
      agentConfig = sanitizeCoreSubstrateConfig(config);
    }
    const agent = new Agent({
      initialState: {
        model: resolveModel(agentConfig, runtime, 'chat'),
        tools: toolNames.map(name => fromPartial<AgentTool<any>>({
          name,
          description: 'Look something up',
          parameters: Type.Object({ query: Type.String() }),
          execute: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ferns: 360 million years' }], details: {} })),
        })),
      },
      convertToLlm,
      streamFn: createSubstrateStreamFn(agentConfig, { transport: { stream } }),
    });
    installAgentToolSchedulerPatch(agent, { maxParallelToolCalls: 1 });
    replaceAgentTranscript(agent, history, 'System');
    if (followUp) agent.followUp(followUp);
    await runWithRequestContext(
      { callType: 'chat', channelId: 'channel-1', requestId: 'request-1', purpose: 'agent.turn.prompt' },
      () => agent.prompt(prompt as AgentMessage),
    );
    return wire.requests.map(request => request.body);
  }

  // The thinking goes back under the field it was streamed in. DeepSeek insists on its own field too,
  // which pi adds empty, also when nothing was asked: it thinks by default.
  it.each([
    ['z-ai/glm-5.4', { thinkingEffort: 'low' }, { reasoning: { effort: 'low' } }, {}],
    ['deepseek/deepseek-v4.1-flash-1214', { thinkingEffort: 'low' }, { reasoning: { effort: 'low' } }, { reasoning_content: '' }],
    ['deepseek/deepseek-v4.1-flash-1214', {}, {}, { reasoning_content: '' }],
  ] as const)('%s on OpenRouter, tuned %j', async (model, tuning, control, assistantExtra) => {
    wire.reply = () => (wire.requests.length === 1
      ? toolCallReply({ reasoning: 'Ferns: look them up.' })
      : chatCompletionStream([{ role: 'assistant', content: 'They are old plants.' }]));
    const bodies = await run(configFor([slot('openrouter', model, tuning)]));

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
    expect(bodies).toEqual([
      { ...request, messages: OPENING },
      {
        ...request,
        messages: [
          ...OPENING,
          { role: 'assistant', content: null, reasoning: 'Ferns: look them up.', tool_calls: TOOL_CALLS, ...assistantExtra },
          TOOL_RESULT,
        ],
      },
    ]);
  });

  it.each([
    ['zai', 'openai', 'reasoning_content'],
    ['zai', 'openai', 'reasoning'],
    ['shared', 'generic_openai', 'reasoning_content'],
    ['shared', 'generic_openai', 'reasoning'],
  ] as const)('Z.AI itself as provider %s (%s) gets back the thinking it streamed as %s', async (provider, type, field) => {
    wire.reply = () => (wire.requests.length === 1
      ? toolCallReply({ [field]: 'Ferns: look them up.' })
      : chatCompletionStream([{ role: 'assistant', content: 'They are old plants.' }]));
    const bodies = await run(configFor([slot(provider, 'glm-5.4', { thinkingEffort: 'low' })], type));

    expect(wire.requests.map(request => request.url)).toEqual(Array(2).fill(`${ZAI_URL}/chat/completions`));
    expect(bodies[1]).toMatchObject({ tool_stream: true, thinking: { type: 'enabled' } });
    expect(bodies.map(body => body.messages)).toEqual([OPENING, [
      ...OPENING,
      { role: 'assistant', content: '', [field]: 'Ferns: look them up.', tool_calls: TOOL_CALLS },
      TOOL_RESULT,
    ]]);
  });

  it('gives a fallback model\'s thinking to that model only', async () => {
    const [first, fallback] = ['glm-5.4', 'glm-5.3'];
    // The first model is down for the first step and back for the second.
    wire.reply = ({ body }) => {
      if (wire.requests.length === 1) return Response.json({ error: { message: 'Bad request' } }, { status: 400 });
      return body.model === fallback
        ? toolCallReply({ reasoning_content: 'Ferns: look them up.' })
        : chatCompletionStream([{ role: 'assistant', content: 'They are old plants.' }]);
    };
    const bodies = await run(configFor([slot('zai', first, {}), slot('zai', fallback, {}, 2)]));

    expect(bodies.map(body => body.model)).toEqual([first, fallback, first]);
    expect(bodies[2].messages).toEqual([
      ...OPENING, { role: 'assistant', content: '', tool_calls: TOOL_CALLS }, TOOL_RESULT,
    ]);
  });

  it.each([
    ['of the same provider', 'zai', 'glm-5.3', 'reasoning_content', ''],
    ['of another provider', 'openrouter', 'z-ai/glm-5.4', 'reasoning', null],
  ] as const)('gives a fallback model %s its own thinking back', async (_name, provider, fallback, field, content) => {
    const first = 'glm-5.4';
    wire.reply = ({ body }) => {
      if (body.model === first) return Response.json({ error: { message: 'Bad request' } }, { status: 400 });
      return JSON.stringify(body.messages).includes('call-1')
        ? chatCompletionStream([{ role: 'assistant', content: 'They are old plants.' }])
        : toolCallReply({ [field]: 'Ferns: look them up.' });
    };
    const bodies = await run(configFor([slot('zai', first, {}), slot(provider, fallback, {}, 2)]));

    expect(bodies.at(-1)).toMatchObject({ model: fallback });
    expect(bodies.at(-1)!.messages).toEqual([
      ...OPENING,
      { role: 'assistant', content, [field]: 'Ferns: look them up.', tool_calls: TOOL_CALLS },
      TOOL_RESULT,
    ]);
  });

  it('a self-directed turn only ever adds messages, also past the check-in', async () => {
    const steps = AGENT_LOOP_ASSISTANT_STEP_CHECK_IN_AT + 2;
    wire.reply = () => (wire.requests.length < steps
      ? toolCallReply({ reasoning_content: `Step ${wire.requests.length}.` })
      : chatCompletionStream([{ role: 'assistant', content: 'Done.' }]));
    const bodies = await run(configFor([slot('zai', 'glm-5.4', {})]), TRIGGER);

    const sent = bodies.map(body => body.messages as Array<{ role: string }>);
    expect(sent).toHaveLength(steps);
    for (const [index, messages] of sent.entries()) {
      if (index > 0) expect(messages.slice(0, sent[index - 1].length)).toEqual(sent[index - 1]);
      expect(messages[1]).toEqual({ role: 'user', content: '[System note] [SYSTEM: Free Time] Look around.' });
      expect(messages.at(-1)?.role).not.toBe('assistant');
    }
    expect(sent.at(-1)!.filter(message => message.role === 'user')).toHaveLength(2);
  });

  it('a self-directed turn after a conversation keeps its trigger where it was', async () => {
    wire.reply = () => (wire.requests.length === 1
      ? toolCallReply()
      : chatCompletionStream([{ role: 'assistant', content: 'Done.' }]));
    // Session history names no producing model.
    const history = [
      { role: 'user', content: 'Hello.', timestamp: 0 },
      fromPartial<AssistantMessage>({
        role: 'assistant', content: [{ type: 'text', text: 'Hi.' }], api: '', provider: '', model: '', stopReason: 'stop', timestamp: 0,
      }),
    ] as AgentMessage[];
    const bodies = await run(configFor([slot('zai', 'glm-5.4', {})]), TRIGGER, { history });

    const opening = [
      OPENING[0],
      { role: 'user', content: 'Hello.' },
      { role: 'assistant', content: 'Hi.' },
      { role: 'user', content: '[System note] [SYSTEM: Free Time] Look around.' },
    ];
    expect(bodies.map(body => body.messages)).toEqual([
      opening, [...opening, { role: 'assistant', content: '', tool_calls: TOOL_CALLS }, TOOL_RESULT],
    ]);
  });

  const TOOL_REQUEST = 'Use the lookup tool, then use the memory tool.';
  const toolNamesIn = (body: Record<string, unknown>) => (
    (body.tools as Array<{ function: { name: string } }>).map(tool => tool.function.name)
  );

  it('a queued system note does not release the model from the tools the Participant asked for', async () => {
    wire.reply = () => (wire.requests.length === 1
      ? toolCallReply()
      : chatCompletionStream([{ role: 'assistant', content: 'Skipping the second one.' }]));
    await expect(run(configFor([slot('zai', 'glm-5.4', {})]), TOOL_REQUEST, {
      followUp: { ...TRIGGER, content: 'The export finished.' } as AgentMessage,
      toolNames: ['lookup', 'memory'],
    })).rejects.toThrow('expected exactly one "memory" call, received []');
    const bodies = wire.requests.map(request => request.body);

    expect((bodies[1].messages as Array<{ role: string }>).map(message => message.role))
      .toEqual(['system', 'user', 'user', 'assistant', 'tool']);
    // The note itself prompts the first call; the request binds again from the second.
    expect(bodies[0]).not.toHaveProperty('tool_choice');
    expect(bodies[1]).toMatchObject({ tool_choice: 'required' });
    expect(toolNamesIn(bodies[1])).toEqual(['memory']);
  });

  it('a self-directed turn is not held to a tool request of an earlier turn', async () => {
    wire.reply = () => (wire.requests.length === 1
      ? toolCallReply()
      : chatCompletionStream([{ role: 'assistant', content: 'Done.' }]));
    const bodies = await run(configFor([slot('zai', 'glm-5.4', {})]), TRIGGER, {
      history: [
        { role: 'user', content: TOOL_REQUEST, timestamp: 0 },
        fromPartial<AssistantMessage>({
          role: 'assistant', content: [{ type: 'text', text: 'Both done.' }], api: '', provider: '', model: '', stopReason: 'stop', timestamp: 0,
        }),
      ] as AgentMessage[],
      toolNames: ['lookup', 'memory'],
    });

    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).not.toHaveProperty('tool_choice');
      expect(toolNamesIn(body)).toEqual(['lookup', 'memory']);
    }
  });
});
