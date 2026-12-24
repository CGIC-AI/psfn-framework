import { describe, expect, it, vi } from 'vitest';
import type { Model } from '@earendil-works/pi-ai';
import type { LLMContext } from '../../shared/contracts/runtime.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { LLMRequestCapability, type LLMRequestOptions } from './client-request-capability.js';
import { PiProviderRuntime, type ProviderRuntime } from './provider-runtime.js';

function makeCapability(): LLMRequestCapability {
  return new LLMRequestCapability(
    {} as SubstrateConfig,
    {} as ProviderRuntime,
  );
}

function makeRequiredContext(): LLMContext {
  return {
    systemPrompt: 'system',
    messages: [{ role: 'user', content: 'Use notify to send this.' }],
    tools: [
      { name: 'notify', description: 'Notify', inputSchema: { type: 'object' } },
      { name: 'memory', description: 'Memory', inputSchema: { type: 'object' } },
    ],
  };
}

describe('LLMRequestCapability explicit tool dispatch', () => {
  it('preserves earlier request hooks when requiring the sole exposed OpenRouter tool', async () => {
    const capability = makeCapability();
    const priorOnPayload = vi.fn(async () => ({ temperature: 0 }));
    const requestOptions: LLMRequestOptions = {
      onPayload: priorOnPayload,
      provider: { order: ['example-provider'] },
    };
    const context = makeRequiredContext();

    const contract = capability.applyExplicitToolChoice(
      requestOptions,
      context,
      { originStage: 'agent.turn.prompt' },
      { api: 'openai-completions' } as Model<'openai-completions'>,
    );
    const piContext = capability.buildPiContext(context, contract);

    expect(contract).toEqual({
      choice: { type: 'function', function: { name: 'notify' } },
      requiredToolName: 'notify',
    });
    expect(requestOptions).toMatchObject({
      requiredToolName: 'notify',
      explicitToolContract: contract,
      provider: { order: ['example-provider'] },
    });
    await expect(requestOptions.onPayload?.({}, {} as Model<'openai-completions'>)).resolves.toEqual({
      temperature: 0,
      tool_choice: 'required',
    });
    expect(priorOnPayload).toHaveBeenCalledOnce();
    expect(piContext.tools?.map(tool => tool.name)).toEqual(['notify']);
  });

  it('sends a required GLM-5.3-Flash tool through the Pi Z.AI catalog and provider', async () => {
    const capability = makeCapability();
    const runtime = new PiProviderRuntime();
    const model = runtime.getModels('zai').find(candidate => candidate.id === 'glm-5.3-flash');
    if (!model) throw new Error('Z.AI Flash model missing from Pi catalog');
    const requests: unknown[] = [];
    const requestOptions: LLMRequestOptions = {
      apiKey: 'test-key',
      fetch: async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return new Response(null, { status: 400 });
      },
    };
    const context = makeRequiredContext();
    const contract = capability.applyExplicitToolChoice(
      requestOptions,
      context,
      { originStage: 'agent.turn.prompt' },
      model,
    );
    await runtime.complete(model, capability.buildPiContext(context, contract), requestOptions);
    expect(requests).toEqual([expect.objectContaining({
      model: 'glm-5.3-flash',
      tool_choice: 'required',
      tools: [expect.objectContaining({ function: expect.objectContaining({ name: 'notify' }) })],
    })]);
  });

  it('places the required choice inside pi-messages options and preserves other options', async () => {
    const capability = makeCapability();
    const model = { api: 'pi-messages' } as Model<'pi-messages'>;
    const options: LLMRequestOptions = {};
    capability.applyExplicitToolChoice(options, makeRequiredContext(), { originStage: 'agent.turn.prompt' }, model);
    await expect(options.onPayload?.({ options: { maxTokens: 128 } }, model)).resolves.toEqual({
      options: { maxTokens: 128, toolChoice: 'required' },
    });
  });

  it('disables Kimi Code thinking on the required-tool wire payload without changing GLM', async () => {
    const capability = makeCapability();
    const context = makeRequiredContext();
    const kimiOptions: LLMRequestOptions = { reasoning: 'medium' };
    const glmOptions: LLMRequestOptions = { reasoning: 'medium' };

    capability.applyExplicitToolChoice(
      kimiOptions,
      context,
      { originStage: 'agent.turn.prompt' },
      {
        api: 'openai-completions',
        baseUrl: 'https://api.kimi.com/coding/v1',
      } as Model<'openai-completions'>,
    );
    capability.applyExplicitToolChoice(
      glmOptions,
      context,
      { originStage: 'agent.turn.prompt' },
      {
        api: 'openai-completions',
        baseUrl: 'https://api.z.ai/api/coding/paas/v4',
      } as Model<'openai-completions'>,
    );

    expect(kimiOptions.reasoning).toBeUndefined();
    await expect(kimiOptions.onPayload?.({
      model: 'kimi-for-coding',
    }, {} as Model<'openai-completions'>)).resolves.toEqual({
      model: 'kimi-for-coding',
      tool_choice: 'required',
      thinking: { type: 'disabled' },
    });
    expect(glmOptions.reasoning).toBe('medium');
    await expect(glmOptions.onPayload?.({}, {} as Model<'openai-completions'>)).resolves.toEqual({
      tool_choice: 'required',
    });
  });

  it('gives pi-ai an exact model schema for an exact-arguments request', () => {
    const capability = makeCapability();
    const requestOptions: LLMRequestOptions = {};
    const context: LLMContext = {
      systemPrompt: 'system',
      messages: [{
        role: 'user',
        content: 'Call repo exactly once with arguments {"action":"branch"}.',
      }],
      tools: [{
        name: 'repo',
        description: 'Repository operations',
        inputSchema: {
          anyOf: [
            { type: 'object', properties: { action: { const: 'inspect' } } },
            { type: 'object', properties: { action: { const: 'branch' } } },
          ],
        },
      }],
    };

    const contract = capability.applyExplicitToolChoice(
      requestOptions,
      context,
      { originStage: 'agent.turn.prompt' },
      { api: 'openai-completions' } as Model<'openai-completions'>,
    );

    expect(contract).toMatchObject({
      requiredToolName: 'repo',
      expectedArguments: { action: 'branch' },
    });
    expect(capability.buildPiContext(context, contract).tools?.[0]?.parameters).toEqual({
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['branch'] },
      },
      required: ['action'],
      additionalProperties: false,
    });
  });

  it('removes tools and omits provider tool choice after the explicit sequence completes', () => {
    const capability = makeCapability();
    const requestOptions: LLMRequestOptions = {};
    const context: LLMContext = {
      systemPrompt: 'system',
      messages: [
        { role: 'user', content: 'Use notify to send this.' },
        {
          role: 'toolResult',
          toolCallId: 'notify-1',
          toolName: 'notify',
          content: 'sent',
          outcome: 'success',
          isError: false,
        },
      ] as LLMContext['messages'],
      tools: [{ name: 'notify', description: 'Notify', inputSchema: { type: 'object' } }],
    };

    const contract = capability.applyExplicitToolChoice(
      requestOptions,
      context,
      { originStage: 'agent.turn.prompt' },
      { api: 'openai-completions' } as Model<'openai-completions'>,
    );

    expect(contract).toEqual({ choice: 'none' });
    expect(requestOptions.toolChoice).toBeUndefined();
    expect(requestOptions.explicitToolContract).toEqual({ choice: 'none' });
    expect(requestOptions.onPayload).toBeUndefined();
    expect(capability.buildPiContext(context, contract).tools).toBeUndefined();
  });
});
