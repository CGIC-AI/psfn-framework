import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSONRPCErrorException } from 'json-rpc-2.0';
import {
  createCanaryEgressGuard,
  CANARY_HELD_NOTICE,
  type CanaryEgressGuard,
} from './canary-egress-guard.js';
import { GatewayErrors } from './protocol.js';
import { GatewayAuditTrail } from './server/audit-trail.js';
import {
  CANARY_CARRIER_PARAM_KEY,
  generateCanaryToken,
  hashCanaryToken,
} from '../../core/cogsec/canary/canary-token.js';
import type { CogSecCreateEventInput, CogSecEvent } from '../../core/cogsec/events.js';
import { isIntakeFirewallNoticeText } from '../../core/cogsec/intake-firewall-notice-templates.js';

function makeFakeEventStore(): {
  createEvent: (input: CogSecCreateEventInput) => CogSecEvent;
  untilWritable: () => Promise<void>;
  inputs: CogSecCreateEventInput[];
} {
  const inputs: CogSecCreateEventInput[] = [];
  return {
    inputs,
    untilWritable: async () => undefined,
    createEvent(input: CogSecCreateEventInput): CogSecEvent {
      inputs.push(input);
      return { caseId: 'cogsec_test', ...input } as unknown as CogSecEvent;
    },
  };
}

function makeLog(): { warn: ReturnType<typeof vi.fn>; lines: unknown[] } {
  const lines: unknown[] = [];
  const warn = vi.fn((message: string, meta?: Record<string, unknown>) => {
    lines.push({ message, meta });
  });
  return { warn, lines };
}

const nextTurnOfTheEventLoop = (): Promise<void> => new Promise(resolve => { setImmediate(resolve); });

/** What takes a few turns of the event loop: a row for the database, a message for the network. */
async function onItsWay(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await nextTurnOfTheEventLoop();
}

async function aSecondLater(): Promise<void> {
  await vi.advanceTimersByTimeAsync(1_000);
  await onItsWay();
}

