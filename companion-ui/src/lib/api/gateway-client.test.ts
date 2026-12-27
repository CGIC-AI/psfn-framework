import { describe, expect, it, vi } from 'vitest';
import type { SatelliteHubWebSocketLike } from './client.js';
import { HubStreamStore } from '../stream/hub-stream.js';
import { deriveOperationalTraces } from '../traces.js';
import { CompanionGatewayClient } from './gateway-client.js';
import { MAX_UNANSWERED_PCM_CHUNKS } from './pcm-audio.js';
import { parseCompanionUiAudioChunk } from '../../../../src/shared/contracts/companion-ui-audio.js';

class FakeSocket implements SatelliteHubWebSocketLike {
  readyState = 0;
  bufferedAmount = 0;
  readonly sent: Array<string | ArrayBuffer | ArrayBufferView> = [];
  readonly closeCalls: Array<readonly [number | undefined, string | undefined]> = [];
  private readonly listeners = new Map<string, Set<(event?: unknown) => void>>();

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    // As a browser does. Thrown out of a timer or a message, it is seen by nobody.
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) throw new DOMException(`${code} may not be sent`, 'InvalidAccessError');
    this.closeCalls.push([code, reason]);
    this.readyState = 3;
    this.dispatch('close');
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let listeners = this.listeners.get(type);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(type, listeners);
    }
    listeners.add(listener);
  }

  open(): void {
    this.readyState = 1;
    this.dispatch('open');
  }

  message(payload: unknown): void {
    this.dispatch('message', { data: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  }

  serverClose(code: number): void {
    this.readyState = 3;
    this.dispatch('close', { code });
  }

  private dispatch(type: string, event?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const READY = Object.freeze({
  schemaVersion: 1,
  type: 'session.ready',
  device: { id: 'office-display', label: 'Office display' },
  place: { id: 'office', label: 'Office' },
  capabilities: ['text', 'audio_input', 'audio_output', 'speech_to_text', 'touch'],
  telemetryScopes: ['status', 'approvals', 'artifacts', 'tool_activity'],
  eventCapabilities: ['approvals.v2'],
});

function framesOf(socket: FakeSocket): Array<Record<string, unknown>> {
  return socket.sent.filter(frame => typeof frame === 'string').map(frame => JSON.parse(frame) as Record<string, unknown>);
}

/** Whether the page asks for her voice, each time it says what it wants. */
function speechAsked(socket: FakeSocket): boolean[] {
  return framesOf(socket).filter(frame => frame.type === 'session.configure')
    .map(frame => (frame.eventCapabilities as string[]).includes('speech.v1'));
}

const audioFrame = (type: string, requestId: string) => ({ schemaVersion: 1, type, requestId });

async function microphoneOn(client: CompanionGatewayClient, socket: FakeSocket, requestId: string): Promise<void> {
  const starting = client.pcmAudio.start();
  socket.message(audioFrame('audio.ready', requestId));
  await starting;
}

async function connectClient(
  socket: FakeSocket,
  requestIds = ['request-1'],
  ready: Record<string, unknown> = READY,
  hud = false,
) {
  const client = new CompanionGatewayClient({
    hud,
    url: 'wss://fleet.example.test/companion-ui/companions/11111111-1111-4111-8111-111111111111/ws',
    webSocketFactory: () => socket,
    requestIdFactory: () => requestIds.shift() ?? 'request-fallback',
  });
  const connecting = client.connect();
  socket.open();
  expect(socket.sent.map(frame => JSON.parse(String(frame)))).toEqual([{
    schemaVersion: 1,
    type: 'session.configure',
    eventCapabilities: ['approvals.v2', 'reply.deltas.v1', 'thread.history.v1', 'contact.unlinked.v1'],
  }]);
  socket.message(ready);
  await connecting;
  socket.sent.length = 0;
  return client;
}

const STREAMING_READY = Object.freeze({
  ...READY,
  eventCapabilities: ['approvals.v2', 'reply.deltas.v1', 'thread.history.v1'],
});

function delta(requestId: string, sequence: number, text: string) {
  return { schemaVersion: 1, type: 'delta', requestId, sequence, text };
}

function reply(requestId: string, content: string) {
  return {
    schemaVersion: 1, type: 'result', requestId, ok: true,
    result: { content, channelId: 'api:key', inputTokens: 1, outputTokens: 2 },
  };
}

describe('CompanionGatewayClient reply deltas and thread history (mg891, jtr6e)', () => {
  it('renders correlated deltas live and replaces them with the authoritative final text', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['turn-1'], STREAMING_READY);
    const store = new HubStreamStore(client);
    client.sendUserText('hello');
    socket.message(delta('turn-1', 0, 'Hel'));
    socket.message(delta('turn-1', 1, 'lo'));
    await flushAsyncMessage();
    expect(store.snapshot().liveAssistant).toMatchObject({ content: 'Hello' });
    expect(store.snapshot().messages.map(message => message.content)).toEqual(['hello']);
    socket.message(reply('turn-1', 'Hello there'));
    await flushAsyncMessage();
    expect(store.snapshot().liveAssistant).toBeNull();
    expect(store.snapshot().messages.map(message => message.content)).toEqual(['hello', 'Hello there']);
    expect(socket.closeCalls).toEqual([]);
    store.destroy();
  });

  it.each([
    ['an unknown request', [delta('turn-other', 0, 'x')]],
    ['a sequence gap', [delta('turn-1', 0, 'a'), delta('turn-1', 2, 'c')]],
    ['a malformed delta', [{ ...delta('turn-1', 0, 'a'), extra: true }]],
  ])('fails closed on %s', async (_label, frames) => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['turn-1'], STREAMING_READY);
    client.sendUserText('hello');
    for (const frame of frames) socket.message(frame);
    await flushAsyncMessage();
    expect(socket.closeCalls.at(-1)?.[0]).toBe(4002);
  });

  it('fails closed on a delta after the terminal result', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['turn-1'], STREAMING_READY);
    client.sendUserText('hello');
    socket.message(reply('turn-1', 'done'));
    socket.message(delta('turn-1', 0, 'stale'));
    await flushAsyncMessage();
    expect(socket.closeCalls.at(-1)?.[0]).toBe(4002);
  });

  it('stops rendering an interrupted reply, accepts its cancelled terminal and serves the next request', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['turn-1', 'interrupt-1', 'turn-2'], STREAMING_READY);
    const store = new HubStreamStore(client);
    const errors: unknown[] = [];
    client.on('error', event => errors.push(event));
    client.sendUserText('long answer please');
    socket.message(delta('turn-1', 0, 'Once upon'));
    await flushAsyncMessage();
    expect(store.snapshot().liveAssistant?.content).toBe('Once upon');
    client.interrupt();
    expect(JSON.parse(String(socket.sent.at(-1)))).toMatchObject({
      requestId: 'interrupt-1', resource: 'conversation.interrupt', body: { interactionId: 'turn-1' },
    });
    socket.message(delta('turn-1', 1, ' a time'));
    socket.message({ schemaVersion: 1, type: 'result', requestId: 'interrupt-1', ok: true, result: { interrupted: true, interactionId: 'turn-1' } });
    socket.message({ schemaVersion: 1, type: 'result', requestId: 'turn-1', ok: false, error: { code: 'cancelled' } });
    await flushAsyncMessage();
    expect(store.snapshot().liveAssistant).toBeNull();
    expect(errors.map(error => (error as { message: string }).message)).toEqual([]);
    expect(socket.closeCalls).toEqual([]);

    client.sendUserText('short one');
    socket.message(delta('turn-2', 0, 'Sure'));
    socket.message(reply('turn-2', 'Sure.'));
    await flushAsyncMessage();
    // What somebody has read stays; the rest that was on its way does not follow.
    expect(store.snapshot().messages.map(message => message.content))
      .toEqual(['long answer please', 'Once upon —', 'short one', 'Sure.']);
    store.destroy();
  });

  // psfn-framework-glipp: a session without audio output has typed replies to
  // stop, but no speech to talk over and no right to stop a shard.
  const TEXT_READY = Object.freeze({ ...STREAMING_READY, capabilities: ['text', 'touch'] });

  it('stops the reply that is running, in the order the companion answers', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['touch-1', 'turn-1', 'stop-1', 'stop-2'], TEXT_READY);
    const store = new HubStreamStore(client);
    expect(client.snapshot().session.capabilities?.control).toEqual(['interrupt', 'approvals', 'touch']);
    client.sendTouchInteraction({ kind: 'headpat', region: 'head', count: 1, durationMs: 20 });
    client.sendUserText('and a question', { interrupt: true });
    socket.message(delta('touch-1', 0, 'Purr'));
    await flushAsyncMessage();

    client.interrupt();
    client.interrupt();
    client.interrupt();
    expect(socket.sent.slice(2).map(frame => JSON.parse(String(frame)))).toMatchObject([
      { requestId: 'stop-1', resource: 'conversation.interrupt', body: { interactionId: 'touch-1' } },
      { requestId: 'stop-2', resource: 'conversation.interrupt', body: { interactionId: 'turn-1' } },
    ]);
    expect(socket.sent).toHaveLength(4);
    // Text still in flight for either stopped reply is dropped.
    socket.message(delta('touch-1', 1, ' purr'));
    socket.message({ schemaVersion: 1, type: 'result', requestId: 'touch-1', ok: false, error: { code: 'cancelled' } });
    socket.message(delta('turn-1', 0, 'Well'));
    await flushAsyncMessage();
    expect(store.snapshot().liveAssistant).toBeNull();
    expect(socket.closeCalls).toEqual([]);
    store.destroy();
  });

  it('has nothing to stop once a text-only reply is complete, and leaves shard replies alone', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['turn-1', 'list-1', 'history-1', 'shard-turn-1'], TEXT_READY);
    client.sendUserText('hello');
    socket.message(reply('turn-1', 'Hello there'));
    await flushAsyncMessage();
    client.interrupt();
    expect(socket.sent).toHaveLength(1);

    client.refreshShards();
    socket.message({ schemaVersion: 1, type: 'result', requestId: 'list-1', ok: true, result: [
      { shardId: 'a', label: 'Shard', purpose: 'Bounded task', availability: 'available', startedAt: 1 },
    ] });
    await flushAsyncMessage();
    client.selectShard('a');
    socket.message({ schemaVersion: 1, type: 'result', requestId: 'history-1', ok: true, result: [] });
    await flushAsyncMessage();
    client.sendUserText('question for the shard');
    client.interrupt();
    expect(socket.sent.map(frame => (JSON.parse(String(frame)) as { resource: string }).resource)).toEqual([
      'conversation.interact', 'shards.list', 'shards.history', 'shards.interact',
    ]);
  });

  it('offers no stop control to a session that cannot send text', async () => {
    const client = await connectClient(new FakeSocket(), [], { ...STREAMING_READY, capabilities: ['touch'] });
    expect(client.snapshot().session.capabilities?.control).toEqual(['approvals', 'touch']);
  });

  it('reads the granted thread history and hydrates the main thread once', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['history-1'], STREAMING_READY);
    const store = new HubStreamStore(client);
    expect(store.readThreadHistory()).toBe(true);
    expect(JSON.parse(String(socket.sent.at(-1)))).toEqual({
      schemaVersion: 1, requestId: 'history-1', action: 'companion.read', resource: 'conversation.history', body: {},
    });
    socket.message({ schemaVersion: 1, type: 'result', requestId: 'history-1', ok: true, result: [
      { role: 'user', content: 'earlier question', createdAt: 1_800_000_000_000 },
      { role: 'assistant', content: 'earlier answer', createdAt: 1_800_000_000_005 },
    ] });
    await flushAsyncMessage();
    expect(store.snapshot().messages.map(message => [message.id, message.content])).toEqual([
      ['history:1:user', 'earlier question'],
      ['history:2:assistant', 'earlier answer'],
    ]);
    store.destroy();
  });

  it('accepts a pending mark on a message to the companion and nowhere else', async () => {
    const read = async (message: Record<string, unknown>) => {
      const socket = new FakeSocket();
      const client = await connectClient(socket, ['history-1'], STREAMING_READY);
      const histories: unknown[] = [];
      client.on('history', event => histories.push(event.messages));
      client.readThreadHistory();
      socket.message({ schemaVersion: 1, type: 'result', requestId: 'history-1', ok: true, result: [message] });
      await flushAsyncMessage();
      return { histories, closes: socket.closeCalls };
    };
    const question = { role: 'user', content: 'still asking', createdAt: 1, pending: true };
    await expect(read(question)).resolves.toEqual({ histories: [[question]], closes: [] });
    for (const message of [{ ...question, pending: false }, { ...question, role: 'assistant' }]) {
      const { histories, closes } = await read(message);
      expect(histories).toEqual([]);
      expect(closes.at(-1)?.[0]).toBe(4002);
    }
  });

  it('does not ask for the history over a socket that is closing', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['history-1'], STREAMING_READY);
    socket.readyState = 2;
    expect(client.canReadThreadHistory()).toBe(false);
  });

  it('does not request history unless the gateway granted it, and rejects malformed history', async () => {
    const plain = new FakeSocket();
    const plainClient = await connectClient(plain, ['history-1']);
    const plainStore = new HubStreamStore(plainClient);
    expect(plainStore.readThreadHistory()).toBe(false);
    expect(plain.sent).toEqual([]);
    plainStore.destroy();

    const socket = new FakeSocket();
    const client = await connectClient(socket, ['history-1'], STREAMING_READY);
    client.readThreadHistory();
    socket.message({ schemaVersion: 1, type: 'result', requestId: 'history-1', ok: true, result: [
      { role: 'system', content: 'not a thread message', createdAt: 1 },
    ] });
    await flushAsyncMessage();
    expect(socket.closeCalls.at(-1)?.[0]).toBe(4002);
  });
});

