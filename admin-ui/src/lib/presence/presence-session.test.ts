import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SatelliteHubWebSocketLike } from '$companion/api/client.js';
import { browserSocketUrl, PresenceSession, type PresenceEnvironment, type PresenceView } from './presence-session';
import { turnOf } from './view';

const COMPANION = '11111111-1111-4111-8111-111111111111';
const NOW = Date.parse('2026-01-02T03:04:05.000Z');

interface SentFrame {
  type: string;
  resource?: string;
  requestId: string;
  eventCapabilities: string[];
}

class FakeSocket implements SatelliteHubWebSocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  send(data: string | ArrayBuffer | ArrayBufferView): void { this.sent.push(String(data)); }
  close(code?: number, reason?: string): void { this.end(code ?? 1005, reason ?? ''); }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]);
  }

  open(): void {
    this.readyState = 1;
    this.dispatch('open', {});
  }
  end(code: number, reason: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatch('close', { code, reason });
  }
  message(frame: Record<string, unknown>): void {
    this.dispatch('message', { data: JSON.stringify({ schemaVersion: 1, ...frame }) });
  }
  event(event: Record<string, unknown>): void { this.message({ type: 'event', event }); }
  frames(type: string): SentFrame[] {
    return this.sent.map(frame => JSON.parse(frame) as SentFrame)
      .filter(frame => frame.type === type || frame.resource === type);
  }
  private dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function setup(options: { person?: () => Promise<string | null>; hasVoice?: boolean; capabilities?: string[] } = {}) {
  const sockets: FakeSocket[] = [];
  const capture = { startFromUserGesture: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) };
  let failCapture: (error: Error) => void = () => undefined;
  let setSpeaking: (speaking: boolean) => void = () => undefined;
  let audible = false;
  // Like the real player it reports a change, not a state.
  const speak = (speaking: boolean) => {
    if (speaking !== audible) setSpeaking(audible = speaking);
  };
  const player = { open: vi.fn(), play: vi.fn(), stop: vi.fn(() => { speak(false); }), close: vi.fn(), analyser: null };
  const environment: PresenceEnvironment = {
    person: options.person ?? (async () => 'owner'),
    openSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    microphoneSupported: true,
    createCapture: (_audio, onFailure) => { failCapture = onFailure; return capture; },
    createPlayer: (onSpeaking) => { setSpeaking = onSpeaking; return player; },
  };
  const views: PresenceView[] = [];
  const session = new PresenceSession(COMPANION, 'wss://garden.example.test/ws', view => { views.push(view); }, environment);
  const view = () => views.at(-1)!;
  const flush = () => vi.advanceTimersByTimeAsync(0);
  /** Answers the newest `session.configure` as the gateway does. */
  const answer = async (socket = sockets.at(-1)!) => {
    const asked = socket.frames('session.configure').at(-1)!.eventCapabilities;
    socket.message({
      type: 'session.ready',
      device: { id: 'browser', label: 'Browser' },
      capabilities: options.capabilities ?? ['text', 'audio_input', 'speech_to_text', 'touch', ...(options.hasVoice ? ['audio_output'] : [])],
      telemetryScopes: ['status', 'emotion'],
      eventCapabilities: asked.filter(name => name !== 'speech.v1' || options.hasVoice),
    });
    await flush();
  };
  const openLine = async () => {
    await flush();
    sockets.at(-1)!.open();
    await answer();
  };
  return {
    session, sockets, views, view, flush, answer, openLine, capture, player,
    failCapture: (error: Error) => { failCapture(error); },
    speak,
  };
}

const clip = (socket: FakeSocket) => {
  socket.event({ type: 'text', data: 'audio-init' });
  socket.event({ type: 'audio', data: 'AQID' });
  socket.event({ type: 'text', data: 'audio-end' });
};
const reply = (socket: FakeSocket, content: string) => {
  const { requestId } = socket.frames('conversation.interact').at(-1)!;
  socket.message({
    type: 'result', requestId, ok: true,
    result: { content, channelId: 'browser:owner', inputTokens: 1, outputTokens: 1 },
  });
};

