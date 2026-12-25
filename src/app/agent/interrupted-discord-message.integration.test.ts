// psfn-framework-pj8v1: a person's Discord message whose handling is cut off by
// a lost gateway connection is answered once by the next agent process. The
// gateway server, its socket, the agent's gateway client, the inbound pump and
// the PostgreSQL queue are real; only Discord and the model turn are stand-ins.
import { fromAny } from '@total-typescript/shoehorn';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayClient } from '../../boundary/gateway/client.js';
import { GatewayServer } from '../../boundary/gateway/server.js';
import { createSocketClient } from '../../boundary/gateway/transport.js';
import {
  CompanionAvailabilityRuntime,
  type InterruptedMessageAbandonReason,
} from '../../core/agent/companion-availability.js';
import { createNoopSatelliteRoutingPort } from '../../core/agent/satellite-adapter-port.js';
import { createPostgresPool } from '../../persistence/postgres.js';
import { PostgresCompanionAvailabilityStore } from '../../persistence/postgres/companion-availability-store.js';
import type { RecordedReply } from '../../core/session/recorded-reply.js';
import { ChannelSendRefusedError } from '../../shared/channel-send-refused.js';
import type { AgentResponse, SubstrateMessage } from '../../shared/contracts/runtime.js';
import { EventBus } from '../../shared/event-bus.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import type { SubstrateConfig } from '../../system/config/runtime-config-contracts.js';
import { testShadowIntakeScreening } from '../../test-support/intake-screening.js';
import {
  startPostgresTestHarness,
  type PostgresTestHarness,
} from '../../test-support/postgres-test-harness.js';
import { DISCORD_DELIVERY_FAILURE_NOTICE, DISCORD_TURN_FAILURE_NOTICE } from './discord-reply-delivery.js';
import { registerGatewayMessageHandlers } from './gateway-message-handlers.js';

const TEST_IMAGE = 'postgres:16-alpine';
const INTEGRATION_TIMEOUT_MS = 120_000;
const COMPANION_ID = createCompanionId('11111111-1111-4111-8111-111111111111');
const ROOM = 'example-room';
const MAX_AGE_MS = 60 * 60_000;
const MAX_ATTEMPTS = 3;

type Turn = (message: SubstrateMessage) => Promise<string>;

interface AgentProcess {
  client: GatewayClient;
  turns: SubstrateMessage[];
  audit: ReturnType<typeof vi.fn>;
  abandoned: Array<{ id: string; reason: InterruptedMessageAbandonReason }>;
  runtime: CompanionAvailabilityRuntime;
  store: PostgresCompanionAvailabilityStore;
}

let harness: PostgresTestHarness | undefined;
beforeAll(async () => {
  harness = await startPostgresTestHarness({ image: TEST_IMAGE });
}, INTEGRATION_TIMEOUT_MS);
afterAll(async () => { await harness?.stop(); }, INTEGRATION_TIMEOUT_MS);

function person(id: string, overrides: Partial<SubstrateMessage> = {}): SubstrateMessage {
  return {
    id,
    channelId: ROOM,
    channelType: 'discord',
    authorId: 'person-1',
    authorName: 'Example Person',
    content: `text of ${id}`,
    timestamp: new Date(),
    routing: { source: 'discord', responseMode: 'respond' },
    ...overrides,
  };
}

const answer: Turn = async message => `answer to ${message.id}`;
/** A turn that ends only the way a real one does: when the connection it runs on closes. */
const cutOff = (process: () => AgentProcess): Turn => async () => {
  await vi.waitFor(() => { expect(process().client.isConnected()).toBe(false); }, { timeout: 10_000 });
  throw new Error('Gateway connection closed');
};