describe('hearing her replies', () => {
  it('asks for them only while the page wants them, beside her movements', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket);
    const asked = () => socket.sent.map(frame => JSON.parse(String(frame)).eventCapabilities.slice(3, -1));
    client.setSpeechWanted('always');
    client.setSpeechWanted('always');
    client.setBodyShown(true);
    client.setSpeechWanted('conversation');
    expect(asked()).toEqual([['speech.v1'], ['embodiment.v1', 'speech.v1'], ['embodiment.v1']]);
    const granted = { ...READY, eventCapabilities: ['approvals.v2', 'speech.v1'] };
    socket.message(granted);
    await flushAsyncMessage();
    expect(client.snapshot().session.eventCapabilities).toEqual(granted.eventCapabilities);
    expect(socket.closeCalls).toEqual([]);
  });

  it('asks from microphone-on until a message is written, and keeps asking while the last words are answered', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-1', 'touch-1', 'touch-2', 'typed-1']);
    await microphoneOn(client, socket, 'mic-1');
    expect(framesOf(socket).map(frame => frame.type)).toEqual(['session.configure', 'audio.start']);
    const stopping = client.pcmAudio.stop();
    // Pats her while the last words are still being written down, and while she thinks about them.
    const pat = { kind: 'headpat', region: 'head', count: 1, durationMs: 20 } as const;
    client.sendTouchInteraction(pat);
    socket.message(audioFrame('audio.stopped', 'mic-1'));
    await stopping;
    socket.message(audioFrame('audio.turn.started', 'mic-1'));
    await flushAsyncMessage();
    client.sendTouchInteraction(pat);
    socket.message(audioFrame('audio.turn.ended', 'mic-1'));
    await flushAsyncMessage();
    expect(speechAsked(socket)).toEqual([true]);
    client.sendUserText('and now in writing');
    expect(speechAsked(socket)).toEqual([true, false]);
    // Before the message, so that the gateway knows how its reply will be read.
    expect(framesOf(socket).at(-1)).toMatchObject({ requestId: 'typed-1' });
    expect(socket.closeCalls).toEqual([]);
  });

  it('goes on asking after the microphone while replies are read aloud anyway', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-1', 'typed-1']);
    client.setSpeechWanted('always');
    await microphoneOn(client, socket, 'mic-1');
    const stopping = client.pcmAudio.stop();
    socket.message(audioFrame('audio.stopped', 'mic-1'));
    await stopping;
    client.sendUserText('and now in writing');
    expect(speechAsked(socket)).toEqual([true]);
  });

  it('never asks for a voice that the page cannot play, or that somebody has muted', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-1', 'mic-2']);
    client.setSpeechWanted('never');
    await microphoneOn(client, socket, 'mic-1');
    expect(speechAsked(socket)).toEqual([]);
    client.setSpeechWanted('conversation');
    client.setSpeechWanted('never');
    expect(speechAsked(socket)).toEqual([true, false]);
  });

  it('stops the spoken turn and her voice after the microphone went off', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-1']);
    await microphoneOn(client, socket, 'mic-1');
    const stopping = client.pcmAudio.stop();
    socket.message(audioFrame('audio.stopped', 'mic-1'));
    await stopping;
    socket.message(audioFrame('audio.turn.started', 'mic-1'));
    await flushAsyncMessage();
    socket.sent.length = 0;
    client.interrupt();
    expect(framesOf(socket)[0]).toEqual(audioFrame('audio.interrupt', 'mic-1'));
    expect(speechAsked(socket)).toEqual([false]);
    socket.message(audioFrame('audio.turn.ended', 'mic-1'));
    await flushAsyncMessage();
    expect(socket.closeCalls).toEqual([]);
  });

  it('stops the typed reply somebody reads before the spoken question that waits behind it', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-1', 'typed-1', 'stop-1'], STREAMING_READY);
    await microphoneOn(client, socket, 'mic-1');
    client.sendUserText('When does the parcel come?');
    socket.message(audioFrame('audio.turn.started', 'mic-1'));
    socket.message(delta('typed-1', 0, 'It comes on Friday'));
    await flushAsyncMessage();
    client.interrupt();
    expect(framesOf(socket).at(-1)).toMatchObject({ resource: 'conversation.interrupt', body: { interactionId: 'typed-1' } });
    client.interrupt();
    expect(framesOf(socket).at(-1)).toEqual(audioFrame('audio.interrupt', 'mic-1'));
  });

  it('stops the voice of a touch', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['touch-1', 'stop-1']);
    client.sendTouchInteraction({ kind: 'headpat', region: 'head', count: 1, durationMs: 20 });
    socket.message(reply('touch-1', 'Purr.'));
    await flushAsyncMessage();
    client.interrupt();
    expect(framesOf(socket).at(-1)).toMatchObject({ resource: 'conversation.interrupt', body: { interactionId: 'touch-1' } });
  });

  it('loses the microphone, not the connection, when speech cannot be transcribed', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-1', 'mic-2', 'mic-3', 'mic-4', 'typed-1']);
    const inbound = vi.fn();
    client.on('inbound', ({ message }) => inbound(message));
    const failed = (requestId: string) => { socket.message(audioFrame('audio.failed', requestId)); };
    const lost = { name: 'PcmAudioNotUnderstoodError' };

    // It could not even begin.
    const starting = client.pcmAudio.start();
    failed('mic-1');
    await expect(starting).rejects.toMatchObject(lost);

    // While it listens: every chunk on its way, the next one, and the page that switches it off.
    await microphoneOn(client, socket, 'mic-2');
    const chunk = client.pcmAudio.write(new Uint8Array(640));
    failed('mic-2');
    await expect(chunk).rejects.toMatchObject(lost);
    await expect(client.pcmAudio.write(new Uint8Array(640))).rejects.toMatchObject(lost);
    await expect(client.pcmAudio.stop()).rejects.toMatchObject(lost);
    expect(inbound).toHaveBeenLastCalledWith({ type: 'message', data: { role: 'user', content: '', live: true } });

    // After it went off, with the next one waiting for it.
    await microphoneOn(client, socket, 'mic-3');
    const last = client.pcmAudio.write(new Uint8Array(640));
    const stopping = client.pcmAudio.stop();
    const again = client.pcmAudio.start();
    socket.message({ ...audioFrame('audio.ack', 'mic-3'), sequence: 0 });
    await last;
    failed('mic-3');
    await expect(stopping).rejects.toMatchObject(lost);
    await flushAsyncMessage();
    socket.message(audioFrame('audio.ready', 'mic-4'));
    await again;

    client.sendUserText('and in writing');
    expect(framesOf(socket).at(-1)).toMatchObject({ requestId: 'typed-1' });
    expect(socket.closeCalls).toEqual([]);
  });

  it('takes live words back when the gateway says that they were none, and no other empty message', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket);
    const store = new HubStreamStore(client);
    const message = (data: Record<string, unknown>) => {
      socket.message({ schemaVersion: 1, type: 'event', event: { type: 'message', data } });
    };
    message({ role: 'user', content: 'mm', live: true });
    await flushAsyncMessage();
    expect(store.snapshot().liveUser?.content).toBe('mm');
    message({ role: 'user', content: '', live: true });
    await flushAsyncMessage();
    expect(store.snapshot().liveUser).toBeNull();
    expect(socket.closeCalls).toEqual([]);

    message({ role: 'user', content: '', final: true });
    await flushAsyncMessage();
    expect(socket.closeCalls.at(-1)?.[0]).toBe(4002);
    store.destroy();
  });

  it('waits for the last words before it listens again', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-1', 'mic-2']);
    await microphoneOn(client, socket, 'mic-1');
    const stopping = client.pcmAudio.stop();
    const again = client.pcmAudio.start();
    expect(framesOf(socket).filter(frame => frame.type === 'audio.start')).toHaveLength(1);
    socket.message(audioFrame('audio.stopped', 'mic-1'));
    await stopping;
    await flushAsyncMessage();
    socket.message(audioFrame('audio.ready', 'mic-2'));
    await again;
    // The answer to what was said into the first microphone comes while the second one listens.
    socket.message(audioFrame('audio.turn.started', 'mic-1'));
    socket.message(audioFrame('audio.turn.ended', 'mic-1'));
    await flushAsyncMessage();
    expect(socket.closeCalls).toEqual([]);
  });

  it.each([
    ['a turn of a stream it never opened', [audioFrame('audio.turn.started', 'mic-other')]],
    ['two turns at once', [audioFrame('audio.turn.started', 'mic-1'), audioFrame('audio.turn.started', 'mic-1')]],
    ['the end of a turn that is not running', [audioFrame('audio.turn.ended', 'mic-1')]],
  ])('fails closed on %s', async (_label, frames) => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-1']);
    await microphoneOn(client, socket, 'mic-1');
    for (const frame of frames) socket.message(frame);
    await flushAsyncMessage();
    expect(socket.closeCalls.at(-1)?.[0]).toBe(4002);
  });
});

