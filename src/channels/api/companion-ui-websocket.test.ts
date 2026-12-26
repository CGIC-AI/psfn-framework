import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { CompanionUiWebSocketAdapter } from './companion-ui-websocket.js';
import { EventBus } from '../../shared/event-bus.js';
import { CompanionEventRelay } from '../backplane/companion-relay/relay.js';
import { encodeCompanionUiAudioChunk } from '../../shared/contracts/companion-ui-audio.js';
import type { EmbodimentActionPayload } from '../../shared/contracts/embodiment-action.js';
import type {
  CompanionUiAudioIngressCallbacks,
  CompanionUiAudioIngressSession,
} from '../../boundary/gateway/companion-ui-audio-ingress.js';
import type { CompanionUiSpeechSocket, GatewayCompanionUiSpeech } from '../../boundary/gateway/companion-ui-speech.js';

const companionId = '11111111-1111-4111-8111-111111111111';
const CONFIGURE = Buffer.from(JSON.stringify({
  schemaVersion: 1,
  type: 'session.configure',
  eventCapabilities: ['approvals.v2'],
}));

class FakeSocket extends EventEmitter {
  destroyed = false;
  written = '';
  write(value: string): boolean {
    this.written += value;
    return true;
  }
  destroy(): void {
    this.destroyed = true;
  }
}

class FakeWebSocket extends EventEmitter {
  readyState = WebSocket.OPEN;
  bufferedAmount = 0;
  sent: string[] = [];
  closeArgs: unknown[] = [];
  pings: Buffer[] = [];
  /** The device has lost its network: it answers nothing any more, and nothing says so. */
  vanished = false;
  ping(value: Buffer, _mask?: boolean, callback?: (error?: Error) => void): void {
    this.pings.push(value);
    callback?.();
    if (!this.vanished) this.emit('pong', value);
  }
  send(value: string, _options?: unknown, callback?: (error?: Error) => void): void {
    this.sent.push(value);
    callback?.();
  }
  pong(_value: Buffer, _mask?: boolean, callback?: (error?: Error) => void): void { callback?.(); }
  terminate(): void { this.readyState = WebSocket.CLOSED; this.emit('close'); }
  close(...args: unknown[]): void { this.closeArgs = args; this.readyState = WebSocket.CLOSED; this.emit('close'); }
}

function request(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  const headers: IncomingMessage['headers'] = {
    host: 'fleet.example.test',
    origin: 'https://fleet.example.test',
    cookie: `__Host-psfn_session=${'s'.repeat(43)}`,
  };
  return {
    url: `/companion-ui/companions/${companionId}/ws`,
    method: 'GET',
    headers,
    rawHeaders: Object.entries(headers).flatMap(([name, value]) => [name, String(value)]),
    socket: {} as IncomingMessage['socket'],
    ...overrides,
  } as IncomingMessage;
}