beforeEach(() => { vi.useFakeTimers({ now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

describe('the line to her', () => {
  it('is the browser socket of the page itself', () => {
    expect(browserSocketUrl(COMPANION, { protocol: 'https:', host: 'garden.example.test' }))
      .toBe(`wss://garden.example.test/companion-ui/companions/${COMPANION}/ws`);
  });

  it('asks for her movements while she is on screen, and reads the thread', async () => {
    const page = setup();
    expect(page.view().phase).toBe('connecting');
    page.session.setBodyShown(true);
    await page.openLine();

    expect(page.view().phase).toBe('here');
    const [socket] = page.sockets;
    expect(socket!.frames('session.configure')[0]!.eventCapabilities).toContain('embodiment.v1');
    expect(socket!.frames('conversation.history')).toHaveLength(1);

    const movement = {
      id: '8c1f0a52-6d3b-4e0e-9a55-2f7d1c9b4e10', provenance: 'chosen', expression: 'joy', intensity: 0.7,
      holdMs: 4000, timestamp: '2026-01-02T03:04:05.000Z',
    };
    socket!.event({ type: 'embodiment.action', data: movement });
    await page.flush();
    expect(page.view().movements).toEqual([movement]);

    page.session.setBodyShown(false);
    expect(socket!.frames('session.configure').at(-1)!.eventCapabilities).not.toContain('embodiment.v1');
  });

  it('opens nothing for somebody who is signed out', async () => {
    const page = setup({ person: async () => null });
    await page.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.view().phase).toBe('signed_out');
    expect(page.sockets).toHaveLength(0);
  });

  it('takes a denied action as the end', async () => {
    const page = setup();
    await page.openLine();
    page.session.send('Hello');
    page.sockets[0]!.end(4403, 'action denied');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.view().phase).toBe('no_permission');
    expect(page.view().heard).toBeNull();
    expect(page.sockets).toHaveLength(1);
  });

  it.each([[4403, 'action failed'], [4401, 'authority changed'], [1012, 'server shutdown'], [1006, '']])(
    'tries again after %i "%s"', async (code, reason) => {
      const page = setup();
      await page.openLine();
      page.sockets[0]!.end(code, reason);
      expect(page.view().phase).toBe('lost');
      await vi.advanceTimersByTimeAsync(500);
      expect(page.sockets).toHaveLength(2);
      await page.openLine();
      expect(page.view().phase).toBe('here');
    },
  );

  it('waits longer each time, also when the line opens and closes at once', async () => {
    const page = setup();
    for (const pause of [500, 1_000, 2_000, 4_000]) {
      await page.openLine();
      const { length } = page.sockets;
      page.sockets.at(-1)!.end(4403, 'action failed');
      await vi.advanceTimersByTimeAsync(pause - 1);
      expect(page.sockets).toHaveLength(length);
      await vi.advanceTimersByTimeAsync(1);
      expect(page.sockets).toHaveLength(length + 1);
    }
    await page.openLine();
    await vi.advanceTimersByTimeAsync(30_000);
    const { length } = page.sockets;
    page.sockets.at(-1)!.end(1006, '');
    await vi.advanceTimersByTimeAsync(500);
    expect(page.sockets).toHaveLength(length + 1);
  });

  it('forgets the words of one person before another one comes', async () => {
    let person = 'owner';
    const page = setup({ person: async () => person });
    await page.openLine();
    page.session.send('Only for you');
    reply(page.sockets[0]!, 'Our secret');
    await page.flush();
    expect(page.view().subtitle).toBe('Our secret');

    person = 'visitor';
    page.sockets[0]!.end(4401, 'authority changed');
    await vi.advanceTimersByTimeAsync(500);
    await page.openLine();
    expect(page.view()).toMatchObject({ phase: 'here', subtitle: null, heard: null });
  });

  it('shows nothing of a line that opened after the person had changed', async () => {
    const answers = ['owner', 'visitor', 'visitor', 'visitor'];
    const page = setup({ person: async () => answers.shift() ?? 'visitor' });
    await page.openLine();
    expect(page.sockets).toHaveLength(2);
    expect(page.sockets[0]!.readyState).toBe(3);
    expect(page.view().phase).not.toBe('here');
    await page.openLine();
    expect(page.view().phase).toBe('here');
  });
});

describe('talking with her', () => {
  it('shows her words while they come, and for as long as they take to read', async () => {
    const page = setup();
    await page.openLine();
    expect(page.session.send('How are you?')).toBe(true);
    expect(page.view()).toMatchObject({ phase: 'thinking', heard: 'How are you?', canStop: true });
    const { requestId } = page.sockets[0]!.frames('conversation.interact')[0]!;
    page.sockets[0]!.message({ type: 'delta', requestId, sequence: 0, text: 'Very ' });
    await page.flush();
    expect(page.view()).toMatchObject({ phase: 'speaking', subtitle: 'Very ' });
    expect(turnOf(page.view().phase)).toBe('talking');
    reply(page.sockets[0]!, 'Very well.');
    await page.flush();
    expect(page.view()).toMatchObject({ phase: 'here', subtitle: 'Very well.', canStop: false });
    await vi.advanceTimersByTimeAsync(3_700);
    expect(page.view().subtitle).toBeNull();
  });

  it('does not show the last words of yesterday', async () => {
    const page = setup();
    await page.openLine();
    const { requestId } = page.sockets[0]!.frames('conversation.history')[0]!;
    page.sockets[0]!.message({
      type: 'result', requestId, ok: true,
      result: [{ role: 'assistant', content: 'Good night', createdAt: NOW - 86_400_000 }],
    });
    await page.flush();
    expect(page.view().subtitle).toBeNull();
  });

  it('keeps what could not be sent with the person', async () => {
    const page = setup();
    expect(page.session.send('Hello?')).toBe(false);
  });

  it('listens, and lets the person talk over her', async () => {
    const page = setup({ hasVoice: true });
    await page.openLine();
    await page.session.toggleMicrophone();
    expect(page.view()).toMatchObject({ phase: 'listening', microphone: 'on' });
    expect(page.session.busy).toBe(true);

    page.session.send('Tell me a story');
    page.speak(true);
    expect(page.view().phase).toBe('speaking');
    const words = { type: 'message', data: { role: 'user', content: 'Wait', live: true, final: false } };
    page.sockets[0]!.event(words);
    page.sockets[0]!.event(words);
    await page.flush();
    expect(page.sockets[0]!.frames('conversation.interrupt')).toHaveLength(1);

    await page.session.toggleMicrophone();
    expect(page.capture.stop).toHaveBeenCalled();
    expect(page.view().microphone).toBe('off');
  });

  it('says why the microphone went off', async () => {
    const page = setup();
    await page.openLine();
    await page.session.toggleMicrophone();
    page.failCapture(new Error('Microphone permission was lost'));
    expect(page.view()).toMatchObject({ microphone: 'off', notice: expect.stringMatching(/permission/u) });
    await page.session.toggleMicrophone();
    expect(page.view().notice).toBeNull();
    page.sockets[0]!.end(4401, 'authority changed');
    expect(page.view()).toMatchObject({ microphone: 'off', notice: expect.stringMatching(/microphone is off/u) });
  });

  it('offers no microphone where the gateway takes no audio', async () => {
    const page = setup({ capabilities: ['text'] });
    await page.openLine();
    await page.session.toggleMicrophone();
    expect(page.view().microphone).toBe('unavailable');
    expect(page.capture.startFromUserGesture).not.toHaveBeenCalled();
  });
});

describe('hearing her', () => {
  it('asks, plays every clip once, and stops', async () => {
    const page = setup({ hasVoice: true });
    await page.openLine();
    expect(page.sockets[0]!.frames('session.configure')[0]!.eventCapabilities).not.toContain('speech.v1');
    page.session.toggleSpeech();
    expect(page.player.open).toHaveBeenCalledTimes(1);
    expect(page.view().speech).toBe('asking');
    await page.answer();
    expect(page.view().speech).toBe('on');

    clip(page.sockets[0]!);
    clip(page.sockets[0]!);
    await page.flush();
    expect(page.player.play.mock.calls.map(([{ id }]) => id)).toEqual(['utterance-1', 'utterance-2']);

    page.player.stop.mockClear();
    page.sockets[0]!.event({ type: 'action', data: 'pause-audio' });
    await page.flush();
    expect(page.player.stop).toHaveBeenCalled();

    page.session.toggleSpeech();
    expect(page.view().speech).toBe('off');
    expect(page.sockets[0]!.frames('session.configure').at(-1)!.eventCapabilities).not.toContain('speech.v1');
    clip(page.sockets[0]!);
    await page.flush();
    expect(page.player.play).toHaveBeenCalledTimes(2);
  });

  it('says that she has no voice where the gateway does not answer with one', async () => {
    const page = setup();
    await page.openLine();
    page.session.toggleSpeech();
    await page.answer();
    expect(page.view().speech).toBe('asking');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(page.view().speech).toBe('unavailable');
  });

  it('goes on being heard after a reconnect', async () => {
    const page = setup({ hasVoice: true });
    await page.openLine();
    page.session.toggleSpeech();
    await page.answer();
    page.sockets[0]!.end(1006, '');
    await vi.advanceTimersByTimeAsync(500);
    await page.openLine();
    expect(page.sockets[1]!.frames('session.configure')[0]!.eventCapabilities).toContain('speech.v1');
    expect(page.view().speech).toBe('on');
  });

  it('stops her voice and her answer with one button', async () => {
    const page = setup({ hasVoice: true });
    await page.openLine();
    page.session.send('Tell me a story');
    page.session.stop();
    expect(page.player.stop).toHaveBeenCalled();
    expect(page.sockets[0]!.frames('conversation.interrupt')).toHaveLength(1);
  });
});

describe('leaving', () => {
  it('stops the microphone, the sound, the socket and every timer', async () => {
    const page = setup({ hasVoice: true });
    await page.openLine();
    page.session.toggleSpeech();
    await page.session.toggleMicrophone();
    page.session.dispose();
    await page.flush();
    expect(page.capture.stop).toHaveBeenCalled();
    expect(page.player.close).toHaveBeenCalled();
    expect(page.sockets[0]!.readyState).toBe(3);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(page.sockets).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('opens nothing when it is left before the first answer', async () => {
    const page = setup();
    page.session.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.sockets).toHaveLength(0);
  });
});