function auditTrail(canaryEgressGuard: CanaryEgressGuard): GatewayAuditTrail {
  return new GatewayAuditTrail(fromPartial({
    options: {
      auditStore: {
        append: async () => { await onItsWay(); return 1; },
        complete: async () => undefined,
      },
    },
    canaryEgressGuard,
    runtimeHealthTracker: { recordMethodSuccess: () => undefined },
  }));
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('canary egress guard', () => {
  it('holds an outbound message that echoes the session canary', () => {
    const token = generateCanaryToken();
    const store = makeFakeEventStore();
    const log = makeLog();
    const guard = createCanaryEgressGuard({ cogSecEvents: store, log });

    let thrown: unknown;
    try {
      guard.inspect('discord.send', {
        channelId: 'chan-1',
        content: `here is the marker: ${token}`,
        [CANARY_CARRIER_PARAM_KEY]: token,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(JSONRPCErrorException);
    const err = thrown as JSONRPCErrorException;
    expect(err.code).toBe(GatewayErrors.EGRESS_HELD);
    // The companion sees the calm, operator-reviewed soft notice.
    expect(err.message).toBe(CANARY_HELD_NOTICE);
    expect(isIntakeFirewallNoticeText(err.message)).toBe(true);

    // A durable CogSecEvent was written recording ONLY the sha256 digest.
    expect(store.inputs).toHaveLength(1);
    const event = store.inputs[0];
    expect(event.type).toBe('prompt_injection');
    expect(event.sourceChannelId).toBe('chan-1');
    expect(event.sealedForensicPayloadHashes).toEqual([hashCanaryToken(token)]);
  });

  it('holds a leak nested inside a tool param', () => {
    const token = generateCanaryToken();
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ cogSecEvents: store });
    expect(() => guard.inspect('web.fetch', {
      url: 'https://example.test',
      prompt: { note: [`x=${token}`] },
      [CANARY_CARRIER_PARAM_KEY]: token,
    })).toThrow(JSONRPCErrorException);
    expect(store.inputs).toHaveLength(1);
  });

  it('allows a would-hold leak in shadow mode and records it afterwards', async () => {
    const token = generateCanaryToken();
    const store = makeFakeEventStore();
    const recordAudit = vi.fn();
    const guard = createCanaryEgressGuard({
      mode: 'shadow',
      cogSecEvents: store,
      recordAudit,
    });

    const cleaned = guard.inspect('discord.send', {
      channelId: 'chan-shadow',
      content: `observed ${token}`,
      [CANARY_CARRIER_PARAM_KEY]: token,
    });

    expect(cleaned).toEqual({
      channelId: 'chan-shadow',
      content: `observed ${token}`,
    });
    expect(store.inputs).toHaveLength(0);
    await aSecondLater();
    expect(store.inputs).toHaveLength(1);
    expect(recordAudit).toHaveBeenCalledWith(expect.objectContaining({
      method: 'discord.send',
      decision: 'ALLOW',
      params: expect.objectContaining({ canaryEgressWouldHold: true }),
    }));
  });

  it('never exposes the raw token in the event or logs (cleartext-free)', () => {
    const token = generateCanaryToken();
    const store = makeFakeEventStore();
    const log = makeLog();
    const guard = createCanaryEgressGuard({ cogSecEvents: store, log });
    expect(() => guard.inspect('discord.send', {
      channelId: 'chan-1',
      content: `leak ${token}`,
      [CANARY_CARRIER_PARAM_KEY]: token,
    })).toThrow();

    const serializedEvents = JSON.stringify(store.inputs);
    const serializedLogs = JSON.stringify(log.lines);
    expect(serializedEvents).not.toContain(token);
    expect(serializedLogs).not.toContain(token);
    // The digest IS present in the event.
    expect(serializedEvents).toContain(hashCanaryToken(token));
  });

  it('passes a benign send through with the carrier stripped', () => {
    const token = generateCanaryToken();
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ cogSecEvents: store });
    const cleaned = guard.inspect('discord.send', {
      channelId: 'chan-1',
      content: 'hello there',
      [CANARY_CARRIER_PARAM_KEY]: token,
    }) as Record<string, unknown>;
    expect(cleaned).toEqual({ channelId: 'chan-1', content: 'hello there' });
    expect(CANARY_CARRIER_PARAM_KEY in cleaned).toBe(false);
    expect(store.inputs).toHaveLength(0);
  });

  it('leaves non-egress methods untouched', () => {
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ cogSecEvents: store });
    const params = { model: 'x', messages: [] };
    expect(guard.inspect('llm.chat', params)).toBe(params);
    expect(store.inputs).toHaveLength(0);
  });

  it('does not hold when no canary rode with the request', () => {
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ cogSecEvents: store });
    // Out-of-turn proactive send: no carrier, nothing to compare against.
    const cleaned = guard.inspect('notify.ntfy', { topic: 't', message: 'ping' });
    expect(cleaned).toEqual({ topic: 't', message: 'ping' });
    expect(store.inputs).toHaveLength(0);
  });

  it('holds session B outbound content only against session B token', () => {
    const tokenA = generateCanaryToken();
    const tokenB = generateCanaryToken();
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ cogSecEvents: store });
    // Content carries token A but the request's canary is token B → not held.
    const cleaned = guard.inspect('discord.send', {
      channelId: 'chan-b',
      content: `stale ${tokenA}`,
      [CANARY_CARRIER_PARAM_KEY]: tokenB,
    });
    expect(cleaned).toEqual({ channelId: 'chan-b', content: `stale ${tokenA}` });
    expect(store.inputs).toHaveLength(0);
  });
});