describe('a turn without words', () => {
  const pat = { kind: 'headpat', region: 'head', count: 1, durationMs: 20 } as const;
  const said = (role: 'user' | 'assistant', content: string) => (
    { schemaVersion: 1, type: 'event', event: { type: 'message', data: { role, content, final: true } } });
  const words = (store: HubStreamStore) => store.snapshot().messages.map(message => message.content);

  it.each([
    ['at once', []],
    ['after letters that were streamed', [delta('turn-1', 0, 'Hm')]],
  ])('ends the waiting for a written message, %s', async (_label, streamed) => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['turn-1'], STREAMING_READY);
    const store = new HubStreamStore(client);
    client.sendUserText('just nod');
    for (const frame of streamed) socket.message(frame);
    await flushAsyncMessage();
    expect(store.snapshot().phase).toBe('responding');
    socket.message(reply('turn-1', ''));
    await flushAsyncMessage();
    expect(store.snapshot()).toMatchObject({ phase: 'listening', liveAssistant: null });
    expect(words(store)).toEqual(['just nod']);
    expect(deriveOperationalTraces(store.snapshot()).at(-1)?.summary).toBe('Companion finished without words');
    store.destroy();
  });

  it('ends it for spoken words, also when she was stopped before her first one', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-1']);
    const store = new HubStreamStore(client);
    await microphoneOn(client, socket, 'mic-1');
    for (const stopped of [false, true]) {
      socket.message(audioFrame('audio.turn.started', 'mic-1'));
      socket.message(said('user', 'just nod'));
      await flushAsyncMessage();
      expect(store.snapshot().phase).toBe('responding');
      if (stopped) client.interrupt();
      socket.message(audioFrame('audio.turn.ended', 'mic-1'));
      await flushAsyncMessage();
      expect(store.snapshot().phase).toBe('listening');
    }
    expect(words(store)).toEqual(['just nod', 'just nod']);
    expect(socket.closeCalls).toEqual([]);
    store.destroy();
  });

  it('takes back what she was writing when a spoken turn is given up, and nothing of a complete one', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-1']);
    const store = new HubStreamStore(client);
    await microphoneOn(client, socket, 'mic-1');
    const writes = (content: string) => (
      { schemaVersion: 1, type: 'event', event: { type: 'message', data: { role: 'assistant', content, live: true } } });
    const turn = async (...frames: readonly Record<string, unknown>[]) => {
      for (const frame of [audioFrame('audio.turn.started', 'mic-1'), ...frames]) socket.message(frame);
      await flushAsyncMessage();
      const live = store.snapshot().liveAssistant;
      socket.message(audioFrame('audio.turn.ended', 'mic-1'));
      await flushAsyncMessage();
      expect(store.snapshot()).toMatchObject({ phase: 'listening', liveAssistant: null });
      return live;
    };
    expect(await turn(said('user', 'I moved it.'), writes('Oh, '), writes('to when?')))
      .toMatchObject({ content: 'Oh, to when?' });
    expect(await turn(said('user', 'To noon.'), writes('Noon'), said('assistant', 'Noon it is.'))).toBeNull();
    expect(words(store)).toEqual(['I moved it.', 'To noon.', 'Noon it is.']);
    expect(socket.closeCalls).toEqual([]);
    store.destroy();
  });

  it('is one that failed as well: the page says so, and listens on', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-1']);
    const store = new HubStreamStore(client);
    await microphoneOn(client, socket, 'mic-1');
    socket.message(audioFrame('audio.turn.started', 'mic-1'));
    socket.message(said('user', 'hello'));
    socket.message({ schemaVersion: 1, type: 'event', event: { type: 'message', data: { role: 'assistant', content: 'Well', live: true } } });
    socket.message({ schemaVersion: 1, type: 'result', requestId: 'made-by-the-gateway', ok: false, error: { code: 'internal_error' } });
    socket.message(audioFrame('audio.turn.ended', 'mic-1'));
    await flushAsyncMessage();
    expect(store.snapshot()).toMatchObject({
      connection: 'ready', phase: 'listening', liveAssistant: null,
      failure: { recoverable: true, message: 'Companion action failed on the server' },
    });
    expect(words(store)).toEqual(['hello']);
    expect(socket.closeCalls).toEqual([]);
    store.destroy();
  });

  it.each([
    ['a gateway that knows it', { taken: 7 }],
    ['one that does not, as an older one', {}],
  ])('names the stream that it goes on with to %s, and says what is taken of it', async (_, answer) => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-2']);
    const starting = client.pcmAudio.start('mic-1:after:mic-0');
    const id = 'mic-2:after:mic-1';
    expect(JSON.parse(String(socket.sent.at(-1)))).toEqual({ schemaVersion: 1, type: 'audio.start', requestId: id });
    socket.message({ ...audioFrame('audio.ready', id), ...answer });
    await expect(starting).resolves.toEqual({ id, ...answer });
    // What waited on the lost connection is answered here.
    socket.message(audioFrame('audio.turn.started', id));
    socket.message(audioFrame('audio.turn.ended', id));
    await flushAsyncMessage();
    expect(socket.closeCalls).toEqual([]);
  });

  it('is only one that had none', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-1', 'touch-1']);
    const inbound = vi.fn();
    client.on('inbound', ({ message }) => inbound(message));
    await microphoneOn(client, socket, 'mic-1');
    socket.message(audioFrame('audio.turn.started', 'mic-1'));
    socket.message(said('user', 'hello'));
    socket.message(said('assistant', 'Hello.'));
    socket.message(audioFrame('audio.turn.ended', 'mic-1'));
    await flushAsyncMessage();
    // Nobody waits for words after a touch.
    client.sendTouchInteraction(pat);
    socket.message(reply('touch-1', ''));
    await flushAsyncMessage();
    expect(inbound.mock.calls.map(([message]) => message)).toEqual([
      said('user', 'hello').event, said('assistant', 'Hello.').event,
    ]);
  });

  it.each([['a nod', ''], ['words', 'Yes.']])('leaves the page waiting for what she has yet to answer after %s', async (_, answer) => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-1', 'touch-1', 'turn-1', 'turn-2', 'turn-3', 'turn-4']);
    const store = new HubStreamStore(client);
    await microphoneOn(client, socket, 'mic-1');
    const phaseAfter = async (...frames: ReadonlyArray<Record<string, unknown>>) => {
      for (const frame of frames) socket.message(frame);
      await flushAsyncMessage();
      return store.snapshot().phase;
    };
    client.sendTouchInteraction(pat);
    client.sendUserText('and a question');
    expect(await phaseAfter(reply('touch-1', answer))).toBe('responding');
    expect(await phaseAfter(audioFrame('audio.turn.started', 'mic-1'))).toBe('responding');
    expect(await phaseAfter(reply('turn-1', answer))).toBe('responding');
    client.sendUserText('and another');
    expect(await phaseAfter(...answer ? [said('assistant', answer)] : [], audioFrame('audio.turn.ended', 'mic-1'))).toBe('responding');
    expect(await phaseAfter(reply('turn-2', answer))).toBe('listening');
    client.sendUserText('one that is stopped');
    client.sendUserText('and one behind it');
    client.interrupt();
    expect(await phaseAfter({ schemaVersion: 1, type: 'result', requestId: 'turn-3', ok: false, error: { code: 'cancelled' } })).toBe('responding');
    expect(await phaseAfter(reply('turn-4', answer))).toBe('listening');
    store.destroy();
  });

  it.each([['before', true], ['after', false]])('ends the waiting for a shard, and not in a thread that was left and is answered %s it', async (_, before) => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['turn-1', 'list-1', 'history-1', 'shard-1']);
    const store = new HubStreamStore(client);
    const result = async (requestId: string, value: unknown) => {
      socket.message({ schemaVersion: 1, type: 'result', requestId, ok: true, result: value });
      await flushAsyncMessage();
    };
    client.sendUserText('just nod');
    client.refreshShards();
    await result('list-1', [{ shardId: 'a', label: 'Shard', purpose: 'Bounded task', availability: 'available', startedAt: 1 }]);
    client.selectShard('a');
    await result('history-1', []);
    client.sendUserText('question for the shard');
    if (before) socket.message(reply('turn-1', ''));
    await flushAsyncMessage();
    expect(store.snapshot().phase).toBe('responding');
    await result('shard-1', {
      content: '', channelId: 'shard:a', inputTokens: 1, outputTokens: 1,
      attribution: { parentCompanionId: '11111111-1111-4111-8111-111111111111', shardId: 'a' },
    });
    expect(store.snapshot().phase).toBe('listening');
    expect(words(store)).toEqual(['question for the shard']);
    store.destroy();
  });
});