function fixture(options: { audio?: boolean; speech?: GatewayCompanionUiSpeech } = {}) {
  const eventBus = new EventBus();
  const eventRelay = new CompanionEventRelay({
    eventBus,
    defaultCompanionId: companionId,
    approvalBindingOf: () => ({ companionId }),
  });
  const webSocket = new FakeWebSocket();
  const handleUpgrade = vi.fn((_request, _socket, _head, callback) => callback(webSocket));
  const admission = {
    attachment: {
      deviceActor: { kind: 'browser_session', sessionRecordId: 'session-1', connectionId: 'connection-1' },
      actor: { kind: 'human', principalId: '33333333-3333-4333-8333-333333333333', companionId },
      channel: { source: 'server', id: 'companion-ui-thread:person', companionId },
    },
    physicalCeiling: {
      capabilities: [
        'text', ...(options.audio ? ['audio_input', 'speech_to_text'] : []), ...(options.speech ? ['audio_output'] : []),
      ],
      telemetryScopes: ['status'],
    },
    authorizationEventId: 'event-1',
  };
  const admitBrowserSession = vi.fn(async () => admission);
  const execute = vi.fn(async () => ({
    content: 'companion heard you',
    channelId: 'server-owned-channel',
    inputTokens: 2,
    outputTokens: 3,
  }));
  const audioIngress = options.audio ? createAudioIngressHarness() : undefined;
  const screenAudioTranscript = vi.fn(async (input: { transcript: string }) => (
    input.transcript === 'hello there' ? 'screened speech' : input.transcript
  ));
  const adapter = new CompanionUiWebSocketAdapter({
    canonicalOrigin: 'https://fleet.example.test',
    actionBroker: { admitBrowserSession, execute } as never,
    ...(audioIngress ? {
      audioIngress,
      screenAudioTranscript,
    } : {}),
    ...(options.speech ? { speech: options.speech } : {}),
    eventRelay,
    authorityPollMs: 60_000,
    createWebSocketServer: () => ({
      handleUpgrade,
      close: (callback: (error?: Error) => void) => callback(),
    }) as never,
  });
  return {
    adapter,
    admission,
    admitBrowserSession,
    eventBus,
    eventRelay,
    execute,
    handleUpgrade,
    webSocket,
    audioIngress,
    screenAudioTranscript,
  };
}

function createAudioIngressHarness() {
  let callbacks: CompanionUiAudioIngressCallbacks | undefined;
  const writePcm = vi.fn(async () => undefined);
  const stop = vi.fn(async () => undefined);
  const cancel = vi.fn(async () => undefined);
  const session: CompanionUiAudioIngressSession = { writePcm, stop, cancel };
  const start = vi.fn(async (next: CompanionUiAudioIngressCallbacks) => {
    callbacks = next;
    return session;
  });
  return {
    available: () => true,
    start,
    writePcm,
    stop,
    cancel,
    get callbacks() { return callbacks; },
  };
}