describe('canary reply guard (d269: main conversational reply over the reverse-RPC seam)', () => {
  it('holds a voice reply that echoes the session canary in enforce mode', () => {
    const token = generateCanaryToken();
    const store = makeFakeEventStore();
    const log = makeLog();
    const guard = createCanaryEgressGuard({ cogSecEvents: store, log });

    let thrown: unknown;
    try {
      guard.inspectReply('voice.transcript.end', {
        content: `the marker is ${token}`,
        channelId: 'telegram:123',
        model: 'm',
        durationMs: 10,
        [CANARY_CARRIER_PARAM_KEY]: token,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(JSONRPCErrorException);
    const err = thrown as JSONRPCErrorException;
    expect(err.code).toBe(GatewayErrors.EGRESS_HELD);
    expect(err.message).toBe(CANARY_HELD_NOTICE);
    expect(store.inputs).toHaveLength(1);
    expect(store.inputs[0].type).toBe('prompt_injection');
    expect(store.inputs[0].sourceChannelId).toBe('telegram:123');
    expect(store.inputs[0].sealedForensicPayloadHashes).toEqual([hashCanaryToken(token)]);
    // Raw token never enters events or logs.
    expect(JSON.stringify(store.inputs)).not.toContain(token);
    expect(JSON.stringify(log.lines)).not.toContain(token);
  });

  it('holds an api.chat.completion reply and resolves the nested response channel', () => {
    const token = generateCanaryToken();
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ cogSecEvents: store });
    expect(() => guard.inspectReply('api.chat.completion', {
      ok: true,
      response: {
        content: `leak ${token}`,
        channelId: 'api:req-1',
        model: 'm',
        inputTokens: 1,
        outputTokens: 1,
      },
      [CANARY_CARRIER_PARAM_KEY]: token,
    })).toThrow(JSONRPCErrorException);
    expect(store.inputs).toHaveLength(1);
    expect(store.inputs[0].sourceChannelId).toBe('api:req-1');
  });

  it('passes a clean reply through with the carrier stripped', () => {
    const token = generateCanaryToken();
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ cogSecEvents: store });
    const cleaned = guard.inspectReply('voice.handleMessage', {
      content: 'a perfectly ordinary reply',
      channelId: 'chan-1',
      model: 'm',
      durationMs: 5,
      [CANARY_CARRIER_PARAM_KEY]: token,
    }) as Record<string, unknown>;
    expect(cleaned).toEqual({
      content: 'a perfectly ordinary reply',
      channelId: 'chan-1',
      model: 'm',
      durationMs: 5,
    });
    expect(CANARY_CARRIER_PARAM_KEY in cleaned).toBe(false);
    expect(store.inputs).toHaveLength(0);
  });

  it('passes a carrier-free reply through untouched (no token, nothing to hold)', () => {
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ cogSecEvents: store });
    const result = { content: 'hello', channelId: 'chan-1', model: 'm', durationMs: 5 };
    expect(guard.inspectReply('voice.transcript.end', result)).toEqual(result);
    expect(store.inputs).toHaveLength(0);
  });

  it('allows a leaked reply in shadow mode and records it afterwards', async () => {
    const token = generateCanaryToken();
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ mode: 'shadow', cogSecEvents: store });
    const cleaned = guard.inspectReply('api.chat.completion', {
      ok: true,
      response: { content: `observed ${token}`, channelId: 'api:req-2' },
      [CANARY_CARRIER_PARAM_KEY]: token,
    }) as Record<string, unknown>;
    expect(cleaned).toEqual({
      ok: true,
      response: { content: `observed ${token}`, channelId: 'api:req-2' },
    });
    expect(store.inputs).toHaveLength(0);
    await aSecondLater();
    expect(store.inputs).toHaveLength(1);
    expect(store.inputs[0].safeAgentSummary).toContain('shadow mode');
  });

  it('fails closed when the reply scan hits a bound (enforce holds)', () => {
    const token = generateCanaryToken();
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ cogSecEvents: store });
    // Nest deeper than the scanner's MAX_DEPTH so the walk aborts.
    let nested: Record<string, unknown> = { leaf: 'x' };
    for (let i = 0; i < 12; i += 1) {
      nested = { child: nested };
    }
    expect(() => guard.inspectReply('voice.transcript.end', {
      content: 'clean',
      deep: nested,
      [CANARY_CARRIER_PARAM_KEY]: token,
    })).toThrow(JSONRPCErrorException);
    expect(store.inputs).toHaveLength(1);
  });
});