describe('showing her body', () => {
  const configured = (socket: FakeSocket) => socket.sent.map(frame => JSON.parse(String(frame)).eventCapabilities.includes('embodiment.v1'));
  const ANSWER = { ...READY, eventCapabilities: ['approvals.v2', 'embodiment.v1'] };

  it('asks for her movements while the page shows her, on the same connection', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket);
    client.setBodyShown(true);
    client.setBodyShown(true);
    client.setBodyShown(false);
    expect(configured(socket)).toEqual([true, false]);
    socket.message(ANSWER);
    await flushAsyncMessage();
    expect(client.snapshot().session.eventCapabilities).toEqual(ANSWER.eventCapabilities);
    socket.message(READY);
    await flushAsyncMessage();
    expect(client.snapshot().session.eventCapabilities).toEqual(READY.eventCapabilities);
    expect(socket.closeCalls).toEqual([]);
    socket.message(READY);
    await flushAsyncMessage();
    expect(socket.closeCalls.at(-1)?.[0]).toBe(4002);
  });

  it('says so from the start when the page already shows her', async () => {
    const socket = new FakeSocket();
    const client = new CompanionGatewayClient({ url: 'wss://fleet.example.test/ws', webSocketFactory: () => socket });
    const connecting = client.connect();
    client.setBodyShown(true);
    socket.open();
    expect(configured(socket)).toEqual([true]);
    client.setBodyShown(false);
    expect(configured(socket)).toEqual([true, false]);
    socket.message(ANSWER);
    socket.message(READY);
    await connecting;
    await flushAsyncMessage();
    expect(client.snapshot()).toMatchObject({ ready: true, session: { eventCapabilities: READY.eventCapabilities } });
  });
});

describe('showing her something', () => {
  const SEEING_READY = { ...READY, capabilities: [...READY.capabilities, 'vision', 'avatar'] };
  const DESKTOP = { source: 'desktop', jpegBase64: '/9j/AAAA' } as const;
  const looks = (socket: FakeSocket) => framesOf(socket).filter(frame => frame.type === 'session.sight');

  it('goes ahead of the message, with nothing else the page knows', async () => {
    const socket = new FakeSocket();
    const store = new HubStreamStore(await connectClient(socket, ['typed-1'], SEEING_READY));
    socket.sent.length = 0;
    const view = { ...DESKTOP, title: 'my bank' };
    expect(store.showViews([view])).toBe(true);
    store.sendUserText('What do you think?');
    expect(framesOf(socket)).toMatchObject([
      { schemaVersion: 1, type: 'session.sight', views: [DESKTOP] }, { resource: 'conversation.interact' },
    ]);
    expect(socket.sent.join('')).not.toContain('my bank');
  });

  it.each([
    ['an older gateway', [...READY.capabilities, 'vision']],
    ['a gateway without eyes', [...READY.capabilities, 'avatar']],
  ])('is not tried with %s: it would close the connection', async (_case, capabilities) => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, [], { ...READY, capabilities });
    expect(client.snapshot().session.takesViews).toBe(false);
    expect(client.showViews([DESKTOP])).toBe(false);
    client.showViews([]);
    expect(looks(socket)).toEqual([]);
  });

  it('waits while the gateway has yet to answer all the sound that may be under way', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-1'], SEEING_READY);
    await microphoneOn(client, socket, 'mic-1');
    // The microphone shows her something just before it sends the last of them.
    for (let sequence = 1; sequence < MAX_UNANSWERED_PCM_CHUNKS; sequence += 1) void client.pcmAudio.write(new Uint8Array(640));
    expect(client.showViews([DESKTOP])).toBe(false);
    client.showViews([]);
    expect(looks(socket)).toMatchObject([{ views: [] }]);
    socket.message({ ...audioFrame('audio.ack', 'mic-1'), sequence: 0 });
    await flushAsyncMessage();
    expect(client.showViews([DESKTOP])).toBe(true);
    expect(looks(socket)).toMatchObject([{ views: [] }, { views: [DESKTOP] }]);
  });

  it('lets the HUD send a small outward picture when relay acknowledgements lag but the socket is clear', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-1'], SEEING_READY, true);
    await microphoneOn(client, socket, 'mic-1');
    const requested = framesOf(socket).find(frame => frame.type === 'session.configure');
    expect(requested?.eventCapabilities).toContain('speech.dialogue.v1');
    for (let sequence = 1; sequence < MAX_UNANSWERED_PCM_CHUNKS; sequence += 1) void client.pcmAudio.write(new Uint8Array(640));
    const camera = { ...DESKTOP, source: 'back_camera' } as const;
    expect(client.showViews([camera])).toBe(true);
    expect(client.showViews([{ ...camera, jpegBase64: 'a'.repeat(131_073) }])).toBe(false);
    socket.bufferedAmount = 262_145;
    expect(client.showViews([camera])).toBe(false);
    expect(looks(socket)).toMatchObject([{ views: [camera] }]);
  });

  it('waits behind speech on a slow line, but taking it back does not', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, [], SEEING_READY);
    socket.bufferedAmount = 262_145;
    expect(client.showViews([DESKTOP])).toBe(false);
    client.showViews([]);
    expect(looks(socket)).toMatchObject([{ views: [] }]);
  });
});

