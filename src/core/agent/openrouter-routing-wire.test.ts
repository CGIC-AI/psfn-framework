import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayLLMRequestCancellation } from '../../boundary/gateway/llm-request-cancellation.js';
import { GatewayMcpInvocationAuthority } from '../../boundary/gateway/mcp/invocation-authority.js';
import { registerLLMMethods } from '../../boundary/gateway/methods/llm.js';
import type { GatewayMethodRuntime } from '../../boundary/gateway/methods/types.js';
import { createGatewayRpcBoundary } from '../../boundary/gateway/rpc-boundary.test-support.js';
import { DefaultImageVisionReviewer } from '../../primitives/images/vision-reviewer.js';
import { LLMClient } from '../../primitives/llm/client.js';
import { PiProviderRuntime } from '../../primitives/llm/provider-runtime.js';
import { chatCompletionStream, openRouterWireConfig, useProviderWire } from '../../primitives/llm/provider-wire.test-fixtures.js';
import { runWithRequestContext } from '../../primitives/llm/request-context.js';
import type { CanonicalModelPurpose, LLMContext, ModelRegistryEntry } from '../../shared/contracts/runtime.js';
import type { ModelUsageEvent } from '../../shared/telemetry/model-usage.js';
import { sanitizeCoreSubstrateConfig, type SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import type { LLMProviderPort } from './contracts.js';
import { createSubstrateStreamFn, resolveModel } from './stream-adapter.js';

/**
 * A companion's model call crosses JSON-RPC, and the gateway resolves its model a second time, from a hint
 * and always for chat. These read the body that finally leaves the gateway (psfn-framework-s9z49): the real
 * turn loop, agent client, wire framing, gateway handlers and pi; only `fetch` is replaced.
 */
const MODEL = 'z-ai/glm-5.4';
const OTHER_MODEL = 'qwen/qwen3.5-27b';
const CONTEXT: LLMContext = { systemPrompt: 'System', messages: [{ role: 'user', content: 'hello' }] };

type Card = Partial<Omit<ModelRegistryEntry, 'id' | 'purposes'>>;

function slot(id: string, purpose: CanonicalModelPurpose, card: Card = {}, primary = true): ModelRegistryEntry {
  return {
    id,
    rank: primary ? 1 : 2,
    identity: { provider: 'openrouter', model: MODEL, source: { type: 'openrouter' } },
    purposes: [{ purpose, primary }],
    capabilities: { maxOutputTokens: 8192, contextWindow: 200_000 },
    ...card,
  };
}

/** An endpoint of the operator's own, which has no zero-retention control. */
const LAB: Card = {
  identity: { provider: 'lab', model: 'lab-model', source: { type: 'configured' } },
  apiKind: 'openai-completions',
};
const OTHER: Card = {
  identity: { provider: 'openrouter', model: OTHER_MODEL, source: { type: 'openrouter' } },
};
const ZDR: Card = { routing: { zdrOnly: true } };

/** The body of a call whose slot sets nothing. */
function plainBody(model = MODEL): Record<string, unknown> {
  return {
    model,
    messages: [{ role: 'system', content: 'System' }, { role: 'user', content: 'hello' }],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 8192,
  };
}

describe('OpenRouter routing of a companion\'s calls on the provider wire', () => {
  const wire = useProviderWire();
  const bodies = () => wire.requests.map(request => request.body);
  const boundaries: Array<{ destroy(): void }> = [];
  afterEach(() => {
    for (const boundary of boundaries.splice(0)) boundary.destroy();
  });

  /** `agent` is what the companion's process reads differently from its gateway: a selection, or an older list. */
  function companion(
    models: ModelRegistryEntry[],
    settings: Partial<SubstrateConfig> = {},
    agent: Partial<SubstrateConfig> = {},
  ) {
    const base = openRouterWireConfig(wire.dataDir, models);
    const config: SubstrateConfig = {
      ...base,
      retryMaxAttempts: 0,
      providerRegistry: {
        schemaVersion: 1,
        providers: [{
          id: 'lab',
          type: 'generic_openai',
          enabled: true,
          apiBaseUrl: 'http://lab.example.test/v1',
          apiKeyRef: base.openRouterApiKeyRef,
        }],
      },
      ...settings,
    };
    const runtime = new PiProviderRuntime(undefined, config);
    const boundary = createGatewayRpcBoundary();
    boundaries.push(boundary);
    const usage: Partial<ModelUsageEvent>[] = [];
    registerLLMMethods(fromAny<GatewayMethodRuntime, Partial<GatewayMethodRuntime>>({
      target: fromAny(boundary.server),
      llmProvider: new LLMClient(config, { runtime, usageRecorder: { recordUsageEvent: async (event) => { usage.push(event); } } }),
      notifyRequester: () => undefined,
      nextStreamRequestId: () => 'gateway-stream',
      authenticatedCompanionId: () => undefined,
      llmRequestCancellation: new GatewayLLMRequestCancellation(),
      mcpInvocationAuthority: new GatewayMcpInvocationAuthority(),
      audited: (_method, handler) => handler,
    }));
    const coreConfig = sanitizeCoreSubstrateConfig({ ...config, ...agent });
    const streamFn = createSubstrateStreamFn(coreConfig, {
      transport: { stream: boundary.client.stream.bind(boundary.client) },
    });
    return {
      config,
      runtime,
      gateway: boundary.client as LLMProviderPort,
      usage,
      /** One model call of a turn, for the purpose its request context names. */
      turn: async (purpose = 'agent.turn.prompt') => {
        await runWithRequestContext({ callType: 'chat', channelId: 'channel-1', requestId: 'request-1', purpose }, async () => {
          const stream = await streamFn(resolveModel(coreConfig, runtime, 'chat'), fromAny({
            systemPrompt: CONTEXT.systemPrompt,
            messages: [{ role: 'user', content: 'hello', timestamp: 0 }],
          }), {});
          for await (const _event of stream as AsyncIterable<unknown>) {
            // Only the request matters.
          }
        });
      },
    };
  }

  const SETTINGS: [name: string, card: Card, install: Partial<SubstrateConfig>, sent: Record<string, unknown>][] = [
    ['nothing', {}, {}, {}],
    ['zdrOnly', ZDR, {}, { provider: { zdr: true } }],
    ['zdrOnly switched off', { routing: { zdrOnly: false } }, {}, {}],
    ['the slot\'s provider order', { routing: { providerOrder: ['parasail', 'novita'] } }, {}, {
      provider: { order: ['parasail', 'novita'] },
    }],
    ['the install\'s provider order', {}, { openRouterProviderOrder: ['novita'] }, { provider: { order: ['novita'] } }],
    ['both orders', { routing: { providerOrder: ['parasail'] } }, { openRouterProviderOrder: ['novita'] }, {
      provider: { order: ['parasail'] },
    }],
    ['every sampling setting', {
      tuning: { topP: 0.9, topK: 40, frequencyPenalty: 0.25, repetitionPenalty: 1.1 },
    }, {}, { top_p: 0.9, top_k: 40, frequency_penalty: 0.25, repetition_penalty: 1.1 }],
  ];

  it.each(SETTINGS)('a turn sends exactly what %s asks for', async (_name, card, install, sent) => {
    await companion([slot('primary', 'chat', card)], install).turn();
    expect(bodies()).toEqual([{ ...plainBody(), ...sent }]);
  });

  it.each(SETTINGS)('a completion that names its model sends exactly what %s asks for', async (_name, card, install, sent) => {
    await companion([slot('primary', 'reasoning'), slot('named', 'summary', { ...OTHER, ...card })], install)
      .gateway.complete(CONTEXT, 'reasoning', { modelHint: { provider: 'openrouter', model: OTHER_MODEL } });
    expect(bodies()).toEqual([{ ...plainBody(OTHER_MODEL), ...sent }]);
  });

  it('a turn on another lane keeps its slot\'s demand when the chat slot has the same model without it', async () => {
    const both = companion([slot('chat', 'chat'), slot('background', 'background', ZDR)]);
    await both.turn('agent.background.turn');
    await both.turn();
    expect(bodies()).toEqual([{ ...plainBody(), provider: { zdr: true } }, plainBody()]);
  });

  it('a call that could mean either of two slots with one model is held to the stricter one', async () => {
    await companion([slot('chat', 'chat'), slot('private', 'chat', ZDR, false)])
      .gateway.stream({ ...CONTEXT, modelHint: { provider: 'openrouter', model: MODEL, pin: true } });
    expect(bodies()).toEqual([{ ...plainBody(), provider: { zdr: true } }]);
  });

  it('a call that itself demands zero retention gets it from slots that do not', async () => {
    const { gateway } = companion([slot('chat', 'chat'), slot('reasoning', 'reasoning', OTHER)]);
    await gateway.stream({ ...CONTEXT, modelHint: { zdrOnly: true } });
    await gateway.complete({ ...CONTEXT, modelHint: { zdrOnly: true } }, 'reasoning', { modelHint: { zdrOnly: false } });
    expect(bodies()).toEqual([
      { ...plainBody(), provider: { zdr: true } },
      { ...plainBody(OTHER_MODEL), provider: { zdr: true } },
    ]);
  });

  it('a turn is refused, and nothing sent, when its slot cannot ask for zero retention', async () => {
    await expect(companion([slot('lab', 'chat', { ...LAB, ...ZDR })]).turn()).rejects.toThrow(/zero_retention_unsupported/u);
    expect(wire.requests).toEqual([]);
  });

  it('a turn that falls back asks what the next slot asks for, no more', async () => {
    wire.reply = ({ body }) => (body.model === MODEL
      ? Response.json({ error: { message: 'No endpoints found matching your data policy', code: 404 } }, { status: 404 })
      : new Response('{}', { status: 400 }));
    await expect(companion([slot('zdr', 'chat', ZDR), slot('fallback', 'chat', OTHER, false)]).turn()).rejects.toThrow();
    expect(bodies()).toEqual([{ ...plainBody(), provider: { zdr: true } }, plainBody(OTHER_MODEL)]);
  });

  describe('a slot that sets no sampling, in a lane whose first slot does', () => {
    const TUNED: Card = { tuning: { temperature: 0.3, topP: 0.9, topK: 40, frequencyPenalty: 0.25, repetitionPenalty: 1.1 } };
    const tuned = slot('tuned', 'chat', TUNED);
    const sampled = { temperature: 0.3, top_p: 0.9, top_k: 40, frequency_penalty: 0.25, repetition_penalty: 1.1 };

    it('is called without it when a turn falls back to the slot', async () => {
      wire.reply = ({ body }) => (body.model === MODEL
        ? Response.json({ error: { message: 'No endpoints found', code: 404 } }, { status: 404 })
        : chatCompletionStream([{ role: 'assistant', content: 'ok' }]));
      await companion([tuned, slot('fallback', 'chat', OTHER, false)]).turn();
      expect(bodies()).toEqual([{ ...plainBody(), ...sampled }, plainBody(OTHER_MODEL)]);
    });

    it.each([['another model', OTHER], ['the same model', {}]])('is called without it for a background turn on %s', async (_name, card) => {
      await companion([tuned, slot('background', 'background', card)]).turn('agent.background.turn');
      expect(bodies()).toEqual([plainBody(card === OTHER ? OTHER_MODEL : MODEL)]);
    });

    it('is called without it when a call names the slot\'s model', async () => {
      const { gateway } = companion([tuned, slot('reasoning', 'reasoning', TUNED), slot('named', 'summary', OTHER)]);
      const modelHint = { provider: 'openrouter', model: OTHER_MODEL };
      await gateway.stream({ ...CONTEXT, modelHint });
      await gateway.complete(CONTEXT, 'reasoning', { modelHint });
      expect(bodies()).toEqual([plainBody(OTHER_MODEL), plainBody(OTHER_MODEL)]);
    });

    it('lends it to a model that is no slot', async () => {
      await companion([tuned]).gateway.stream({ ...CONTEXT, modelHint: { provider: 'openrouter', model: OTHER_MODEL } });
      expect(bodies()).toEqual([{ ...plainBody(OTHER_MODEL), ...sampled }]);
    });
  });

  describe('a slot of another provider than the lane\'s first', () => {
    it.each([
      ['a background turn', (own: ReturnType<typeof companion>) => own.turn('agent.background.turn')],
      ['a call that names it', (own: ReturnType<typeof companion>) => own.gateway.stream({
        ...CONTEXT, modelHint: { provider: 'lab', model: 'lab-model' },
      })],
    ])('keeps its own sampling and endpoint in %s', async (_name, call) => {
      await call(companion([
        slot('chat', 'chat'),
        slot('lab', 'background', { ...LAB, tuning: { topP: 0.9, topK: 40 } }),
      ]));
      expect(wire.requests.map(({ url, body }) => ({ url, body }))).toEqual([{
        url: 'http://lab.example.test/v1/chat/completions',
        body: { ...plainBody('lab-model'), top_p: 0.9, top_k: 40 },
      }]);
    });

    it('is called at the install\'s OpenRouter address', async () => {
      await companion(
        [slot('lab', 'chat', LAB), slot('background', 'background')],
        { openRouterApiBaseUrl: 'https://openrouter-proxy.example.test/v1' },
      ).turn('agent.background.turn');
      expect(wire.requests.map(request => request.url)).toEqual(['https://openrouter-proxy.example.test/v1/chat/completions']);
    });
  });

  it('a slot answers for its model in whatever case a caller spells it', async () => {
    const own = companion([
      slot('chat', 'chat'), slot('reasoning', 'reasoning'), slot('private', 'summary', { ...OTHER, ...ZDR }),
    ]);
    await own.gateway.stream({ ...CONTEXT, modelHint: { provider: 'openrouter', model: 'Qwen/Qwen3.5-27B' } });
    await own.gateway.complete(CONTEXT, 'reasoning', { modelHint: { model: 'openrouter:QWEN/QWEN3.5-27B' } });
    const held = { ...plainBody(OTHER_MODEL), provider: { zdr: true } };
    expect(bodies()).toEqual([held, held]);
  });

  describe('two slots with one model', () => {
    const twin = (id: string, purpose: CanonicalModelPurpose, providerOrder: string[], inputPer1MUsd: number) => slot(id, purpose, {
      routing: { providerOrder },
      cost: { inputPer1MUsd, outputPer1MUsd: 0, currency: 'USD' },
    });

    it('a turn asks for its own slot\'s providers and is booked on that slot at its price', async () => {
      const both = companion([
        twin('chat', 'chat', ['parasail'], 1_000),
        twin('background-a', 'background', ['novita'], 2_000),
        { ...twin('background-b', 'background', ['azure'], 4_000), rank: 0 },
      ]);
      await both.turn('agent.background.turn');
      expect(bodies()).toEqual([{ ...plainBody(), provider: { order: ['azure'] } }]);
      expect(both.usage).toEqual([expect.objectContaining({ slotKey: 'background-b', estimatedCostUsd: 0.012 })]);
    });
  });

  describe('a slot the gateway no longer has', () => {
    const chosen = slot('chosen', 'chat', { ...OTHER, tuning: { topP: 0.9 } }, false);
    const older = { modelRegistry: { schemaVersion: 1 as const, models: [slot('chat', 'chat'), chosen] } };

    it('does not stop an ordinary turn: its model is called as the gateway knows it', async () => {
      await companion([slot('renamed', 'chat', { routing: { zdrOnly: true } })], {}, older).turn();
      expect(bodies()).toEqual([{ ...plainBody(), provider: { zdr: true } }]);
    });

    it('is refused when the companion chose it, and never called', async () => {
      const own = companion([slot('chat', 'chat'), slot('renamed', 'chat', OTHER, false)], {}, {
        ...older, modelPurposeSelection: { chat: 'chosen' },
      });
      await own.turn();
      // The refusal ends that slot only: the lane's next slot answers, as for any other failure.
      expect(bodies()).toEqual([plainBody()]);
      wire.requests.length = 0;
      await expect(companion([slot('renamed', 'chat', OTHER)], {}, {
        modelRegistry: { schemaVersion: 1, models: [chosen] }, modelPurposeSelection: { chat: 'chosen' },
      }).turn()).rejects.toThrow(/"chosen" is not an enabled models\.json registry entry/u);
      expect(wire.requests).toEqual([]);
    });

    it('does not change the model a turn asked for when the slot now holds another', async () => {
      await companion([slot('chat', 'chat', OTHER)], {}, older).turn();
      expect(bodies()).toEqual([plainBody()]);
    });
  });

  describe('a vision review', () => {
    const question = 'What is in this image?';
    const reviewBody = () => ({
      ...plainBody(),
      messages: [{ role: 'system', content: expect.any(String) }, {
        role: 'user',
        content: [
          { type: 'text', text: question },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID' } },
        ],
      }],
    });

    /** Through the gateway, as the agent wires it, or straight to the provider, as the reviewer can without one. */
    async function review(through: 'gateway' | 'provider', card: Card, install: Partial<SubstrateConfig> = {}) {
      const { config, runtime, gateway } = companion([slot('vision', 'vision', {
        capabilities: { maxOutputTokens: 8192, contextWindow: 200_000, supportsVision: true },
        ...card,
      })], install);
      await new DefaultImageVisionReviewer(config, {
        runtime,
        binaryFetcher: async () => ({ dataBase64: 'AQID', mimeType: 'image/png', sizeBytes: 3 }),
        ...(through === 'gateway' ? { llmProvider: gateway } : {}),
      }).analyze({ imageUrls: ['https://images.example.test/a.png'], question });
    }

    it.each(SETTINGS)('sends exactly what %s asks for', async (_name, card, install, sent) => {
      await review('gateway', card, install);
      expect(bodies()).toEqual([{ ...reviewBody(), ...sent }]);
    });

    it.each(SETTINGS.filter(([, , , sent]) => !('top_p' in sent)))(
      'sends the routing %s asks for without a gateway too', async (_name, card, install, sent) => {
        await review('provider', card, install);
        expect(bodies()).toEqual([{ ...reviewBody(), ...sent }]);
      },
    );

    it.each(['gateway', 'provider'] as const)('is refused by the %s path when its slot cannot ask for zero retention', async (through) => {
      await expect(review(through, { ...LAB, ...ZDR })).rejects.toThrow(/zero_retention_unsupported/u);
      expect(wire.requests).toEqual([]);
    });
  });

  const chat = slot('chat', 'chat', OTHER);
  const imports = slot('imports', 'import_processing');
  const IMPORT_CALLS: [name: string, call: (importing: ReturnType<typeof companion>) => Promise<unknown>][] = [
    ['turn', importing => importing.turn('agent.import.turn')],
    ['completion', importing => importing.gateway.complete(CONTEXT, 'import_processing')],
  ];

  describe('importProcessingRouteMode=openrouter_zdr', () => {
    const install: Partial<SubstrateConfig> = { importProcessingRouteMode: 'openrouter_zdr' };

    it('holds an import turn to zero retention, whatever its slot says', async () => {
      const importing = companion([chat, imports], install);
      await importing.turn('agent.import.turn');
      await importing.turn();
      expect(bodies()).toEqual([{ ...plainBody(), provider: { zdr: true } }, plainBody(OTHER_MODEL)]);
    });

    it('holds an import completion to zero retention', async () => {
      await companion([chat, imports], install).gateway.complete(CONTEXT, 'import_processing');
      expect(bodies()).toEqual([{ ...plainBody(), provider: { zdr: true } }]);
    });

    it('holds it together with the install\'s provider order', async () => {
      const importing = companion([chat, imports], { ...install, openRouterProviderOrder: ['novita'] });
      await importing.turn('agent.import.turn');
      await importing.gateway.complete(CONTEXT, 'import_processing');
      const body = { ...plainBody(), provider: { zdr: true, order: ['novita'] } };
      expect(bodies()).toEqual([body, body]);
    });

    it.each(IMPORT_CALLS)('refuses the %s of a companion that chose another provider for imports, and uses the next slot', async (_name, call) => {
      await call(companion([chat, imports, slot('lab', 'import_processing', LAB, false)], {
        ...install,
        modelPurposeSelection: { import_processing: 'lab' },
      }));
      expect(bodies()).toEqual([{ ...plainBody(), provider: { zdr: true } }]);
    });

    it.each([
      ['another provider', { provider: 'lab', model: 'lab-model' }, []],
      ['a slot without the demand', { provider: 'openrouter', model: OTHER_MODEL }, [
        { ...plainBody(OTHER_MODEL), provider: { zdr: true } },
      ]],
    ])('holds an import completion pinned to %s to the demand', async (_name, identity, sent) => {
      const call = companion([chat, imports, slot('lab', 'chat', LAB, false)], install)
        .gateway.complete(CONTEXT, 'import_processing', { modelHint: { ...identity, pin: true } });
      await (sent.length > 0 ? call : expect(call).rejects.toThrow(/zero_retention_unsupported/u));
      expect(bodies()).toEqual(sent);
    });

    it('adds nothing in any other mode', async () => {
      const importing = companion([chat, imports], { importProcessingRouteMode: 'background' });
      await importing.turn('agent.import.turn');
      await importing.gateway.complete(CONTEXT, 'import_processing');
      expect(bodies()).toEqual([plainBody(), plainBody()]);
    });
  });

  it.each(IMPORT_CALLS)('importProcessingStrictPolicy lets an import %s out with the demand only', async (_name, call) => {
    const strict: Partial<SubstrateConfig> = { importProcessingStrictPolicy: true };
    await expect(call(companion([chat, imports], strict))).rejects.toThrow(/rejected by strict policy/u);
    expect(wire.requests).toEqual([]);

    await call(companion([chat, imports], { ...strict, importProcessingRouteMode: 'openrouter_zdr' }));
    await call(companion([chat, { ...imports, ...ZDR }], strict));
    const held = { ...plainBody(), provider: { zdr: true } };
    expect(bodies()).toEqual([held, held]);
  });
});