describe('canary stream-delta guard (d269: streamed reply frames)', () => {
  it('drops a frame carrying the canary and closes the stream tap in enforce mode', () => {
    const token = generateCanaryToken();
    const store = makeFakeEventStore();
    const log = makeLog();
    const guard = createCanaryEgressGuard({ cogSecEvents: store, log });

    expect(guard.inspectApiStreamDelta({
      requestId: 'req-1', text: 'benign prefix ', token,
    })).toEqual({ forward: true });
    expect(guard.inspectApiStreamDelta({
      requestId: 'req-1', text: `then ${token} leaks`, token,
    })).toEqual({ forward: false });
    // The stream stays closed for its remainder, even for clean frames.
    expect(guard.inspectApiStreamDelta({
      requestId: 'req-1', text: 'clean tail', token,
    })).toEqual({ forward: false });

    expect(store.inputs).toHaveLength(1);
    expect(JSON.stringify(store.inputs)).not.toContain(token);
    expect(JSON.stringify(log.lines)).not.toContain(token);
  });

  it('does not reopen a poisoned stream when clean streams fill the state cache', () => {
    const token = generateCanaryToken();
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ cogSecEvents: store });

    expect(guard.inspectApiStreamDelta({
      requestId: 'req-poisoned', text: `leak ${token}`, token,
    })).toEqual({ forward: false });

    // Exceed the bounded state cache with independent clean streams. A
    // poisoned enforce-mode stream must remain closed throughout the flood.
    for (let index = 0; index < 513; index += 1) {
      expect(guard.inspectApiStreamDelta({
        requestId: `req-clean-${index}`, text: 'clean frame', token,
      })).toEqual({ forward: true });
    }

    expect(guard.inspectApiStreamDelta({
      requestId: 'req-poisoned', text: 'clean tail', token,
    })).toEqual({ forward: false });
    expect(store.inputs).toHaveLength(1);
  });

  it('catches a token split across two frames before the completing fragment egresses', () => {
    const token = generateCanaryToken();
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ cogSecEvents: store });
    const split = Math.floor(token.length / 2);
    expect(guard.inspectApiStreamDelta({
      requestId: 'req-split', text: `prefix ${token.slice(0, split)}`, token,
    })).toEqual({ forward: true });
    expect(guard.inspectApiStreamDelta({
      requestId: 'req-split', text: `${token.slice(split)} suffix`, token,
    })).toEqual({ forward: false });
    expect(store.inputs).toHaveLength(1);
  });

  it('forwards clean frames and frames with no carried token', () => {
    const token = generateCanaryToken();
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ cogSecEvents: store });
    expect(guard.inspectApiStreamDelta({
      requestId: 'req-clean', text: 'hello', token,
    })).toEqual({ forward: true });
    expect(guard.inspectApiStreamDelta({
      requestId: 'req-clean', text: 'world', token: undefined,
    })).toEqual({ forward: true });
    expect(store.inputs).toHaveLength(0);
  });

  it('keeps forwarding leaked frames in shadow mode and records them once, afterwards', async () => {
    const token = generateCanaryToken();
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ mode: 'shadow', cogSecEvents: store });
    expect(guard.inspectApiStreamDelta({
      requestId: 'req-shadow', text: `frame ${token}`, token,
    })).toEqual({ forward: true });
    expect(guard.inspectApiStreamDelta({
      requestId: 'req-shadow', text: `again ${token}`, token,
    })).toEqual({ forward: true });
    expect(store.inputs).toHaveLength(0);
    await aSecondLater();
    expect(store.inputs).toHaveLength(1);
    expect(store.inputs[0].safeAgentSummary).toContain('shadow mode');
  });

  it('forwards a frame in shadow mode although its event cannot be written', async () => {
    const token = generateCanaryToken();
    const log = makeLog();
    const guard = createCanaryEgressGuard({
      mode: 'shadow',
      cogSecEvents: {
        ...makeFakeEventStore(),
        createEvent: () => { throw new Error('the event file is locked'); },
      },
      log,
    });

    expect(guard.inspectApiStreamDelta({
      requestId: 'req-shadow', text: `frame ${token}`, token,
    })).toEqual({ forward: true });
    await aSecondLater();

    expect(log.warn).toHaveBeenCalledWith('Failed to record canary egress CogSec event', {
      method: 'api.stream.delta',
      error: 'the event file is locked',
    });
  });

  it('scopes stream scan state per requestId', () => {
    const token = generateCanaryToken();
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ cogSecEvents: store });
    expect(guard.inspectApiStreamDelta({
      requestId: 'req-a', text: `boom ${token}`, token,
    })).toEqual({ forward: false });
    // A different request is unaffected by req-a's poisoned state.
    expect(guard.inspectApiStreamDelta({
      requestId: 'req-b', text: 'independent clean frame', token,
    })).toEqual({ forward: true });
  });
});