describe('saying how the screen shows her', () => {
  const AVATAR_READY = { ...READY, capabilities: [...READY.capabilities, 'avatar'] };
  const PHONE = { form: 'phone', shot: 'half', backdrop: 'apartment', light: 'day', figure: 'own', drawn: 'moving' } as const;
  const told = (socket: FakeSocket) => framesOf(socket).filter(frame => frame.type === 'session.configure').map(frame => frame.screen);

  it('tells it while the page shows her, and only what is new', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['typed-1', 'typed-2'], AVATAR_READY);
    client.setScreen(PHONE);
    client.sendUserText('Can you hear me?');
    expect(told(socket)).toEqual([]);
    client.setBodyShown(true);
    client.setScreen({ drawn: 'moving', figure: 'own', light: 'day', backdrop: 'apartment', shot: 'half', form: 'phone' });
    client.sendUserText('There you are.');
    expect(told(socket)).toEqual([PHONE]);
    client.setBodyShown(false);
    client.setScreen({ ...PHONE, shot: 'full' });
    client.setBodyShown(true);
    expect(told(socket)).toEqual([PHONE, undefined, { ...PHONE, shot: 'full' }]);
  });

  it('tells it when the person asks for a still picture, and when they take that back', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['typed-1', 'typed-2'], AVATAR_READY);
    client.setBodyShown(true);
    client.setScreen(PHONE);
    client.setScreen({ ...PHONE, drawn: 'still' });
    client.sendUserText('It makes me dizzy.');
    client.setScreen(PHONE);
    client.sendUserText('Better now.');
    expect(told(socket).slice(1)).toEqual([PHONE, { ...PHONE, drawn: 'still' }, PHONE]);
  });

  it('tells an older gateway nothing: it would close the connection', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['typed-1']);
    client.setBodyShown(true);
    client.setScreen(PHONE);
    client.sendUserText('Hello.');
    expect(told(socket)).toEqual([undefined]);
  });

  it('leaves out whatever else the page knows, which the gateway would refuse', async () => {
    const socket = new FakeSocket();
    const store = new HubStreamStore(await connectClient(socket, [], AVATAR_READY));
    store.setBodyShown(true);
    const scene = { ...PHONE, quality: 'full' };
    store.setScreen(scene);
    expect(told(socket)).toEqual([undefined, PHONE]);
  });

  it('follows a hand on the picture with few frames, and ends with the last of it', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, [], AVATAR_READY);
    client.setBodyShown(true);
    socket.sent.length = 0;
    vi.useFakeTimers();
    try {
      for (const shot of ['full', 'knees', 'half', 'bust'] as const) client.setScreen({ ...PHONE, shot });
      expect(told(socket)).toEqual([{ ...PHONE, shot: 'full' }]);
      vi.advanceTimersByTime(400);
      expect(told(socket).slice(1)).toEqual([{ ...PHONE, shot: 'bust' }]);
      client.setScreen({ ...PHONE, shot: 'face' });
      client.setScreen({ ...PHONE, shot: 'bust' });
      vi.advanceTimersByTime(10_000);
      expect(told(socket)).toHaveLength(2);
      client.setScreen(null);
      expect(told(socket).slice(2)).toEqual([undefined]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tells it at once before a message, a touch and speech', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['typed-1', 'touch-1', 'mic-1'], AVATAR_READY);
    client.setSpeechWanted('never');
    client.setBodyShown(true);
    client.setScreen(PHONE);
    socket.sent.length = 0;
    client.setScreen({ ...PHONE, light: 'night' });
    client.sendUserText('Good night.');
    client.setScreen({ ...PHONE, shot: 'face' });
    client.sendTouchInteraction({ kind: 'headpat', region: 'head', count: 1, durationMs: 20 });
    client.setScreen({ ...PHONE, shot: 'full' });
    void client.pcmAudio.start();
    expect(framesOf(socket).map(({ type, resource, screen }) => screen ?? resource ?? type)).toEqual([
      { ...PHONE, light: 'night' }, 'conversation.interact',
      { ...PHONE, shot: 'face' }, 'conversation.touch',
      { ...PHONE, shot: 'full' }, 'audio.start',
    ]);
  });

  it('tells it again after a reconnect, as soon as it knows that this gateway takes it', async () => {
    const sockets = [new FakeSocket(), new FakeSocket(), new FakeSocket()];
    const [first, second, older] = sockets as [FakeSocket, FakeSocket, FakeSocket];
    const client = new CompanionGatewayClient({ url: 'wss://fleet.example.test/ws', webSocketFactory: () => sockets.shift()! });
    client.setBodyShown(true);
    client.setScreen(PHONE);
    for (const [socket, ready] of [[first, AVATAR_READY], [second, AVATAR_READY], [older, READY]] as const) {
      const connecting = client.connect();
      socket.open();
      expect(told(socket)).toEqual([undefined]);
      socket.message(ready);
      await connecting;
      socket.serverClose(1006);
    }
    expect([first, second, older].map(told)).toEqual([[undefined, PHONE], [undefined, PHONE], [undefined]]);
  });

  it('is no news for the page itself', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, [], AVATAR_READY);
    const sessions = vi.fn();
    client.on('session', sessions);
    client.setBodyShown(true);
    client.setScreen(PHONE);
    const shown = { ...AVATAR_READY, eventCapabilities: ['approvals.v2', 'embodiment.v1'] };
    socket.message(shown);
    socket.message(shown);
    await flushAsyncMessage();
    expect(sessions).toHaveBeenCalledTimes(1);
    expect(socket.closeCalls).toEqual([]);
  });
});

describe('a sign-in without a contact', () => {
  const SENTENCE = 'Your account is not linked to a contact here, so your message was not delivered. '
    + 'The owner of this installation can repair that.';
  const refused = (requestId: string) => (
    { schemaVersion: 1, type: 'result', requestId, ok: false, error: { code: 'contact_unlinked' } });

  it('says who can repair it, waits for nobody and stays connected', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['turn-1', 'touch-1', 'touch-2', 'turn-2'], STREAMING_READY);
    const store = new HubStreamStore(client);
    client.sendUserText('Hello');
    socket.message(refused('turn-1'));
    await flushAsyncMessage();
    expect(store.snapshot()).toMatchObject({
      connection: 'ready', phase: 'listening', liveAssistant: null, failure: { message: SENTENCE, recoverable: true },
    });
    expect(store.snapshot().messages.map(message => message.content)).toEqual(['Hello']);

    const pat = { kind: 'headpat', region: 'head', count: 1, durationMs: 20 } as const;
    client.sendTouchInteraction(pat);
    socket.message(refused('touch-1'));
    await flushAsyncMessage();
    expect(store.snapshot().failure?.message).toBe(SENTENCE);

    // It is no longer true once she answers, whatever she answers to.
    client.sendTouchInteraction(pat);
    socket.message(reply('touch-2', 'Purr.'));
    await flushAsyncMessage();
    expect(store.snapshot().failure).toBeNull();
    client.sendUserText('Hello again');
    socket.message(reply('turn-2', 'There you are.'));
    await flushAsyncMessage();
    expect(store.snapshot().messages.map(message => message.content)).toEqual(['Hello', 'Purr.', 'Hello again', 'There you are.']);
    expect(socket.closeCalls).toEqual([]);
    store.destroy();
  });

  it('says so for spoken words too, until somebody speaks again', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['mic-1']);
    const store = new HubStreamStore(client);
    const heard = (state: Record<string, unknown>) => (
      { schemaVersion: 1, type: 'event', event: { type: 'message', data: { role: 'user', content: 'Hello', ...state } } });
    await microphoneOn(client, socket, 'mic-1');
    for (const frame of [
      audioFrame('audio.turn.started', 'mic-1'), heard({ final: true }), refused(''), audioFrame('audio.turn.ended', 'mic-1'),
    ]) socket.message(frame);
    await flushAsyncMessage();
    expect(store.snapshot()).toMatchObject({ connection: 'ready', phase: 'listening', failure: { message: SENTENCE } });
    socket.message(heard({ live: true }));
    await flushAsyncMessage();
    expect(store.snapshot().failure).toBeNull();
    expect(socket.closeCalls).toEqual([]);
    store.destroy();
  });

  it('is told about its own messages only', async () => {
    const socket = new FakeSocket();
    await connectClient(socket);
    socket.message(refused('never-sent'));
    await flushAsyncMessage();
    expect(socket.closeCalls.at(-1)?.[0]).toBe(4002);
  });
});