describe('interrupted Discord message recovery', () => {
  let root: string;
  let databaseUrl: string;
  let server: GatewayServer;
  let sent: string[];
  let sendText: (text: string, channelId: string) => Promise<void>;
  let clock: number;
  let recordedReplies: Map<string, RecordedReply>;
  let agents: AgentProcess[];
  let inspector: ReturnType<typeof createPostgresPool>;

  function startGateway(): void {
    server = new GatewayServer({
      socketPath: join(root, 'gateway.sock'),
      companionId: COMPANION_ID,
      llmProvider: fromAny({}),
      embeddingService: fromAny({}),
      discordAdapter: fromAny({
        id: 'discord',
        outbound: {
          textChunkLimit: 2000,
          sendText: async (ctx: { channelId: string }, text: string) => sendText(text, ctx.channelId),
        },
      }),
      policyConfig: { workspacePath: root },
      intakeScreeningMode: 'shadow',
      intakeScreening: testShadowIntakeScreening(),
      sessionHmacKeyring: { activeVersion: 'v1', keys: { v1: 'test-only-session-secret' } },
      wyomingShardRouting: { enabled: false },
      eventBus: new EventBus(),
      approvalParentLabelProvider: () => 'Test Companion',
    });
    server.start();
  }

  async function startAgent(
    turn: Turn,
    options: { retryMs?: number; prepareStore?(store: PostgresCompanionAvailabilityStore): void } = {},
  ): Promise<AgentProcess> {
    const client = new GatewayClient(
      await createSocketClient({ socketPath: join(root, 'gateway.sock') }),
      1024,
    );
    await client.identifyAsAgent();
    const store = await PostgresCompanionAvailabilityStore.connect(databaseUrl);
    options.prepareStore?.(store);
    const abandoned: AgentProcess['abandoned'] = [];
    const runtime = new CompanionAvailabilityRuntime({
      store,
      project: async () => 'applied',
      queueReadBatchSize: 4,
      drainRetryDelayMs: options.retryMs ?? 60_000,
      returnContextMaxChars: 400,
      now: () => clock,
      interrupted: {
        maxAttempts: MAX_ATTEMPTS,
        maxAgeMs: MAX_AGE_MS,
        onAbandoned: (queued, reason) => { abandoned.push({ id: queued.message.id, reason }); },
      },
    });
    await runtime.initialize();
    const turns: SubstrateMessage[] = [];
    const audit = vi.fn();
    registerGatewayMessageHandlers(fromAny({
      eventBus: new EventBus(),
      gateway: client,
      agentLoop: {
        handleMessage: async (message: SubstrateMessage): Promise<AgentResponse> => {
          turns.push(message);
          return {
            content: await turn(message),
            channelId: message.channelId,
            metadata: { model: 'test', inputTokens: 1, outputTokens: 1, durationMs: 1 },
          };
        },
        waitForIdle: async () => {},
        findRecordedReply: (_channelId: string, id: string) => recordedReplies.get(id) ?? null,
      },
      shardManager: { delegateSatelliteSession: async () => { throw new Error('unused'); } },
      safeguardAuditTrail: { append: audit },
      satelliteRouting: createNoopSatelliteRoutingPort(),
      config: { companionId: COMPANION_ID } as SubstrateConfig,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      trackSessionActivity: vi.fn(),
      protectedMessageQueue: runtime,
      icpAppraisalContext: { reader: { getRecent: () => [] }, messageLimit: 6 },
      companionReplyBusyWaitMs: 1_000,
    }));
    await client.declareRuntimeReady();
    const agent = { client, turns, audit, abandoned, runtime, store };
    agents.push(agent);
    return agent;
  }

  function receive(message: SubstrateMessage): void {
    expect(server.notifyChannelMessage('discord', 'discord.message', {
      message: { ...message, timestamp: message.timestamp.toISOString() },
    })).toBe(1);
  }

  async function rows(): Promise<number> {
    const result = await inspector.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM companion_protected_message_queue',
    );
    return result.rows[0]?.n ?? -1;
  }

  async function phases(): Promise<Record<string, string>> {
    const result = await inspector.query<{ message_id: string; phase: string }>(
      'SELECT message_id, phase FROM companion_protected_message_queue ORDER BY sequence',
    );
    return Object.fromEntries(result.rows.map(row => [row.message_id, row.phase]));
  }

  /** Everything a started agent took over is finished. */
  async function drained(agent: AgentProcess): Promise<void> {
    await agent.runtime.waitForDrain();
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'psfn-interrupted-message-'));
    databaseUrl = (await harness!.createDatabase()).databaseUrl;
    inspector = createPostgresPool(databaseUrl, { applicationName: 'inspector', allowExitOnIdle: true, max: 1 });
    sent = [];
    sendText = async text => { sent.push(text); };
    clock = 1_000_000;
    recordedReplies = new Map();
    agents = [];
    startGateway();
  });

  afterEach(async () => {
    for (const agent of agents) {
      agent.client.destroy();
      // Not awaited: a killed process never finishes the turn it was on.
      void agent.runtime.stop();
      await agent.store.close();
    }
    await inspector.end();
    await server.stop();
    await rm(root, { recursive: true, force: true });
  });

  it('answers once after the gateway restarted, and not again after another restart', async () => {
    const first: AgentProcess = await startAgent(cutOff(() => first));
    receive(person('m1'));
    await vi.waitFor(() => { expect(first.turns).toHaveLength(1); });
    await server.stop();
    await vi.waitFor(() => {
      expect(first.audit).toHaveBeenCalledWith('discord.message.interrupted', expect.objectContaining({
        messageId: 'm1', replyStarted: false,
      }));
    });
    expect(sent).toEqual([]);

    startGateway();
    const second = await startAgent(answer);
    await vi.waitFor(() => { expect(sent).toEqual(['answer to m1']); });
    await drained(second);
    expect(second.turns[0]?.routing?.redelivered).toBe(true);
    expect(await rows()).toBe(0);

    second.client.destroy();
    const third = await startAgent(answer);
    await drained(third);
    expect(third.turns).toEqual([]);
    expect(sent).toEqual(['answer to m1']);
  });

  it('answers once after only the agent was killed', async () => {
    const first: AgentProcess = await startAgent(() => new Promise<string>(() => {}));
    receive(person('m1'));
    await vi.waitFor(() => { expect(first.turns).toHaveLength(1); });
    first.client.destroy();

    const second = await startAgent(answer);
    await vi.waitFor(() => { expect(sent).toEqual(['answer to m1']); });
    await drained(second);
    expect(await rows()).toBe(0);
  });

  it('answers the interrupted message before a newer one of the same person, each once', async () => {
    const first: AgentProcess = await startAgent(() => new Promise<string>(() => {}));
    receive(person('m1'));
    await vi.waitFor(() => { expect(first.turns).toHaveLength(1); });
    first.client.destroy();

    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const second = await startAgent(async message => {
      if (message.id === 'm1') await held;
      return await answer(message);
    });
    await vi.waitFor(() => { expect(second.turns).toHaveLength(1); });
    receive(person('m2'));
    release();
    await vi.waitFor(() => { expect(sent).toEqual(['answer to m1', 'answer to m2']); });
    await vi.waitFor(async () => { expect(await rows()).toBe(0); });
  });

  it('answers a bundle of messages once, as the bundle', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const first: AgentProcess = await startAgent(async message => {
      if (message.id !== 'm1') return await new Promise<string>(() => {});
      await held;
      return await answer(message);
    });
    receive(person('m1'));
    await vi.waitFor(() => { expect(first.turns).toHaveLength(1); });
    receive(person('m2'));
    receive(person('m3'));
    await vi.waitFor(async () => { expect(await rows()).toBe(3); });
    release();
    await vi.waitFor(() => { expect(first.turns).toHaveLength(2); });
    first.client.destroy();

    const second = await startAgent(answer);
    await vi.waitFor(() => { expect(sent).toEqual(['answer to m1', 'answer to m3']); });
    await drained(second);
    expect(second.turns.map(turn => turn.content)).toEqual(['text of m2\ntext of m3']);
    expect(await rows()).toBe(0);
  });

  it('does not repeat a reply that was sent but never acknowledged, and records it', async () => {
    sendText = async text => {
      sent.push(text);
      await new Promise<void>(() => {});
    };
    const first = await startAgent(answer);
    receive(person('m1'));
    await vi.waitFor(() => { expect(sent).toEqual(['answer to m1']); });
    first.client.destroy();

    sendText = async text => { sent.push(text); };
    const second = await startAgent(answer);
    await vi.waitFor(() => {
      expect(second.abandoned).toEqual([{ id: 'm1', reason: 'reply_may_be_delivered' }]);
    });
    await drained(second);
    expect(second.turns).toEqual([]);
    expect(sent).toEqual(['answer to m1']);
    expect(await rows()).toBe(0);
  });

  it('sends a reply that was finished but not begun to send as it was recorded', async () => {
    const first: AgentProcess = await startAgent(async message => {
      recordedReplies.set(message.id, { content: 'the recorded answer', attachmentNames: [] });
      return await cutOff(() => first)(message).catch(() => 'the recorded answer');
    });
    receive(person('m1'));
    await vi.waitFor(() => { expect(first.turns).toHaveLength(1); });
    await server.stop();
    await vi.waitFor(() => {
      expect(first.audit).toHaveBeenCalledWith('discord.message.interrupted', expect.anything());
    });

    startGateway();
    const second = await startAgent(answer);
    await vi.waitFor(() => { expect(sent).toEqual(['the recorded answer']); });
    await drained(second);
    expect(second.turns).toEqual([]);
  });

  it('gives up on a message that is too old', async () => {
    const first: AgentProcess = await startAgent(() => new Promise<string>(() => {}));
    receive(person('m1'));
    await vi.waitFor(() => { expect(first.turns).toHaveLength(1); });
    first.client.destroy();

    clock += MAX_AGE_MS + 1;
    const second = await startAgent(answer);
    await vi.waitFor(() => { expect(second.abandoned).toEqual([{ id: 'm1', reason: 'too_old' }]); });
    expect(second.turns).toEqual([]);
    expect(sent).toEqual([]);
    expect(await rows()).toBe(0);
  });

  it('gives up on a message that every process stops on', async () => {
    const never: Turn = () => new Promise<string>(() => {});
    let current = await startAgent(never);
    receive(person('m1'));
    for (let interruption = 1; interruption <= MAX_ATTEMPTS; interruption += 1) {
      await vi.waitFor(() => { expect(current.turns).toHaveLength(1); });
      current.client.destroy();
      current = await startAgent(never);
    }
    await vi.waitFor(() => {
      expect(current.abandoned).toEqual([{ id: 'm1', reason: 'too_many_attempts' }]);
    });
    expect(current.turns).toEqual([]);
    expect(await rows()).toBe(0);
  });

  /** One message is taken by a process that is killed during its turn. */
  async function interruptOne(): Promise<void> {
    const first = await startAgent(() => new Promise<string>(() => {}));
    receive(person('m1'));
    await vi.waitFor(() => { expect(first.turns).toHaveLength(1); });
    first.client.destroy();
  }

  const refuse = async (): Promise<void> => {
    throw new ChannelSendRefusedError(new Error('not logged in'));
  };

  it('keeps an interrupted message while the restarted gateway cannot send yet, then answers once', async () => {
    await interruptOne();
    let refusals = 0;
    sendText = async () => { refusals += 1; await refuse(); };
    const second = await startAgent(answer, { retryMs: 300 });
    await vi.waitFor(() => { expect(refusals).toBeGreaterThanOrEqual(2); });
    sendText = async text => { sent.push(text); };
    await vi.waitFor(async () => { expect(await rows()).toBe(0); });
    expect(sent).toEqual(['answer to m1']);
    expect(second.turns).toHaveLength(1);
    expect(second.abandoned).toEqual([]);
  });

  it('keeps a live message whose reply was refused, and answers it before a newer one', async () => {
    let refusals = 0;
    sendText = async () => { refusals += 1; await refuse(); };
    const agent = await startAgent(answer, { retryMs: 300 });
    receive(person('m1'));
    await vi.waitFor(() => { expect(refusals).toBeGreaterThanOrEqual(2); });
    sendText = async text => { sent.push(text); };
    receive(person('m2'));
    await vi.waitFor(() => { expect(sent).toEqual(['answer to m1', 'answer to m2']); });
    await vi.waitFor(async () => { expect(await rows()).toBe(0); });
    expect(agent.turns.map(turn => turn.id)).toEqual(['m1', 'm2']);
  });

  it('gives up on record when every attempt is refused', async () => {
    sendText = refuse;
    const agent = await startAgent(answer, { retryMs: 10 });
    receive(person('m1'));
    await vi.waitFor(() => {
      expect(agent.abandoned).toEqual([{ id: 'm1', reason: 'too_many_attempts' }]);
    });
    await vi.waitFor(async () => { expect(await rows()).toBe(0); });
    expect(sent).toEqual([]);
  });

  it('gives up on record at once when Discord refuses the channel for good', async () => {
    sendText = async () => {
      throw new ChannelSendRefusedError(new Error('Missing Permissions'), { permanent: true });
    };
    const agent = await startAgent(answer);
    receive(person('m1'));
    await vi.waitFor(() => {
      expect(agent.abandoned).toEqual([{ id: 'm1', reason: 'send_refused' }]);
    });
    await vi.waitFor(async () => { expect(await rows()).toBe(0); });
    expect(agent.turns).toHaveLength(1);
  });

  it('gives up at once on a recovered message that the channel refuses for good', async () => {
    await interruptOne();
    sendText = async () => {
      throw new ChannelSendRefusedError(new Error('Missing Permissions'), { permanent: true });
    };
    const second = await startAgent(answer);
    await vi.waitFor(() => {
      expect(second.abandoned).toEqual([{ id: 'm1', reason: 'send_refused' }]);
    });
    await vi.waitFor(async () => { expect(await rows()).toBe(0); });
    expect(second.turns).toHaveLength(1);
  });

  it('gives up at once when the turn failed and the channel refuses the notice for good', async () => {
    sendText = async () => {
      throw new ChannelSendRefusedError(new Error('Missing Permissions'), { permanent: true });
    };
    const agent = await startAgent(async () => { throw new Error('model unavailable'); });
    receive(person('m1'));
    await vi.waitFor(() => {
      expect(agent.abandoned).toEqual([{ id: 'm1', reason: 'send_refused' }]);
    });
    await vi.waitFor(async () => { expect(await rows()).toBe(0); });
  });

  /** Refuses every send to `ROOM` for now; the other rooms work. */
  const refuseRoom = async (text: string, channelId: string): Promise<void> => {
    if (channelId === ROOM) await refuse();
    sent.push(text);
  };

  it('answers other channels while a refused message waits for its retry', async () => {
    sendText = refuseRoom;
    const agent = await startAgent(answer);
    receive(person('m1'));
    await vi.waitFor(async () => { expect(await phases()).toEqual({ m1: 'interrupted' }); });
    // More newer messages of the refused channel than the drain reads at once.
    const held = ['m2', 'm3', 'm4', 'm5', 'm6'];
    for (const id of held) receive(person(id));
    await vi.waitFor(async () => { expect(await rows()).toBe(6); });
    receive(person('o1', { channelId: 'other-room' }));
    await vi.waitFor(() => { expect(sent).toEqual(['answer to o1']); });
    expect(agent.turns.map(turn => turn.id)).toEqual(['m1', 'o1']);
    expect(agent.turns[1]?.routing?.protectedTimeReturn).toBeUndefined();
    expect(await rows()).toBe(6);
  });

  it('drains the protected-time messages of other channels past a refused one, in order', async () => {
    sendText = refuseRoom;
    const agent = await startAgent(answer);
    const lease = await agent.runtime.begin('do_not_disturb');
    for (const id of ['m1', 'm2', 'm3', 'm4', 'm5']) receive(person(id));
    receive(person('o1', { channelId: 'other-room' }));
    receive(person('p1', { channelId: 'third-room' }));
    receive(person('o2', { channelId: 'other-room' }));
    await vi.waitFor(async () => { expect(await rows()).toBe(8); });
    clock += 1;
    await lease.release();
    await vi.waitFor(() => {
      expect(sent).toEqual(['answer to o1', 'answer to p1', 'answer to o2']);
    });
    expect(agent.turns.map(turn => turn.id)).toEqual(['m1', 'o1', 'p1', 'o2']);
    expect(agent.turns[1]?.routing?.protectedTimeReturn).toMatchObject({ unavailableSinceMs: 1_000_000 });
  });

  it('keeps the order of a channel when its retry falls due during the turn of another channel', async () => {
    let refusals = 0;
    sendText = async (text, channelId) => {
      // The reply to m1 and the notice about it.
      if (channelId === ROOM && refusals < 2) {
        refusals += 1;
        await refuse();
      }
      sent.push(text);
    };
    const agent = await startAgent(async message => {
      if (message.id === 'o1') await new Promise(resolve => { setTimeout(resolve, 200); });
      return await answer(message);
    }, { retryMs: 50 });
    const lease = await agent.runtime.begin('do_not_disturb');
    receive(person('m1'));
    receive(person('o1', { channelId: 'other-room' }));
    receive(person('m2'));
    await vi.waitFor(async () => { expect(await rows()).toBe(3); });
    await lease.release();
    await vi.waitFor(() => {
      expect(sent).toEqual(['answer to o1', 'answer to m1', 'answer to m2']);
    });
  });

  it('keeps a new message of any channel behind the messages that waited for protected time', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const agent = await startAgent(async message => {
      if (message.id === 'm1') await held;
      return await answer(message);
    });
    const lease = await agent.runtime.begin('do_not_disturb');
    receive(person('m1'));
    receive(person('p1', { channelId: 'third-room' }));
    await vi.waitFor(async () => { expect(await rows()).toBe(2); });
    clock += 1;
    await lease.release();
    await vi.waitFor(() => { expect(agent.turns).toHaveLength(1); });
    clock += 1;
    receive(person('o1', { channelId: 'other-room' }));
    await vi.waitFor(async () => { expect(await rows()).toBe(3); });
    release();
    await vi.waitFor(() => {
      expect(sent).toEqual(['answer to m1', 'answer to p1', 'answer to o1']);
    });
    expect(agent.turns.map(turn => turn.routing?.protectedTimeReturn?.queuedCount))
      .toEqual([1, 1, undefined]);
  });

  it('mentions no protected time to a message that only waited behind a recovered one', async () => {
    await interruptOne();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const second = await startAgent(async message => {
      if (message.id === 'm1') await held;
      return await answer(message);
    });
    await vi.waitFor(() => { expect(second.turns).toHaveLength(1); });
    receive(person('m2'));
    await vi.waitFor(async () => { expect(await rows()).toBe(2); });
    release();
    await vi.waitFor(() => { expect(sent).toEqual(['answer to m1', 'answer to m2']); });
    expect(second.turns.map(turn => turn.routing?.protectedTimeReturn)).toEqual([undefined, undefined]);
  });

  it('still mentions protected time that ended before a restart', async () => {
    const first = await startAgent(() => new Promise<string>(() => {}));
    const lease = await first.runtime.begin('do_not_disturb');
    receive(person('w1', { channelId: 'other-room' }));
    receive(person('w2'));
    await vi.waitFor(async () => { expect(await rows()).toBe(2); });
    clock += 1;
    await lease.release();
    await vi.waitFor(() => { expect(first.turns).toHaveLength(1); });
    first.client.destroy();
    const second = await startAgent(answer);
    await vi.waitFor(() => { expect(sent).toHaveLength(2); });
    expect(second.turns[1]).toMatchObject({ id: 'w2', routing: { protectedTimeReturn: { queuedCount: 1 } } });
  });

  it('finishes every message of a bundle that could not be stored as one', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const first = await startAgent(async message => {
      if (message.id === 'm1') await held;
      return await answer(message);
    }, {
      prepareStore: store => {
        store.absorbHandling = async () => { throw new Error('database unavailable'); };
      },
    });
    receive(person('m1'));
    await vi.waitFor(() => { expect(first.turns).toHaveLength(1); });
    receive(person('m2'));
    receive(person('m3'));
    receive(person('m4'));
    await vi.waitFor(async () => { expect(await rows()).toBe(4); });
    release();
    await vi.waitFor(() => { expect(sent).toEqual(['answer to m1', DISCORD_TURN_FAILURE_NOTICE]); });
    await vi.waitFor(async () => { expect(await phases()).toEqual({}); });
    first.client.destroy();
    const second = await startAgent(answer);
    await drained(second);
    expect(second.turns).toEqual([]);
  });

  it('gives up on record when a failed send may have delivered the reply', async () => {
    sendText = async () => { throw new Error('socket hang up'); };
    const agent = await startAgent(answer, { retryMs: 10 });
    receive(person('m1'));
    await vi.waitFor(() => {
      expect(agent.abandoned).toEqual([{ id: 'm1', reason: 'reply_may_be_delivered' }]);
    });
    await vi.waitFor(async () => { expect(await rows()).toBe(0); });
    expect(agent.turns).toHaveLength(1);
  });

  it('tries again in the same process when the turn and the failure notice both fail', async () => {
    await interruptOne();
    sendText = refuse;
    let broken = true;
    const second = await startAgent(async message => {
      if (broken) throw new Error('model unavailable');
      return await answer(message);
    }, { retryMs: 300 });
    await vi.waitFor(() => {
      expect(second.audit).toHaveBeenCalledWith('discord.message.failure_notice', expect.objectContaining({
        messageId: 'm1', delivered: false,
      }));
    });
    broken = false;
    sendText = async text => { sent.push(text); };
    await vi.waitFor(async () => { expect(await rows()).toBe(0); });
    expect(sent).toEqual(['answer to m1']);
    expect(second.turns).toHaveLength(2);
  });

  it('counts the attempts, but not the protected time, of a message that first waited', async () => {
    const never: Turn = () => new Promise<string>(() => {});
    let current = await startAgent(never);
    const lease = await current.runtime.begin('do_not_disturb');
    receive(person('w1'));
    await vi.waitFor(async () => { expect(await rows()).toBe(1); });
    clock += 2 * MAX_AGE_MS;
    await lease.release();
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      await vi.waitFor(() => { expect(current.turns).toHaveLength(1); });
      expect(current.turns[0]?.routing?.redelivered).toBe(attempt > 1 ? true : undefined);
      current.client.destroy();
      current = await startAgent(never);
    }
    await vi.waitFor(() => {
      expect(current.abandoned).toEqual([{ id: 'w1', reason: 'too_many_attempts' }]);
    });
    expect(current.turns).toEqual([]);
    expect(await rows()).toBe(0);
  });

  it('gives up on a message that waited first once it is too old since its first attempt', async () => {
    const first = await startAgent(() => new Promise<string>(() => {}));
    const lease = await first.runtime.begin('do_not_disturb');
    receive(person('w1'));
    await vi.waitFor(async () => { expect(await rows()).toBe(1); });
    await lease.release();
    await vi.waitFor(() => { expect(first.turns).toHaveLength(1); });
    first.client.destroy();
    clock += MAX_AGE_MS + 1;
    const second = await startAgent(answer);
    await vi.waitFor(() => { expect(second.abandoned).toEqual([{ id: 'w1', reason: 'too_old' }]); });
    expect(sent).toEqual([]);
  });

  it('does not count protected time after a takeover as age', async () => {
    await interruptOne();
    sendText = refuse;
    const second = await startAgent(answer);
    await vi.waitFor(() => { expect(second.turns).toHaveLength(1); });
    await drained(second);
    const lease = await second.runtime.begin('do_not_disturb');
    clock += 2 * MAX_AGE_MS;
    sendText = async text => { sent.push(text); };
    await lease.release();
    await vi.waitFor(() => { expect(sent).toEqual(['answer to m1']); });
    expect(second.abandoned).toEqual([]);
  });

  it('takes over again when the first takeover failed', async () => {
    await interruptOne();
    let failures = 0;
    const second = await startAgent(answer, {
      retryMs: 50,
      prepareStore: store => {
        const recover = store.recoverInterrupted.bind(store);
        store.recoverInterrupted = async () => {
          if (failures === 0) {
            failures += 1;
            throw new Error('database unavailable');
          }
          await recover();
        };
      },
    });
    await vi.waitFor(() => { expect(sent).toEqual(['answer to m1']); });
    receive(person('m2'));
    await vi.waitFor(() => { expect(sent).toEqual(['answer to m1', 'answer to m2']); });
    await vi.waitFor(async () => { expect(await rows()).toBe(0); });
    expect(failures).toBe(1);
    expect(second.turns.map(turn => turn.id)).toEqual(['m1', 'm2']);
  });

  it('answers after a restart when the connection closed before the marked reply was sent', async () => {
    const first: AgentProcess = await startAgent(answer, {
      prepareStore: store => {
        const mark = store.markReplyBegun.bind(store);
        store.markReplyBegun = async queued => {
          const marked = await mark(queued);
          await server.stop();
          await vi.waitFor(() => { expect(first.client.isConnected()).toBe(false); });
          return marked;
        };
      },
    });
    receive(person('m1'));
    await vi.waitFor(() => {
      expect(first.audit).toHaveBeenCalledWith('discord.message.interrupted', expect.objectContaining({
        messageId: 'm1', replyStarted: false,
      }));
    });
    // As in production, where the queue store outlives the turn at shutdown.
    await new Promise(resolve => { setTimeout(resolve, 100); });
    startGateway();
    const second = await startAgent(answer);
    await vi.waitFor(() => { expect(sent).toEqual(['answer to m1']); });
    expect(second.abandoned).toEqual([]);
  });

  it('uses up no attempts in a process that has lost its gateway', async () => {
    const first: AgentProcess = await startAgent(cutOff(() => first), { retryMs: 20 });
    receive(person('m1'));
    await vi.waitFor(() => { expect(first.turns).toHaveLength(1); });
    await server.stop();
    await vi.waitFor(() => {
      expect(first.audit).toHaveBeenCalledWith('discord.message.interrupted', expect.anything());
    });
    // A slow shutdown: many retry delays pass before the process ends.
    await new Promise(resolve => { setTimeout(resolve, 400); });
    const { rows: [row] } = await inspector.query<{ phase: string; attempts: number }>(
      'SELECT phase, attempts FROM companion_protected_message_queue',
    );
    expect(row).toEqual({ phase: 'interrupted', attempts: 1 });

    startGateway();
    await startAgent(answer);
    await vi.waitFor(() => { expect(sent).toEqual(['answer to m1']); });
    expect(first.abandoned).toEqual([]);
  });

  it('tells the person and records it when a recorded reply had attachments', async () => {
    await interruptOne();
    recordedReplies.set('m1', { content: 'here is the picture', attachmentNames: ['picture.png'] });
    const second = await startAgent(answer);
    await vi.waitFor(() => {
      expect(sent).toEqual([`here is the picture\n\n${DISCORD_DELIVERY_FAILURE_NOTICE}`]);
    });
    expect(second.audit).toHaveBeenCalledWith('discord.message.recorded_attachments_lost', {
      channelId: ROOM, messageId: 'm1', attachmentNames: ['picture.png'],
    });
  });

  it('lets no transition of an earlier attempt touch a message that was taken over', async () => {
    const store = await PostgresCompanionAvailabilityStore.connect(databaseUrl);
    try {
      const old = await store.acceptHandling(person('m1'), 1);
      await store.recoverInterrupted();
      const [pending] = await store.listPending(1, []);
      const current = await store.beginHandling(pending!, 2);
      expect(current).toMatchObject({ phase: 'handling', attempts: 2, firstHandledAtMs: 1 });
      expect(await store.markReplyBegun(old!)).toBe(false);
      expect(await store.remove(old!)).toBe(false);
      await store.releaseHandling(old!);
      expect(await store.listPending(1, [])).toEqual([]);
      expect(await store.markReplyBegun(current!)).toBe(true);
    } finally {
      await store.close();
    }
  });

  it('does not answer again when the person was told that the reply failed', async () => {
    const first = await startAgent(async () => { throw new Error('model refused'); });
    receive(person('m1'));
    await vi.waitFor(() => { expect(sent).toEqual([DISCORD_TURN_FAILURE_NOTICE]); });
    await vi.waitFor(async () => { expect(await rows()).toBe(0); });
    first.client.destroy();

    const second = await startAgent(answer);
    await drained(second);
    expect(second.turns).toEqual([]);
    expect(sent).toEqual([DISCORD_TURN_FAILURE_NOTICE]);
  });

  it('keeps no record of a message from another machine', async () => {
    const first: AgentProcess = await startAgent(() => new Promise<string>(() => {}));
    receive(person('b1', { routing: { source: 'discord', authorIsMachineIntelligence: true } }));
    await vi.waitFor(() => { expect(first.turns).toHaveLength(1); });
    expect(await rows()).toBe(0);
  });
});