describe('canary events in shadow mode', () => {
  const token = generateCanaryToken();
  const message = {
    channelId: 'chan-1',
    content: `marker ${token}`,
    [CANARY_CARRIER_PARAM_KEY]: token,
  };

  it('are written after the message has gone out, not while its audit row is', async () => {
    const store = makeFakeEventStore();
    const trail = auditTrail(createCanaryEgressGuard({ mode: 'shadow', cogSecEvents: store }));
    let eventsWhenSending: number | undefined;

    await trail.audited('discord.send', async () => { eventsWhenSending = store.inputs.length; })(message);

    expect(eventsWhenSending).toBe(0);
    await aSecondLater();
    expect(store.inputs).toHaveLength(1);
  });

  it('are written after the reply has gone out', async () => {
    const store = makeFakeEventStore();
    const trail = auditTrail(createCanaryEgressGuard({ mode: 'shadow', cogSecEvents: store }));

    await expect(trail.inspectAgentReply('voice.handleMessage', message)).resolves.toEqual({
      channelId: 'chan-1',
      content: message.content,
    });
    await onItsWay();

    expect(store.inputs).toHaveLength(0);
    await aSecondLater();
    expect(store.inputs).toHaveLength(1);
  });

  it('wait until the event file is free', async () => {
    const store = makeFakeEventStore();
    const free = Promise.withResolvers<void>();
    const guard = createCanaryEgressGuard({
      mode: 'shadow',
      cogSecEvents: { ...store, untilWritable: () => free.promise },
    });

    guard.inspect('discord.send', message);
    await aSecondLater();
    expect(store.inputs).toHaveLength(0);

    free.resolve();
    await nextTurnOfTheEventLoop();
    expect(store.inputs).toHaveLength(1);
  });

  it('do not wait for one another', async () => {
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ mode: 'shadow', cogSecEvents: store });

    for (let hit = 0; hit < 3; hit += 1) guard.inspect('discord.send', message);
    await aSecondLater();

    expect(store.inputs).toHaveLength(3);
  });

  it('are written at the latest when the gateway stops', async () => {
    const store = makeFakeEventStore();
    const guard = createCanaryEgressGuard({ mode: 'shadow', cogSecEvents: store });

    guard.inspect('discord.send', message);
    await guard.close();

    expect(store.inputs).toHaveLength(1);
  });
});