describe('CompanionGatewayClient', () => {
  it('distinguishes a server fault from a denial (psfn-framework-u42t5)', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket);
    const errors: string[] = [];
    client.on('error', event => { errors.push(event.message); });
    socket.message({ schemaVersion: 1, type: 'result', requestId: 'one', ok: false, error: { code: 'internal_error' } });
    socket.message({ schemaVersion: 1, type: 'result', requestId: 'two', ok: false, error: { code: 'denied' } });
    await flushAsyncMessage();
    expect(errors).toEqual(['Companion action failed on the server', 'Companion action was denied']);
    expect(client.snapshot().state).toBe('ready');
  });

  it('ignores what an earlier socket still says after a new connection', async () => {
    const firstSocket = new FakeSocket();
    const nextSocket = new FakeSocket();
    const sockets = [firstSocket, nextSocket];
    const client = new CompanionGatewayClient({
      url: 'wss://fleet.example.test/companion-ui/ws',
      webSocketFactory: () => sockets.shift()!,
      requestIdFactory: () => 'request-1',
    });
    const messages: unknown[] = [];
    client.on('inbound', event => { messages.push(event); });
    for (const socket of [firstSocket, nextSocket]) {
      const connecting = client.connect();
      socket.open();
      socket.message(READY);
      await connecting;
      if (socket === firstSocket) client.disconnect();
    }
    client.sendUserText('Hello');
    messages.length = 0;
    firstSocket.message(reply('request-1', 'From the old socket'));
    firstSocket.serverClose(1000);
    await flushAsyncMessage();
    expect(messages).toEqual([]);
    expect(client.snapshot().state).toBe('ready');
    nextSocket.message(reply('request-1', 'From this one'));
    await flushAsyncMessage();
    expect(messages).toHaveLength(1);
  });

  it('starts one authenticated PCM stream and sends sequenced binary chunks', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['audio-request-1']);

    const starting = client.pcmAudio.start();
    expect(framesOf(socket).at(-1)).toEqual(audioFrame('audio.start', 'audio-request-1'));
    socket.message({ schemaVersion: 1, type: 'audio.ready', requestId: 'audio-request-1' });
    await starting;
    socket.sent.length = 0;

    const delivered = client.pcmAudio.write(Uint8Array.of(0x00, 0x01, 0x02, 0x03));
    const binary = socket.sent[0];
    expect(binary).toBeInstanceOf(Uint8Array);
    expect(parseCompanionUiAudioChunk(binary as Uint8Array)).toEqual({
      sequence: 0,
      pcm: Uint8Array.of(0x00, 0x01, 0x02, 0x03),
    });
    socket.message({
      schemaVersion: 1,
      type: 'audio.ack',
      requestId: 'audio-request-1',
      sequence: 0,
    });
    await delivered;

    const stopping = client.pcmAudio.stop();
    expect(socket.sent.at(-1)).toBe(JSON.stringify({
      schemaVersion: 1,
      type: 'audio.stop',
      requestId: 'audio-request-1',
    }));
    socket.message({ schemaVersion: 1, type: 'audio.stopped', requestId: 'audio-request-1' });
    await stopping;
  });

  it('fails closed before audio readiness and when websocket buffering is exhausted', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['audio-request-1']);

    expect(() => client.pcmAudio.write(Uint8Array.of(0x00, 0x01)))
      .toThrow(/audio stream is not ready/u);
    const starting = client.pcmAudio.start();
    expect(() => client.pcmAudio.write(Uint8Array.of(0x00, 0x01)))
      .toThrow(/audio stream is not ready/u);
    socket.message({ schemaVersion: 1, type: 'audio.ready', requestId: 'audio-request-1' });
    await starting;
    socket.bufferedAmount = 1_048_576;

    expect(() => client.pcmAudio.write(Uint8Array.of(0x00, 0x01)))
      .toThrow(/audio backpressure limit/u);
  });

  it('rejects an audio start still waiting when the authenticated socket closes', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['audio-request-1']);

    const starting = client.pcmAudio.start();
    socket.serverClose(1006);

    await expect(starting).rejects.toThrow(/closed during audio startup/u);
  });

  it('interrupts a server-confirmed audio session before and after its turn ends', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['audio-request-1']);
    const starting = client.pcmAudio.start();
    socket.message({ schemaVersion: 1, type: 'audio.ready', requestId: 'audio-request-1' });
    await starting;
    socket.sent.length = 0;

    socket.message({
      schemaVersion: 1,
      type: 'audio.turn.started',
      requestId: 'audio-request-1',
    });
    await flushAsyncMessage();
    client.interrupt();

    expect(socket.sent).toEqual([JSON.stringify({
      schemaVersion: 1,
      type: 'audio.interrupt',
      requestId: 'audio-request-1',
    })]);
    expect(String(socket.sent[0])).not.toMatch(/interactionId|channelId|sessionId|deviceId/u);
    socket.message({
      schemaVersion: 1,
      type: 'audio.turn.ended',
      requestId: 'audio-request-1',
    });
    await flushAsyncMessage();
    socket.sent.length = 0;
    client.interrupt();
    expect(socket.sent).toEqual([JSON.stringify({
      schemaVersion: 1,
      type: 'audio.interrupt',
      requestId: 'audio-request-1',
    })]);
  });

  it('can stop speech after the final text result without resending the conversation', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['text-1', 'stop-1']);
    client.sendUserText('Tell me a story.');
    socket.message({
      schemaVersion: 1, type: 'result', requestId: 'text-1', ok: true,
      result: { content: 'Once upon a time.', channelId: 'attached-channel', inputTokens: 5, outputTokens: 5 },
    });
    await flushAsyncMessage();
    client.interrupt();
    expect(JSON.parse(String(socket.sent[1]))).toEqual({
      schemaVersion: 1, requestId: 'stop-1', action: 'companion.interact', resource: 'conversation.interrupt',
      body: { interactionId: 'text-1' },
    });
    socket.message({
      schemaVersion: 1, type: 'result', requestId: 'stop-1', ok: true,
      result: { interrupted: false, interactionId: 'text-1' },
    });
    await flushAsyncMessage();
    client.interrupt();
    expect(socket.sent).toHaveLength(2);
    expect(client.snapshot().state).toBe('ready');
  });

  it('talks over the previous spoken reply with replacement text, which the gateway takes as its end', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['first', 'second']);
    const store = new HubStreamStore(client);
    client.sendUserText('First question');
    socket.message(reply('first', 'First reply.'));
    socket.message({ schemaVersion: 1, type: 'event', event: { type: 'text', data: 'audio-init' } });
    socket.message({ schemaVersion: 1, type: 'event', event: { type: 'audio', data: 'AQID' } });
    await flushAsyncMessage();
    store.sendUserText('Second question', { interrupt: true });
    expect(framesOf(socket).slice(1)).toMatchObject([
      { requestId: 'second', resource: 'conversation.interact', body: { content: 'Second question' } },
    ]);
    expect(store.snapshot().voicePlayback.bracketOpen).toBe(false);
    expect(store.snapshot().voicePlayback.pending).toEqual([]);
    store.destroy();
  });

  it('leaves a typed reply in progress to finish, also where her voice can be heard', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['first', 'second']);
    client.sendUserText('First question', { interrupt: true });
    client.sendUserText('Second question', { interrupt: true });
    expect(framesOf(socket).map(frame => frame.resource)).toEqual(['conversation.interact', 'conversation.interact']);
  });

  it('can send a second text-only message without claiming interruption capability', async () => {
    const socket = new FakeSocket();
    const requests = ['first', 'second'];
    const client = new CompanionGatewayClient({ url: 'wss://fleet.example.test/companion-ui/companions/11111111-1111-4111-8111-111111111111/ws',
      webSocketFactory: () => socket, requestIdFactory: () => requests.shift()! });
    const connecting = client.connect();
    socket.open();
    socket.message({ ...READY, capabilities: ['text'] });
    await connecting;
    socket.sent.length = 0;
    client.sendUserText('First', { interrupt: true });
    socket.message({ schemaVersion: 1, type: 'result', requestId: 'first', ok: true,
      result: { content: 'Reply.', channelId: 'attached-channel', inputTokens: 1, outputTokens: 1 } });
    await flushAsyncMessage();
    client.sendUserText('Second', { interrupt: true });
    expect(socket.sent.map(frame => JSON.parse(String(frame)).resource)).toEqual([
      'conversation.interact', 'conversation.interact',
    ]);
    expect(socket.closeCalls).toEqual([]);
  });

  it('interrupts an active text conversation even when an idle microphone session remains open', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['audio-1', 'text-1', 'stop-1']);
    const starting = client.pcmAudio.start();
    socket.message({ schemaVersion: 1, type: 'audio.ready', requestId: 'audio-1' });
    await starting;
    client.sendUserText('Tell me a story.');
    client.interrupt();
    expect(framesOf(socket).at(-1)).toMatchObject({
      requestId: 'stop-1', resource: 'conversation.interrupt', body: { interactionId: 'text-1' },
    });
  });

  it.each(['disconnect', 'server-close'] as const)('drops a completed speech selector on %s', async mode => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['text-1']);
    client.sendUserText('Tell me a story.');
    socket.message({
      schemaVersion: 1, type: 'result', requestId: 'text-1', ok: true,
      result: { content: 'Once upon a time.', channelId: 'attached-channel', inputTokens: 5, outputTokens: 5 },
    });
    await flushAsyncMessage();
    if (mode === 'disconnect') client.disconnect();
    else socket.serverClose(1000);
    expect(() => client.interrupt()).not.toThrow();
    expect(socket.sent).toHaveLength(1);
  });

  it('accepts the server-owned turn ending while an audio stop is draining', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['audio-request-1']);
    const starting = client.pcmAudio.start();
    socket.message({ schemaVersion: 1, type: 'audio.ready', requestId: 'audio-request-1' });
    await starting;
    socket.message({
      schemaVersion: 1,
      type: 'audio.turn.started',
      requestId: 'audio-request-1',
    });
    await flushAsyncMessage();

    const stopping = client.pcmAudio.stop();
    socket.message({
      schemaVersion: 1,
      type: 'audio.turn.ended',
      requestId: 'audio-request-1',
    });
    await flushAsyncMessage();
    expect(socket.closeCalls).toEqual([]);
    socket.message({
      schemaVersion: 1,
      type: 'audio.stopped',
      requestId: 'audio-request-1',
    });

    await stopping;
  });

  it('accepts the server-owned turn starting and ending while an audio stop is draining', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['audio-request-1']);
    const starting = client.pcmAudio.start();
    socket.message({ schemaVersion: 1, type: 'audio.ready', requestId: 'audio-request-1' });
    await starting;

    const stopping = client.pcmAudio.stop();
    socket.message({
      schemaVersion: 1,
      type: 'audio.turn.started',
      requestId: 'audio-request-1',
    });
    await flushAsyncMessage();
    expect(socket.closeCalls).toEqual([]);
    socket.message({
      schemaVersion: 1,
      type: 'audio.turn.ended',
      requestId: 'audio-request-1',
    });
    await flushAsyncMessage();
    expect(socket.closeCalls).toEqual([]);
    socket.message({
      schemaVersion: 1,
      type: 'audio.stopped',
      requestId: 'audio-request-1',
    });

    await stopping;
  });

  it('waits for exact server attachment metadata and emits no legacy hello or browser authority', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket);

    expect(client.snapshot()).toMatchObject({
      state: 'ready',
      ready: true,
      session: {
        deviceId: 'office-display',
        deviceName: 'Office display',
        place: { id: 'office', name: 'Office' },
        capabilities: {
          input: ['text', 'microphone_pcm', 'final_transcript'],
          output: ['text', 'streamed_audio', 'artifact', 'tool_activity'],
          control: ['interrupt', 'approvals', 'touch'],
        },
      },
    });
    expect(client.snapshot().session).not.toHaveProperty('sessionId');
    expect(client.snapshot().session).not.toHaveProperty('channelId');
    expect(socket.sent).toEqual([]);
  });

  it('reassembles the gateway relay envelope with the shipped Hub audio contract', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket);
    const store = new HubStreamStore(client);

    socket.message({
      schemaVersion: 1,
      type: 'event',
      event: { type: 'text', data: 'audio-init' },
    });
    socket.message({
      schemaVersion: 1,
      type: 'event',
      event: { type: 'audio', data: 'AQID' },
    });
    socket.message({
      schemaVersion: 1,
      type: 'event',
      event: { type: 'text', data: 'audio-end' },
    });
    await flushAsyncMessage();

    expect(store.snapshot().voicePlayback).toMatchObject({
      supported: true,
      bracketOpen: false,
      pending: [],
      queue: [{ chunksBase64: ['AQID'], byteLength: 3 }],
    });
    store.destroy();
  });

  it('preserves spoken audio across normal generation completion and stops on the Hub action', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['audio-1']);
    const store = new HubStreamStore(client);
    const starting = client.pcmAudio.start();
    socket.message({ schemaVersion: 1, type: 'audio.ready', requestId: 'audio-1' });
    await starting;
    socket.message({ schemaVersion: 1, type: 'audio.turn.started', requestId: 'audio-1' });
    socket.message({ schemaVersion: 1, type: 'event', event: { type: 'text', data: 'audio-init' } });
    socket.message({ schemaVersion: 1, type: 'event', event: { type: 'audio', data: 'AQID' } });
    socket.message({ schemaVersion: 1, type: 'audio.turn.ended', requestId: 'audio-1' });
    socket.message({ schemaVersion: 1, type: 'event', event: { type: 'audio', data: 'BAUG' } });
    socket.message({ schemaVersion: 1, type: 'event', event: { type: 'text', data: 'audio-end' } });
    await flushAsyncMessage();
    expect(store.snapshot().voicePlayback.queue).toMatchObject([
      { chunksBase64: ['AQID', 'BAUG'], byteLength: 6 },
    ]);
    const priorGeneration = store.snapshot().voicePlayback.resetGeneration;
    socket.message({ schemaVersion: 1, type: 'event', event: { type: 'action', data: 'pause-audio' } });
    await flushAsyncMessage();
    expect(store.snapshot().voicePlayback.queue).toEqual([]);
    expect(store.snapshot().voicePlayback.resetGeneration).toBe(priorGeneration + 1);
    expect(socket.closeCalls).toEqual([]);
    store.destroy();
  });

  it('sends exact action frames and correlates server results without retaining channel authority', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['request-interact-1']);
    const inbound: unknown[] = [];
    client.on('inbound', event => inbound.push(event.message));

    client.sendUserText('  hello companion  ');

    expect(socket.sent.map(frame => JSON.parse(String(frame)))).toEqual([{
      schemaVersion: 1,
      requestId: 'request-interact-1',
      action: 'companion.interact',
      resource: 'conversation.interact',
      body: { content: 'hello companion' },
    }]);
    expect(String(socket.sent[0])).not.toMatch(/deviceId|placeId|sessionId|channelId|credential|assertion|embodiment/u);
    socket.message({
      schemaVersion: 1,
      type: 'result',
      requestId: 'request-interact-1',
      ok: true,
      result: {
        content: 'hello human',
        channelId: 'server-owned-channel',
        inputTokens: 3,
        outputTokens: 4,
      },
    });
    await flushAsyncMessage();

    expect(inbound).toEqual([
      { type: 'message', data: { role: 'user', content: 'hello companion', final: true } },
      { type: 'message', data: { role: 'assistant', content: 'hello human', final: true } },
    ]);
    expect(JSON.stringify(client.snapshot())).not.toContain('server-owned-channel');
  });

  it('uses only server-listed shards and keeps direct chat provenance on the exact selector', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, [
      'list-1',
      'history-1',
      'interaction-1',
      'interrupt-1',
    ]);
    const inbound: unknown[] = [];
    client.on('inbound', event => inbound.push(event.message));

    expect(() => client.selectShard('shard-forged')).toThrow(/not in the server directory/u);
    client.refreshShards();
    expect(JSON.parse(String(socket.sent.at(-1)))).toMatchObject({
      requestId: 'list-1',
      action: 'companion.read',
      resource: 'shards.list',
      body: {},
    });
    socket.message({
      schemaVersion: 1,
      type: 'result',
      requestId: 'list-1',
      ok: true,
      result: [{
        shardId: 'shard-live-1',
        label: 'Research',
        purpose: 'Compare bounded sources',
        availability: 'available',
        startedAt: 1,
      }],
    });
    await flushAsyncMessage();

    client.selectShard('shard-live-1');
    expect(JSON.parse(String(socket.sent.at(-1)))).toMatchObject({
      requestId: 'history-1',
      action: 'companion.read',
      resource: 'shards.history',
      body: { shardId: 'shard-live-1' },
    });
    socket.message({
      schemaVersion: 1,
      type: 'result',
      requestId: 'history-1',
      ok: true,
      result: [{
        id: 'prior-1',
        role: 'assistant',
        content: 'Prior bounded response',
        createdAt: 2,
        attribution: {
          parentCompanionId: '11111111-1111-4111-8111-111111111111',
          shardId: 'shard-live-1',
        },
      }],
    });
    await flushAsyncMessage();
    expect(client.snapshot().session.activeShardId).toBe('shard-live-1');

    client.sendUserText('ask exact shard');
    expect(JSON.parse(String(socket.sent.at(-1)))).toMatchObject({
      requestId: 'interaction-1',
      action: 'companion.interact',
      resource: 'shards.interact',
      body: { shardId: 'shard-live-1', content: 'ask exact shard' },
    });
    client.interrupt();
    expect(JSON.parse(String(socket.sent.at(-1)))).toMatchObject({
      requestId: 'interrupt-1',
      resource: 'shards.interrupt',
      body: { shardId: 'shard-live-1', interactionId: 'interaction-1' },
    });
    expect(inbound).toContainEqual({
      type: 'message',
      data: { role: 'assistant', content: 'Prior bounded response', final: true },
    });
  });

  it('binds an in-flight response and interrupt to its originating shard across selection changes', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, [
      'list-1',
      'history-a',
      'interaction-a',
      'history-b',
      'interrupt-a',
    ]);
    const inbound: unknown[] = [];
    client.on('inbound', event => inbound.push(event.message));
    client.refreshShards();
    socket.message({
      schemaVersion: 1,
      type: 'result',
      requestId: 'list-1',
      ok: true,
      result: ['a', 'b'].map(shardId => ({
        shardId,
        label: `Shard ${shardId}`,
        purpose: 'Bounded task',
        availability: 'available',
        startedAt: 1,
      })),
    });
    await flushAsyncMessage();

    client.selectShard('a');
    socket.message({
      schemaVersion: 1,
      type: 'result',
      requestId: 'history-a',
      ok: true,
      result: [],
    });
    await flushAsyncMessage();
    client.sendUserText('question for A');

    client.selectShard('b');
    socket.message({
      schemaVersion: 1,
      type: 'result',
      requestId: 'history-b',
      ok: true,
      result: [],
    });
    await flushAsyncMessage();
    client.interrupt();
    expect(JSON.parse(String(socket.sent.at(-1)))).toMatchObject({
      requestId: 'interrupt-a',
      resource: 'shards.interrupt',
      body: { shardId: 'a', interactionId: 'interaction-a' },
    });
    socket.message({
      schemaVersion: 1,
      type: 'result',
      requestId: 'interaction-a',
      ok: true,
      result: {
        content: 'answer from A',
        channelId: 'shard:a:human',
        inputTokens: 1,
        outputTokens: 1,
        attribution: {
          parentCompanionId: '11111111-1111-4111-8111-111111111111',
          shardId: 'a',
        },
      },
    });
    await flushAsyncMessage();

    expect(inbound).not.toContainEqual({
      type: 'message',
      data: { role: 'assistant', content: 'answer from A', final: true },
    });
  });

  it('accepts the cancelled terminal of a stopped shard reply', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['list-1', 'history-1', 'shard-turn-1', 'stop-1']);
    client.refreshShards();
    socket.message({ schemaVersion: 1, type: 'result', requestId: 'list-1', ok: true, result: [
      { shardId: 'a', label: 'Shard', purpose: 'Bounded task', availability: 'available', startedAt: 1 },
    ] });
    await flushAsyncMessage();
    client.selectShard('a');
    socket.message({ schemaVersion: 1, type: 'result', requestId: 'history-1', ok: true, result: [] });
    await flushAsyncMessage();
    client.sendUserText('question for the shard');
    client.interrupt();
    expect(JSON.parse(String(socket.sent.at(-1)))).toMatchObject({
      resource: 'shards.interrupt', body: { shardId: 'a', interactionId: 'shard-turn-1' },
    });
    socket.message({ schemaVersion: 1, type: 'result', requestId: 'shard-turn-1', ok: false, error: { code: 'cancelled' } });
    await flushAsyncMessage();
    expect(socket.closeCalls).toEqual([]);
    expect(client.snapshot().state).toBe('ready');
  });

  it('clears the session and authority-bound approval state immediately on an authority close', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket);
    const store = new HubStreamStore(client);

    socket.message({
      schemaVersion: 1,
      type: 'event',
      event: {
        type: 'approval.requested',
        data: {
          id: 'approval-revoked',
          title: 'write file: redacted',
          requestedAt: '2026-07-17T00:00:00.000Z',
          redactedContext: 'Needs permission',
          status: 'pending',
          sourceSystem: 'tool-access',
          attribution: {
            parentId: '11111111-1111-4111-8111-111111111111',
            parentLabel: 'Companion',
          },
          action: 'write file',
          scope: 'redacted',
          reason: 'Needs permission',
          grantMode: { kind: 'once' },
        },
      },
    });
    socket.message({
      schemaVersion: 1,
      type: 'event',
      event: {
        type: 'approval.resolved',
        data: {
          id: 'approval-history',
          status: 'denied',
          resolvedAt: '2026-07-17T00:00:01.000Z',
        },
      },
    });
    await flushAsyncMessage();
    expect(store.snapshot().approvals).toHaveLength(1);
    expect(store.snapshot().approvalResolutions).toHaveProperty('approval-history');

    socket.serverClose(4401);

    expect(client.snapshot().session).toEqual({});
    expect(store.snapshot()).toMatchObject({
      connection: 'disconnected',
      session: null,
      approvals: [],
      approvalResolutions: {},
    });
    store.destroy();
  });

  it.each([
    ['discriminator-only ready', { schemaVersion: 1, type: 'session.ready' }],
    ['ready with injected authority', { ...READY, sessionId: 'forged' }],
    ['ready with unknown capability', { ...READY, capabilities: ['text', 'root_shell'] }],
    ['ready with malformed presentation', { ...READY, device: { id: 'display', label: '', credential: 'x' } }],
  ])('rejects %s', async (_label, malformed) => {
    const socket = new FakeSocket();
    const client = new CompanionGatewayClient({
      url: 'wss://fleet.example.test/companion-ui/companions/11111111-1111-4111-8111-111111111111/ws',
      webSocketFactory: () => socket,
      handshakeTimeoutMs: 1_000,
    });
    const connecting = client.connect();
    socket.open();
    socket.message(malformed);

    await expect(connecting).rejects.toThrow(/closed before attachment was ready/u);
    expect(socket.closeCalls).toContainEqual([4002, 'Protocol error']);
  });

  it('gives up on a gateway that never answers', async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeSocket();
      const client = new CompanionGatewayClient({ url: 'wss://fleet.example.test/ws', webSocketFactory: () => socket });
      const connecting = expect(client.connect()).rejects.toThrow('Companion attachment handshake timed out');
      await vi.advanceTimersByTimeAsync(10_000);
      await connecting;
      expect(socket.closeCalls).toEqual([[4002, 'Handshake timeout']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails closed on replayed, uncorrelated, or structurally incomplete results', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['request-1']);
    client.sendUserText('hello');
    socket.message({ schemaVersion: 1, type: 'result', requestId: 'request-replayed', ok: true });
    await flushAsyncMessage();

    expect(socket.closeCalls).toContainEqual([4002, 'Protocol error']);
  });

  it('uses exact confirmation, interrupt, and touch action families', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket, ['interaction-1', 'approval-1', 'touch-1']);
    client.sendUserText('hello');
    client.interrupt();
    client.sendApprovalDecision('approval-id', 'deny');
    client.sendTouchInteraction({ kind: 'headpat', region: 'head', count: 2, durationMs: 20 });

    expect(socket.sent.map(frame => JSON.parse(String(frame)))).toEqual([
      expect.objectContaining({ requestId: 'interaction-1', resource: 'conversation.interact' }),
      {
        schemaVersion: 1,
        requestId: 'approval-1',
        action: 'companion.interact',
        resource: 'conversation.interrupt',
        body: { interactionId: 'interaction-1' },
      },
      {
        schemaVersion: 1,
        requestId: 'touch-1',
        action: 'confirmations.resolve',
        resource: 'confirmations.resolve',
        body: { id: 'approval-id', decision: 'deny' },
      },
      {
        schemaVersion: 1,
        requestId: 'request-fallback',
        action: 'companion.interact',
        resource: 'conversation.touch',
        body: { kind: 'headpat', region: 'head', count: 2, durationMs: 20 },
      },
    ]);
  });

  it('fails closed on device.location and never sends raw coordinates over the gateway', async () => {
    const socket = new FakeSocket();
    const client = await connectClient(socket);

    expect(client.supportsDeviceLocation()).toBe(false);
    const before = socket.sent.length;
    expect(() =>
      client.sendDeviceLocation({ lat: 37.42, lon: -122.08, accuracyM: 12, timestamp: 1_700_000_000_000 }),
    ).toThrow(/terminate at a satellite hub/);

    // No frame was queued, and the coordinates never appear on the wire.
    expect(socket.sent.length).toBe(before);
    const wire = socket.sent.join('\n');
    expect(wire).not.toContain('37.42');
    expect(wire).not.toContain('-122.08');
    expect(wire).not.toContain('device.location');
  });
});

function flushAsyncMessage(): Promise<void> {
  return new Promise(resolve => globalThis.setTimeout(resolve, 0));
}
