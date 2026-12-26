import { join } from 'node:path';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, describe, expect, it } from 'vitest';
import { GatewayLLMRequestCancellation } from '../../boundary/gateway/llm-request-cancellation.js';
import { GatewayMcpInvocationAuthority } from '../../boundary/gateway/mcp/invocation-authority.js';
import { registerLLMMethods } from '../../boundary/gateway/methods/llm.js';
import type { GatewayMethodRuntime } from '../../boundary/gateway/methods/types.js';
import { createGatewayRpcBoundary } from '../../boundary/gateway/rpc-boundary.test-support.js';
import { SessionStore } from '../../persistence/sessions/store.js';
import { LLMClient } from '../../primitives/llm/client.js';
import { PiProviderRuntime } from '../../primitives/llm/provider-runtime.js';
import { chatCompletionStream, openRouterWireConfig, useProviderWire } from '../../primitives/llm/provider-wire.test-fixtures.js';
import type { ImageVisionReviewer } from '../../shared/contracts/image-vision-review.js';
import type {
  Attachment,
  CanonicalModelPurpose,
  ModelPurposeSelection,
  ModelRegistryEntry,
  SubstrateMessage,
} from '../../shared/contracts/runtime.js';
import { EventBus } from '../../shared/event-bus.js';
import type { ModelUsageEvent } from '../../shared/telemetry/model-usage.js';
import { sanitizeCoreSubstrateConfig, type SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { projectCanonicalModelRegistry } from '../../system/settings/schema-model-registry.js';
import { SessionManager } from '../session/manager.js';
import { SubstrateAgent } from './substrate-agent.js';
import { createWorkerExecutionPolicy, SUBAGENT_WORKER_LANE, WHISPER_WORKER_LANE } from './worker-lanes.js';

/**
 * Which model answers a companion. Whole turns run through the production classes: agent, turn loop, stream adapter,
 * gateway client, gateway handlers, LLM client and pi. One gateway serves all companions of a test; only `fetch` is
 * replaced.
 */
const ANN = '11111111-1111-4111-8111-111111111111';
const BEA = '22222222-2222-4222-8222-222222222222';

function slot(
  id: string,
  primary: CanonicalModelPurpose[],
  options: { also?: CanonicalModelPurpose[]; sees?: boolean; rank?: number; card?: Partial<ModelRegistryEntry> } = {},
): ModelRegistryEntry {
  return {
    id,
    rank: options.rank ?? 1,
    identity: { provider: 'openrouter', model: `test/${id}`, source: { type: 'openrouter' } },
    purposes: [
      ...primary.map(purpose => ({ purpose, primary: true })),
      ...(options.also ?? []).map(purpose => ({ purpose, primary: false })),
    ],
    capabilities: { maxOutputTokens: 4096, contextWindow: 200_000, ...(options.sees ? { supportsVision: true } : {}) },
    ...options.card,
  };
}

const ROSTER: ModelRegistryEntry[] = [
  slot('chat', ['chat', 'summary', 'reasoning', 'longContext', 'moa']),
  slot('eyes', ['vision'], { sees: true }),
  slot('eyes-2', [], { also: ['vision'], sees: true, rank: 2 }),
  slot('worker', ['background', 'memory', 'extraction', 'import_processing']),
  // Nobody's default: what a companion may choose for herself.
  slot('own-chat', [], { also: ['chat'], rank: 8 }),
  slot('own-eyes', [], { also: ['chat'], sees: true, rank: 9 }),
];

const PICTURE: Attachment = {
  url: 'attachment://photo.png', contentType: 'image/png', name: 'photo.png', dataBase64: 'AQID',
};
/** A picture by address is looked at by the dedicated reviewer, and the turn gets its words. */
const LINKED_PICTURE: Attachment = {
  url: 'https://images.example.test/photo.png', contentType: 'image/png', name: 'photo.png',
};
const DESCRIPTION = 'A red kite over a beach.';
const REVIEWER = fromAny<ImageVisionReviewer, unknown>({
  analyze: async () => ({ summary: DESCRIPTION, model: 'reviewer', imageCount: 1, question: 'What is it?' }),
});

describe('the model that answers a companion', () => {
  const wire = useProviderWire();
  const boundaries: Array<{ destroy(): void }> = [];
  afterEach(() => {
    for (const boundary of boundaries.splice(0)) boundary.destroy();
  });

  function install(models: ModelRegistryEntry[] = ROSTER, settings: Partial<SubstrateConfig> = { multiCompanion: true }) {
    const config = fromAny<SubstrateConfig, unknown>({
      ...openRouterWireConfig(wire.dataDir, models),
      ...projectCanonicalModelRegistry({ schemaVersion: 1, models }),
      retryMaxAttempts: 0,
      ...settings,
    });
    const usage: Partial<ModelUsageEvent>[] = [];
    const gateway = new LLMClient(config, {
      runtime: new PiProviderRuntime(undefined, config),
      usageRecorder: { recordUsageEvent: async (event) => { usage.push(event); } },
    });
    let turns = 0;

    /** One companion's own process: her settings, her agent, her connection to the shared gateway. */
    function companion(modelPurposeSelection?: ModelPurposeSelection, companionId = ANN) {
      const boundary = createGatewayRpcBoundary();
      boundaries.push(boundary);
      registerLLMMethods(fromAny<GatewayMethodRuntime, Partial<GatewayMethodRuntime>>({
        target: fromAny(boundary.server),
        llmProvider: gateway,
        notifyRequester: () => undefined,
        requesterCongested: () => false,
        mayFinish: async () => undefined,
        nextStreamRequestId: () => 'gateway-stream',
        authenticatedCompanionId: () => fromAny(companionId),
        llmRequestCancellation: new GatewayLLMRequestCancellation(),
        mcpInvocationAuthority: new GatewayMcpInvocationAuthority(),
        audited: (_method, handler) => handler,
      }));
      const own = sanitizeCoreSubstrateConfig({
        ...config,
        companionId: fromAny(companionId),
        characterName: 'Companion',
        dataDir: join(wire.dataDir, companionId),
        sessionMessageLimit: 30,
        compactionThresholdPct: 80,
        ...(modelPurposeSelection ? { modelPurposeSelection } : {}),
      });
      const eventBus = new EventBus();
      const agent = new SubstrateAgent(
        eventBus,
        boundary.client,
        new SessionManager(new SessionStore(own.dataDir), own, eventBus),
        'You are a test companion.',
        own,
        { runtime: new PiProviderRuntime(undefined, config), backgroundWorkDisabled: true },
      );
      agent.imageVisionReviewer = REVIEWER;

      /** The models one turn asked, in order, and the one its answer names. */
      async function turn(message: Partial<SubstrateMessage>): Promise<{ asked: string[]; named: string }> {
        turns += 1;
        wire.requests.length = 0;
        const response = await agent.handleMessage({
          id: `message-${turns}`,
          channelId: 'api:person',
          channelType: 'api',
          authorId: 'person',
          authorName: 'Person',
          content: 'Hello there',
          timestamp: new Date(),
          ...message,
        });
        return {
          asked: wire.requests.map(request => String(request.body.model).replace('test/', '')),
          named: response.metadata.model.replace('test/', ''),
        };
      }
      const asked = async (message: Partial<SubstrateMessage>) => (await turn(message)).asked;
      return {
        agent,
        turn,
        text: () => asked({}),
        picture: (attachment = PICTURE) => asked({ content: 'What do you see?', attachments: [attachment] }),
        /** As the scheduler sends it. */
        reflection: () => asked({
          channelId: 'internal:reflection:daily',
          channelType: 'terminal',
          content: 'Look back.',
          routing: { workerExecution: createWorkerExecutionPolicy(WHISPER_WORKER_LANE) },
        }),
        /** Delegated work, as the subagent faculty sends it. */
        work: (message: Partial<SubstrateMessage> = {}) => asked({
          channelId: 'subagent:task-1',
          ...message,
          routing: { ...message.routing, workerExecution: createWorkerExecutionPolicy(SUBAGENT_WORKER_LANE) },
        }),
      };
    }
    return { usage, companion };
  }

  /** The named models are out of order, every other one answers. */
  function fail(...ids: string[]): void {
    const down = new Set(ids.map(id => `test/${id}`));
    wire.reply = ({ body }) => (down.has(String(body.model))
      ? Response.json({ error: { message: 'model is down', code: 503 } }, { status: 503 })
      : chatCompletionStream([{ role: 'assistant', content: 'ok' }]));
  }

  const SEEN: Partial<SubstrateMessage> = { content: 'What do you see?', attachments: [PICTURE] };

  describe('in a turn with a picture', () => {
    it.each<[string, ModelPurposeSelection]>([
      ['alone', { vision: 'own-eyes' }],
      ['beside a choice for chat', { vision: 'own-eyes', chat: 'own-chat' }],
    ])('is her choice for pictures, %s', async (_name, selection) => {
      const { companion, usage } = install();
      const own = companion(selection);
      const chat = selection.chat ?? 'chat';

      // The first turn after a start, after a turn without a picture, and back again.
      expect(await own.picture()).toEqual(['own-eyes']);
      expect(await own.text()).toEqual([chat]);
      expect(await own.picture()).toEqual(['own-eyes']);
      expect(await own.picture(LINKED_PICTURE)).toEqual(['own-eyes']);
      expect(await own.text()).toEqual([chat]);
      expect(usage.map(row => row.slotKey)).toEqual(['own-eyes', chat, 'own-eyes', 'own-eyes', chat]);
    });

    it('is her choice for pictures where she is the only companion', async () => {
      const modelPurposeSelection = { vision: 'own-eyes', chat: 'own-chat' };
      // Agent and gateway read the same settings then.
      const own = install(ROSTER, { modelPurposeSelection }).companion(modelPurposeSelection);
      expect(await own.picture()).toEqual(['own-eyes']);
      expect(await own.text()).toEqual(['own-chat']);
    });

    it('is her choice for pictures although a text is answered while the picture is being looked at', async () => {
      const own = install().companion({ vision: 'own-eyes' });
      const looked = Promise.withResolvers<void>();
      own.agent.imageVisionReviewer = fromAny({
        analyze: async () => {
          await looked.promise;
          return { summary: DESCRIPTION, model: 'reviewer', imageCount: 1, question: 'What is it?' };
        },
      });
      const picture = own.turn({ content: 'What do you see?', attachments: [LINKED_PICTURE] });
      expect(await own.text()).toEqual(['chat']);
      looked.resolve();
      expect((await picture).asked).toEqual(['chat', 'own-eyes']);
    });

    it('is the roster\'s first vision model without a choice for pictures, whatever she chose for chat', async () => {
      const { companion, usage } = install();
      expect(await companion().picture()).toEqual(['eyes']);
      expect(await companion({ chat: 'own-chat' }).picture()).toEqual(['eyes']);
      expect(usage.map(row => row.slotKey)).toEqual(['eyes', 'eyes']);
    });

    it('is each companion\'s own at one gateway: on the wire, in the ledger and in her answer', async () => {
      const { companion, usage } = install();
      const ann = companion({ vision: 'own-eyes' }, ANN);
      const bea = companion({ vision: 'eyes-2', chat: 'own-chat' }, BEA);

      expect(await ann.turn(SEEN)).toEqual({ asked: ['own-eyes'], named: 'own-eyes' });
      expect(await bea.turn(SEEN)).toEqual({ asked: ['eyes-2'], named: 'eyes-2' });
      expect(await ann.turn({})).toEqual({ asked: ['chat'], named: 'chat' });
      expect(await bea.turn({})).toEqual({ asked: ['own-chat'], named: 'own-chat' });
      expect(usage.map(row => [row.attribution!.companionId, row.slotKey])).toEqual([
        [ANN, 'own-eyes'], [BEA, 'eyes-2'], [ANN, 'chat'], [BEA, 'own-chat'],
      ]);
    });

    it('is asked as the chosen card says, not as another slot with the same model', async () => {
      const twin = slot('own-eyes-private', [], {
        also: ['vision'],
        sees: true,
        rank: 10,
        card: {
          identity: { provider: 'openrouter', model: 'test/own-eyes', source: { type: 'openrouter' } },
          routing: { zdrOnly: true, providerOrder: ['novita'] },
          tuning: { maxOutputTokens: 777 },
        },
      });
      expect(await install([...ROSTER, twin]).companion({ vision: 'own-eyes-private' }).picture()).toEqual(['own-eyes']);
      expect(wire.requests[0]!.body).toMatchObject({ max_tokens: 777, provider: { zdr: true, order: ['novita'] } });
    });

    it('gives way to the next vision models when it fails', async () => {
      const { companion, usage } = install();
      fail('own-eyes');
      expect(await companion({ vision: 'own-eyes', chat: 'own-chat' }).picture()).toEqual(['own-eyes', 'eyes']);
      expect(usage.filter(row => row.status === 'success').map(row => row.slotKey)).toEqual(['eyes']);

      fail('eyes');
      expect(await companion().picture()).toEqual(['eyes', 'eyes-2']);
    });

    it('may be one that cannot see only once the picture has been put into words', async () => {
      const own = install().companion({ chat: 'own-chat' });
      fail('eyes', 'eyes-2');
      expect(await own.picture(LINKED_PICTURE)).toEqual(['eyes', 'eyes-2', 'own-chat']);
      expect(JSON.stringify(wire.requests.at(-1)!.body)).toContain(DESCRIPTION);

      expect(await own.picture()).toEqual(['eyes', 'eyes-2', 'own-eyes']);
      expect(JSON.stringify(wire.requests.at(-1)!.body)).toContain('data:image/png;base64,AQID');
    });

    it('still falls back to the chat lane when the roster\'s vision model serves both', async () => {
      const both = ROSTER
        .filter(entry => entry.id !== 'eyes-2')
        .map(entry => (entry.id === 'eyes' ? slot('eyes', ['vision'], { also: ['chat'], sees: true, rank: 3 }) : entry));
      fail('eyes');
      expect(await install(both).companion().picture(LINKED_PICTURE)).toEqual(['eyes', 'chat']);
    });
  });

  describe('on the other lanes', () => {
    it('is her choice for the lane', async () => {
      const { companion, usage } = install();
      const own = companion({ chat: 'own-chat', memory: 'eyes-2', background: 'own-eyes' });
      expect(await own.reflection()).toEqual(['eyes-2']);
      expect(await own.work()).toEqual(['own-eyes']);
      expect(usage.map(row => row.slotKey)).toEqual(['eyes-2', 'own-eyes']);
    });

    it('is never her choice for chat', async () => {
      const own = install().companion({ chat: 'own-chat' });
      expect(await own.reflection()).toEqual(['worker']);
      expect(await own.work()).toEqual(['worker']);
      expect(await own.text()).toEqual(['own-chat']);
    });

    it('is that of the worker for work with a picture', async () => {
      const { companion } = install();
      expect(await companion({ vision: 'own-eyes' }).work(SEEN)).toEqual(['worker']);
      expect(await companion({ vision: 'own-eyes', background: 'eyes-2' }).work(SEEN)).toEqual(['eyes-2']);
    });

    it('is the next of the lane when her choice fails', async () => {
      fail('own-eyes');
      expect(await install().companion({ memory: 'own-eyes' }).reflection()).toEqual(['own-eyes', 'worker']);
    });

    it('is the one a message names, before any choice', async () => {
      const model = 'anthropic/claude-sonnet-4.6';
      const named: Partial<SubstrateMessage> = {
        routing: { modelOverride: { provider: 'openrouter', model, purpose: 'chat' } },
      };
      const own = install().companion({ chat: 'own-chat', vision: 'own-eyes', background: 'eyes-2' });
      expect((await own.turn(named)).asked).toEqual([model]);
      expect((await own.turn({ ...SEEN, ...named })).asked).toEqual([model]);
      expect(await own.work(named)).toEqual([model]);
      expect(await own.text()).toEqual(['own-chat']);
    });
  });
});