describe('CompanionUiWebSocketAdapter upgrade policy', () => {
  it('destroys an upgrade that waits for the authority before shutdown completes', async () => {
    const f = fixture();
    let releaseAdmission!: () => void;
    f.admitBrowserSession.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { releaseAdmission = resolve; });
      return f.admission;
    });
    const tcp = new FakeSocket();
    f.adapter.handleUpgrade(request(), tcp as unknown as Duplex, Buffer.alloc(0));
    await vi.waitFor(() => expect(releaseAdmission).toBeTypeOf('function'));

    await f.adapter.stop();
    expect(tcp.destroyed).toBe(true);

    releaseAdmission();
    await vi.waitFor(() => expect(f.webSocket.readyState).toBe(WebSocket.CLOSED));
  });

  it('has no address with a query, where a credential could end up in a log', async () => {
    const built = fixture();
    const socket = new FakeSocket();
    expect(built.adapter.handleUpgrade(
      request({ url: `/companion-ui/companions/${companionId}/ws?token=secret` }),
      socket as unknown as Duplex,
      Buffer.alloc(0),
    )).toBe(true);
    expect(socket.destroyed).toBe(true);
    expect(socket.written.startsWith('HTTP/1.1 404')).toBe(true);
    expect(built.admitBrowserSession).not.toHaveBeenCalled();
    await built.adapter.stop();
  });

  it('never lets a quiet connection look dead to a proxy, and stops with the connection', async () => {
    vi.useFakeTimers();
    const built = fixture();
    try {
      built.adapter.handleUpgrade(request(), new FakeSocket() as unknown as Duplex, Buffer.alloc(0));
      await vi.waitFor(() => expect(built.handleUpgrade).toHaveBeenCalledOnce());
      // Common proxies cut a connection that has carried nothing for 60 seconds, some after 50.
      for (let minute = 1; minute <= 3; minute += 1) {
        await vi.advanceTimersByTimeAsync(60_000);
        expect(built.webSocket.pings.length).toBeGreaterThanOrEqual(2 * minute);
      }

      built.webSocket.close();
      const pings = built.webSocket.pings.length;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(built.webSocket.pings).toHaveLength(pings);
    } finally {
      vi.useRealTimers();
      await built.adapter.stop();
    }
  });

  it('does not count a page that has vanished without a word as a screen that shows her, and hangs up on nobody', async () => {
    vi.useFakeTimers();
    const built = fixture();
    built.admission.physicalCeiling.telemetryScopes.push('emotion');
    try {
      built.adapter.handleUpgrade(request(), new FakeSocket() as unknown as Duplex, Buffer.alloc(0));
      await vi.waitFor(() => expect(built.handleUpgrade).toHaveBeenCalledOnce());
      built.webSocket.emit('message', Buffer.from(JSON.stringify({
        schemaVersion: 1, type: 'session.configure', eventCapabilities: ['approvals.v2', 'embodiment.v1'],
      })), false);
      await vi.waitFor(() => expect(built.eventRelay.embodimentScreens(companionId)).toBe(1));
      await vi.advanceTimersByTimeAsync(300_000);
      expect(built.eventRelay.embodimentScreens(companionId)).toBe(1);

      built.webSocket.vanished = true;
      await vi.advanceTimersByTimeAsync(25_000);
      expect(built.eventRelay.embodimentScreens(companionId)).toBe(1);
      await vi.advanceTimersByTimeAsync(25_000);
      expect(built.eventRelay.embodimentScreens(companionId)).toBe(0);

      // It may as well be a slow line, on which the question waits behind the sound of her voice.
      await vi.advanceTimersByTimeAsync(600_000);
      expect(built.webSocket.closeArgs).toEqual([]);
      built.webSocket.emit('pong', Buffer.alloc(0));
      expect(built.eventRelay.embodimentScreens(companionId)).toBe(1);
    } finally {
      vi.useRealTimers();
      await built.adapter.stop();
    }
  });

  describe('a page that has left two pings unanswered', () => {
    const MINUTE = 60_000;
    const DANCE: EmbodimentActionPayload = {
      id: '3f2504e0-4f89-41d3-9a0c-0305e82c3302', provenance: 'chosen', expression: 'joy', intensity: 0.7,
      motion: 'slow-dance', holdMs: 30_000, keepMs: 10 * MINUTE, timestamp: '2026-01-02T03:04:05.000Z',
    };
    const WAVE: EmbodimentActionPayload = {
      ...DANCE, id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', motion: undefined, keepMs: undefined, gesture: 'wave', holdMs: 6_000,
    };
    let built: ReturnType<typeof fixture>;

    beforeEach(async () => {
      vi.useFakeTimers();
      built = fixture();
      built.admission.physicalCeiling.telemetryScopes.push('emotion', 'tool_activity');
      built.adapter.handleUpgrade(request(), new FakeSocket() as unknown as Duplex, Buffer.alloc(0));
      await vi.waitFor(() => expect(built.handleUpgrade).toHaveBeenCalledOnce());
      built.webSocket.emit('message', Buffer.from(JSON.stringify({
        schemaVersion: 1, type: 'session.configure', eventCapabilities: ['approvals.v2', 'embodiment.v1'],
      })), false);
      await vi.waitFor(() => expect(built.eventRelay.embodimentScreens(companionId)).toBe(1));
      built.webSocket.vanished = true;
      await vi.advanceTimersByTimeAsync(50_000);
      built.webSocket.sent = [];
    });
    afterEach(async () => {
      vi.useRealTimers();
      await built.adapter.stop();
    });

    const move = (payload: EmbodimentActionPayload) =>
      built.eventBus.emit('companion.embodiment.action', { payload, companionId, timestamp: Date.now() });
    /** The events the page has been sent since the last look. */
    async function events(): Promise<{ type: string; data: unknown }[]> {
      await vi.advanceTimersByTimeAsync(0);
      return built.webSocket.sent.splice(0).map(frame => JSON.parse(frame)).filter(({ type }) => type === 'event').map(({ event }) => event);
    }

    it('is told no movement, which it would act out when it is over, and later what she still holds', async () => {
      await move(WAVE);
      await vi.advanceTimersByTimeAsync(MINUTE);
      await move(DANCE);
      expect(await events()).toEqual([]);

      await vi.advanceTimersByTimeAsync(4 * MINUTE);
      built.webSocket.emit('pong', Buffer.alloc(0));
      expect(await events()).toEqual([{ type: 'embodiment.action', data: { ...DANCE, keepMs: 6 * MINUTE } }]);
      // From now on it hears of her as before, and only once.
      built.webSocket.emit('pong', Buffer.alloc(0));
      await move(WAVE);
      expect(await events()).toEqual([{ type: 'embodiment.action', data: JSON.parse(JSON.stringify(WAVE)) }]);
    });

    it('still gets everything that nobody tells it again', async () => {
      const data = { id: 'call-1', tool: 'shell', phase: 'started', timestamp: '2026-01-02T03:04:05.000Z' } as const;
      await built.eventBus.emit('companion.tool.activity', {
        payload: data, companionId, channelId: built.admission.attachment.channel.id, timestamp: Date.now(),
      });
      expect(await events()).toEqual([{ type: 'tool.activity', data }]);
    });

    // On a slow line its answer to the ping waits behind the sound of her voice, but its words reach her at once.
    it('shows her again in the very turn that it asks for', async () => {
      expect(built.eventRelay.embodimentScreens(companionId)).toBe(0);
      const counted: number[] = [];
      built.execute.mockImplementationOnce(async () => {
        counted.push(built.eventRelay.embodimentScreens(companionId));
        return { content: 'Hello!', channelId: 'server-owned-channel', inputTokens: 1, outputTokens: 1 };
      });
      built.webSocket.emit('message', Buffer.from(JSON.stringify({
        schemaVersion: 1, requestId: 'wave-please', action: 'companion.interact', resource: 'conversation.interact',
        body: { content: 'Wave to me, please' },
      })), false);
      await vi.waitFor(() => expect(counted).toEqual([1]));
      await move(WAVE);
      expect(await events()).toEqual([{ type: 'embodiment.action', data: JSON.parse(JSON.stringify(WAVE)) }]);
    });
  });

  describe('a sentence of hers', () => {
    let built: ReturnType<typeof fixture>;
    let voice: CompanionUiSpeechSocket;
    /** What has gone through, in order. */
    let through: string[];
    const send = (data: 'audio-init' | 'audio-end', name: string = data) => {
      void voice.send({ type: 'text', data }).then(() => { through.push(name); });
    };

    beforeEach(async () => {
      vi.useFakeTimers();
      through = [];
      const open = vi.fn((socket: CompanionUiSpeechSocket) => ({ close: vi.fn(), socket }));
      built = fixture({ speech: { available: () => true, open } as unknown as GatewayCompanionUiSpeech });
      built.webSocket.vanished = true;
      built.adapter.handleUpgrade(request(), new FakeSocket() as unknown as Duplex, Buffer.alloc(0));
      await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
      [[voice]] = open.mock.calls as [[CompanionUiSpeechSocket]];
    });
    afterEach(async () => {
      vi.useRealTimers();
      await built.adapter.stop();
    });

    it('counts as sent once the page has all of it, also where it answers only the last of several pings', async () => {
      send('audio-init');
      send('audio-end');
      await vi.advanceTimersByTimeAsync(0);
      expect(through).toEqual(['audio-init']);
      const [behindIt] = built.webSocket.pings;

      // Meanwhile the gateway asks whether anybody is there.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(built.webSocket.pings).toHaveLength(2);
      const [, later] = built.webSocket.pings;
      expect(later).not.toEqual(behindIt);
      // A sign of life that answers nothing.
      built.webSocket.emit('pong', Buffer.alloc(0));
      await vi.advanceTimersByTimeAsync(0);
      expect(through).toEqual(['audio-init']);

      built.webSocket.emit('pong', later);
      await vi.advanceTimersByTimeAsync(0);
      expect(through).toEqual(['audio-init', 'audio-end']);
    });

    it('is not taken for a newer one, and holds up nobody once the connection has ended', async () => {
      send('audio-end', 'first');
      send('audio-end', 'second');
      await vi.advanceTimersByTimeAsync(0);
      const [first] = built.webSocket.pings;
      built.webSocket.emit('pong', first);
      await vi.advanceTimersByTimeAsync(0);
      expect(through).toEqual(['first']);

      built.webSocket.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(through).toEqual(['first', 'second']);
      send('audio-end', 'too late');
      await vi.advanceTimersByTimeAsync(0);
      expect(through).toEqual(['first', 'second', 'too late']);
    });
  });

  it('binds a continuous PCM stream to socket authority and dispatches final speech as a signed audio turn', async () => {
    const built = fixture({ audio: true });
    const socket = new FakeSocket();
    built.adapter.handleUpgrade(request(), socket as unknown as Duplex, Buffer.alloc(0));
    await vi.waitFor(() => expect(built.handleUpgrade).toHaveBeenCalledOnce());
    built.webSocket.emit('message', CONFIGURE, false);
    await vi.waitFor(() => expect(built.webSocket.sent).toHaveLength(1));
    expect(JSON.parse(built.webSocket.sent[0]!)).toMatchObject({
      type: 'session.ready',
      capabilities: ['text', 'audio_input', 'speech_to_text'],
    });

    built.webSocket.emit('message', Buffer.from(JSON.stringify({
      schemaVersion: 1,
      type: 'audio.start',
      requestId: 'z02-stream-1',
    })), false);
    await vi.waitFor(() => expect(built.audioIngress?.start).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(built.webSocket.sent).toContainEqual(
      JSON.stringify({ schemaVersion: 1, type: 'audio.ready', requestId: 'z02-stream-1' }),
    ));
    expect(built.audioIngress?.start).toHaveBeenCalledWith(expect.objectContaining({
      companionId,
      onPartial: expect.any(Function),
      onUtterance: expect.any(Function),
      onProviderError: expect.any(Function),
      onError: expect.any(Function),
    }));

    const pcm = Uint8Array.of(0x34, 0x12, 0xcc, 0xff);
    built.webSocket.emit('message', encodeCompanionUiAudioChunk(0, pcm), true);
    await vi.waitFor(() => expect(built.audioIngress?.writePcm).toHaveBeenCalledWith(pcm));
    await vi.waitFor(() => expect(built.webSocket.sent).toContainEqual(
      JSON.stringify({
        schemaVersion: 1,
        type: 'audio.ack',
        requestId: 'z02-stream-1',
        sequence: 0,
      }),
    ));

    const views = [{ source: 'front_camera', jpegBase64: '/9j/AAAA' }];
    built.webSocket.emit('message', Buffer.from(JSON.stringify({ schemaVersion: 1, type: 'session.sight', views })), false);
    built.audioIngress?.callbacks?.onPartial('hello there');
    await built.audioIngress?.callbacks?.onUtterance('hello there');
    await vi.waitFor(() => expect(built.execute).toHaveBeenCalledOnce());
    expect(built.execute.mock.calls[0]).toMatchObject([{ page: { views } }]);
    expect(built.screenAudioTranscript).toHaveBeenCalledWith(expect.objectContaining({
      companionId,
      transcript: 'hello there',
      requestId: expect.any(String),
      attachment: expect.objectContaining({
        channel: expect.objectContaining({ source: 'server', companionId }),
      }),
    }));
    const brokerInput = built.execute.mock.calls[0]?.[0] as { rawBody: Uint8Array };
    expect(JSON.parse(Buffer.from(brokerInput.rawBody).toString('utf8'))).toMatchObject({
      schemaVersion: 1,
      action: 'companion.interact',
      resource: 'conversation.audio',
      body: { transcript: 'screened speech' },
    });
    expect(built.webSocket.sent.map(value => JSON.parse(value))).toEqual(expect.arrayContaining([
      {
        schemaVersion: 1,
        type: 'event',
        event: { type: 'message', data: { role: 'user', content: 'hello there', live: true } },
      },
      {
        schemaVersion: 1,
        type: 'event',
        event: { type: 'message', data: { role: 'user', content: 'screened speech', final: true } },
      },
      {
        schemaVersion: 1,
        type: 'event',
        event: { type: 'message', data: { role: 'assistant', content: 'companion heard you', final: true } },
      },
    ]));
    expect(built.webSocket.sent.join('\n')).not.toContain('3412ccff');

    built.webSocket.emit('message', Buffer.from(JSON.stringify({
      schemaVersion: 1,
      type: 'audio.stop',
      requestId: 'z02-stream-1',
    })), false);
    await vi.waitFor(() => expect(built.audioIngress?.stop).toHaveBeenCalledWith('client stop'));
    await vi.waitFor(() => expect(built.webSocket.sent).toContainEqual(
      JSON.stringify({ schemaVersion: 1, type: 'audio.stopped', requestId: 'z02-stream-1' }),
    ));
    await built.adapter.stop();
  });

  it('denies binary audio before a capability-gated server stream exists', async () => {
    const built = fixture();
    const socket = new FakeSocket();
    built.adapter.handleUpgrade(request(), socket as unknown as Duplex, Buffer.alloc(0));
    await vi.waitFor(() => expect(built.handleUpgrade).toHaveBeenCalledOnce());
    built.webSocket.emit('message', CONFIGURE, false);
    await vi.waitFor(() => expect(built.webSocket.sent).toHaveLength(1));

    built.webSocket.emit('message', encodeCompanionUiAudioChunk(0, Uint8Array.of(0, 0)), true);
    await vi.waitFor(() => expect(built.webSocket.readyState).toBe(WebSocket.CLOSED));
    expect(built.webSocket.closeArgs[0]).toBe(4403);
    expect(built.execute).not.toHaveBeenCalled();
    await built.adapter.stop();
  });

  it('interrupts the server-owned active audio turn without accepting an interaction id', async () => {
    const built = fixture({ audio: true });
    const socket = new FakeSocket();
    built.adapter.handleUpgrade(request(), socket as unknown as Duplex, Buffer.alloc(0));
    await vi.waitFor(() => expect(built.handleUpgrade).toHaveBeenCalledOnce());
    built.webSocket.emit('message', CONFIGURE, false);
    await vi.waitFor(() => expect(built.webSocket.sent).toHaveLength(1));
    built.webSocket.emit('message', Buffer.from(JSON.stringify({
      schemaVersion: 1,
      type: 'audio.start',
      requestId: 'z02-stream-interrupt',
    })), false);
    await vi.waitFor(() => expect(built.audioIngress?.start).toHaveBeenCalledOnce());

    let finishAction!: () => void;
    built.execute.mockImplementationOnce(() => new Promise(resolve => {
      finishAction = () => resolve({
        content: '',
        channelId: 'server-owned-channel',
        inputTokens: 1,
        outputTokens: 0,
      });
    }));
    const delivering = built.audioIngress?.callbacks?.onUtterance('interrupt me');
    await vi.waitFor(() => expect(built.webSocket.sent).toContainEqual(
      JSON.stringify({
        schemaVersion: 1,
        type: 'audio.turn.started',
        requestId: 'z02-stream-interrupt',
      }),
    ));

    const input = built.execute.mock.calls[0]?.[0] as { signal?: AbortSignal; onReplyDelta?: (text: string) => void };
    input.onReplyDelta?.('There is ');
    built.webSocket.emit('message', Buffer.from(JSON.stringify({
      schemaVersion: 1,
      type: 'audio.interrupt',
      requestId: 'z02-stream-interrupt',
    })), false);
    await vi.waitFor(() => expect(input.signal?.aborted).toBe(true));
    finishAction();
    await delivering;
    await vi.waitFor(() => expect(built.webSocket.sent).toContainEqual(
      JSON.stringify({
        schemaVersion: 1,
        type: 'audio.turn.ended',
        requestId: 'z02-stream-interrupt',
      }),
    ));
    expect(built.webSocket.sent).toContainEqual(JSON.stringify({
      schemaVersion: 1,
      type: 'event',
      event: { type: 'action', data: 'interrupt' },
    }));
    await built.adapter.stop();
  });

  it('ends listening and finishes the active turn when transcription fails', async () => {
    const built = fixture({ audio: true });
    const socket = new FakeSocket();
    built.adapter.handleUpgrade(request(), socket as unknown as Duplex, Buffer.alloc(0));
    await vi.waitFor(() => expect(built.handleUpgrade).toHaveBeenCalledOnce());
    built.webSocket.emit('message', CONFIGURE, false);
    await vi.waitFor(() => expect(built.webSocket.sent).toHaveLength(1));
    built.webSocket.emit('message', Buffer.from(JSON.stringify({
      schemaVersion: 1,
      type: 'audio.start',
      requestId: 'z02-stream-failure',
    })), false);
    await vi.waitFor(() => expect(built.audioIngress?.start).toHaveBeenCalledOnce());

    let finishAction!: () => void;
    built.execute.mockImplementationOnce(() => new Promise(resolve => {
      finishAction = () => resolve({
        content: '',
        channelId: 'server-owned-channel',
        inputTokens: 1,
        outputTokens: 0,
      });
    }));
    const delivering = built.audioIngress?.callbacks?.onUtterance('cancel this turn');
    await vi.waitFor(() => expect(built.webSocket.sent).toContainEqual(
      JSON.stringify({
        schemaVersion: 1,
        type: 'audio.turn.started',
        requestId: 'z02-stream-failure',
      }),
    ));

    built.audioIngress?.callbacks?.onProviderError(new Error('provider disconnected'));

    const input = built.execute.mock.calls[0]?.[0] as { signal?: AbortSignal };
    await vi.waitFor(() => expect(built.audioIngress?.cancel)
      .toHaveBeenCalledWith('transcription failed'));
    expect(built.webSocket.sent).toContainEqual(JSON.stringify({
      schemaVersion: 1, type: 'audio.failed', requestId: 'z02-stream-failure',
    }));
    finishAction();
    await delivering;
    expect(input.signal?.aborted).toBe(false);
    expect(built.webSocket.closeArgs).toEqual([]);
    await built.adapter.stop();
  });

  it('reserves audio startup synchronously so concurrent starts cannot orphan an STT session', async () => {
    const built = fixture({ audio: true });
    let releaseStart!: () => void;
    built.audioIngress?.start.mockImplementationOnce(() => new Promise(resolve => {
      releaseStart = () => resolve({
        writePcm: built.audioIngress!.writePcm,
        stop: built.audioIngress!.stop,
        cancel: built.audioIngress!.cancel,
      });
    }));
    const socket = new FakeSocket();
    built.adapter.handleUpgrade(request(), socket as unknown as Duplex, Buffer.alloc(0));
    await vi.waitFor(() => expect(built.handleUpgrade).toHaveBeenCalledOnce());
    built.webSocket.emit('message', CONFIGURE, false);
    await vi.waitFor(() => expect(built.webSocket.sent).toHaveLength(1));

    built.webSocket.emit('message', Buffer.from(JSON.stringify({
      schemaVersion: 1,
      type: 'audio.start',
      requestId: 'z02-start-a',
    })), false);
    await vi.waitFor(() => expect(built.audioIngress?.start).toHaveBeenCalledOnce());
    built.webSocket.emit('message', Buffer.from(JSON.stringify({
      schemaVersion: 1,
      type: 'audio.start',
      requestId: 'z02-start-b',
    })), false);

    await vi.waitFor(() => expect(built.webSocket.readyState).toBe(WebSocket.CLOSED));
    releaseStart();
    await vi.waitFor(() => expect(built.audioIngress?.cancel).toHaveBeenCalled());
    expect(built.webSocket.sent).not.toContainEqual(expect.stringContaining('"type":"audio.ready"'));
    await built.adapter.stop();
  });
});
