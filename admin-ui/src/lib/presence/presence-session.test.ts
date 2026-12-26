import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SatelliteHubWebSocketLike } from '$companion/api/client.js';
import { conversationUnderWay } from '$companion/fleet-session-renewal.js';
import { browserSocketUrl, PresenceSession, readAccess, type PresenceEnvironment, type PresenceView } from './presence-session';
import { turnOf } from './view';

const COMPANION = '11111111-1111-4111-8111-111111111111';
const NOW = Date.parse('2026-01-02T03:04:05.000Z');

interface SentFrame {
  type: string;
  resource?: string;
  requestId: string;
  eventCapabilities: string[];
  screen?: unknown;
}

class FakeSocket implements SatelliteHubWebSocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  send(data: string | ArrayBuffer | ArrayBufferView): void { this.sent.push(String(data)); }
  close(code?: number, reason?: string): void {
    // As a browser does. Thrown out of a timer or a message, it is seen by nobody.
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) throw new DOMException(`${code} may not be sent`, 'InvalidAccessError');
    this.end(code ?? 1005, reason ?? '');
  }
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

type Access = Awaited<ReturnType<PresenceEnvironment['access']>>;

function setup(options: { access?: () => Promise<Access>; hasVoice?: boolean; capabilities?: string[] } = {}) {
  const sockets: FakeSocket[] = [];
  const capture = { startFromUserGesture: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) };
  let failCapture: (error: Error) => void = () => undefined;
  let audio: Parameters<PresenceEnvironment['createCapture']>[0];
  let setSpeaking: (speaking: boolean) => void = () => undefined;
  let audible = false;
  // Like the real player it reports a change, not a state.
  const speak = (speaking: boolean) => {
    if (speaking !== audible) setSpeaking(audible = speaking);
  };
  const player = { open: vi.fn(() => true), play: vi.fn(), stop: vi.fn(() => { speak(false); }), close: vi.fn(), analyser: null };
  const environment: PresenceEnvironment = {
    access: options.access ?? (async () => 'allowed'),
    openSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    microphoneSupported: true,
    createCapture: (port, onFailure) => { audio = port; failCapture = onFailure; return capture; },
    createPlayer: (onSpeaking) => { setSpeaking = onSpeaking; return player; },
  };
  const views: PresenceView[] = [];
  const session = new PresenceSession('wss://garden.example.test/ws', view => { views.push(view); }, environment);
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
    /** From now on the microphone opens its stream as the real one does. */
    streamFromMicrophone: () => {
      capture.startFromUserGesture.mockImplementation(async () => {
        const starting = audio.start();
        const { requestId } = sockets.at(-1)!.frames('audio.start').at(-1)!;
        sockets.at(-1)!.message({ type: 'audio.ready', requestId });
        await starting;
      });
    },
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
    expect(page.view().movements).toEqual([{ action: movement, arrived: NOW }]);

    page.session.setBodyShown(false);
    expect(socket!.frames('session.configure').at(-1)!.eventCapabilities).not.toContain('embodiment.v1');
  });

  it('tells her how she is shown, also on the next line, and hands on the room she picks', async () => {
    const page = setup({ capabilities: ['text', 'avatar'] });
    const screen = { form: 'computer', shot: 'bust', backdrop: 'apartment', light: 'day', figure: 'own', drawn: 'still' } as const;
    page.session.setScreen(screen);
    page.session.setBodyShown(true);
    await page.openLine();
    await vi.advanceTimersByTimeAsync(1000);
    expect(page.sockets[0]!.frames('session.configure').at(-1)!.screen).toEqual(screen);
    expect(page.view().picks).toEqual({ backdrop: null, light: null });

    const id = '8c1f0a52-6d3b-4e0e-9a55-2f7d1c9b4e10';
    page.sockets[0]!.event({ type: 'embodiment.action', data: {
      id, provenance: 'chosen', expression: 'joy', intensity: 0.7, holdMs: 4000, timestamp: '2026-01-02T03:04:05.000Z', backdrop: 'studio',
    } });
    await page.flush();
    expect(page.view().picks).toEqual({ backdrop: { id, word: 'studio' }, light: null });

    page.sockets[0]!.end(1006, '');
    await vi.advanceTimersByTimeAsync(500);
    await page.openLine();
    await vi.advanceTimersByTimeAsync(1000);
    expect(page.sockets[1]!.frames('session.configure').at(-1)!.screen).toEqual(screen);
  });

  it.each(['signed_out', 'no_permission'] as const)('opens nothing where the answer is %s', async (answer) => {
    const page = setup({ access: async () => answer });
    await page.flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.view().phase).toBe(answer);
    expect(page.sockets).toHaveLength(0);
  });

  it('asks again who may be here before it opens another line', async () => {
    let access: Access = 'allowed';
    const page = setup({ access: async () => access });
    await page.openLine();
    access = 'no_permission';
    page.sockets[0]!.end(4401, 'authority changed');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.view().phase).toBe('no_permission');
    expect(page.sockets).toHaveLength(1);

    access = 'allowed';
    page.session.retry();
    await page.openLine();
    expect(page.view().phase).toBe('here');
  });

  it('keeps trying while the gateway cannot say who may be here', async () => {
    const answers: Array<() => Access> = [() => { throw new Error('503'); }, () => 'allowed'];
    const page = setup({ access: async () => answers.shift()!() });
    await page.flush();
    expect(page.view().phase).toBe('lost');
    await vi.advanceTimersByTimeAsync(500);
    await page.openLine();
    expect(page.view().phase).toBe('here');
  });

  it.each([
    ['in words', 'There you are.'], ['without words', ''],
  ])('gives denied words back, and goes on with the session that has replaced the old one: answered %s', async (_label, answer) => {
    const page = setup();
    await page.openLine();
    page.session.send('Hello');
    page.sockets[0]!.end(4403, 'action denied');
    expect(page.view()).toMatchObject({ phase: 'lost', heard: null, returned: 'Hello', notice: expect.stringMatching(/did not go through/u) });
    await vi.advanceTimersByTimeAsync(500);
    await page.openLine();
    expect(page.view()).toMatchObject({ phase: 'here', returned: null });

    // Her answer proves that this person may talk to her, so the next denial is a first one again.
    page.session.send('Hello');
    reply(page.sockets[1]!, answer);
    await page.flush();
    page.session.send('Yes');
    page.sockets[1]!.end(4403, 'action denied');
    expect(page.view()).toMatchObject({ phase: 'lost', returned: 'Yes' });
  });

  it('takes a second denial without an answer in between as the end', async () => {
    const page = setup();
    await page.openLine();
    page.session.send('Hello');
    page.sockets[0]!.end(4403, 'action denied');
    await vi.advanceTimersByTimeAsync(500);
    await page.openLine();
    page.session.send('Hello');
    page.sockets[1]!.end(4403, 'action denied');
    expect(page.view()).toMatchObject({ phase: 'no_permission', heard: null, returned: 'Hello' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.sockets).toHaveLength(2);
  });

  it('says that the account is linked to no contact here, and keeps the line', async () => {
    const page = setup();
    await page.openLine();
    page.session.send('Hello');
    const { requestId } = page.sockets[0]!.frames('conversation.interact')[0]!;
    page.sockets[0]!.message({ type: 'result', requestId, ok: false, error: { code: 'contact_unlinked' } });
    await page.flush();
    expect(page.view()).toMatchObject({
      phase: 'here', heard: null, notice: expect.stringMatching(/not linked to a contact here.*owner of this installation/u),
    });

    page.session.send('And now?');
    reply(page.sockets[0]!, 'There you are.');
    await page.flush();
    expect(page.view()).toMatchObject({ phase: 'here', notice: null, subtitle: 'There you are.' });
    expect(page.sockets).toHaveLength(1);
  });

  it('does not give back what she is already answering', async () => {
    const page = setup();
    await page.openLine();
    page.session.send('Tell me a story');
    const { requestId } = page.sockets[0]!.frames('conversation.interact')[0]!;
    page.sockets[0]!.message({ type: 'delta', requestId, sequence: 0, text: 'Once ' });
    await page.flush();
    page.session.stop();
    page.sockets[0]!.end(4403, 'action denied');
    expect(page.view()).toMatchObject({ phase: 'lost', returned: null });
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

  it('tries again after a line that nobody answers, and after a frame it does not know', async () => {
    const page = setup();
    await page.flush();
    await vi.advanceTimersByTimeAsync(10_500);
    expect(page.sockets).toHaveLength(2);
    await page.openLine();
    expect(page.view().phase).toBe('here');
    page.sockets[1]!.message({ type: 'surprise' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.sockets).toHaveLength(3);
  });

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

  it('takes no words along to the next line: another person may have signed in', async () => {
    const page = setup();
    await page.openLine();
    page.session.send('Only for you');
    reply(page.sockets[0]!, 'Our secret');
    await page.flush();
    expect(page.view().subtitle).toBe('Our secret');

    page.sockets[0]!.end(4401, 'authority changed');
    expect(page.view()).toMatchObject({ subtitle: null, heard: null });
    await vi.advanceTimersByTimeAsync(500);
    await page.openLine();
    expect(page.view()).toMatchObject({ phase: 'here', subtitle: null, heard: null });
  });

  it('shows her last words again once the thread has been read', async () => {
    const page = setup();
    await page.openLine();
    page.sockets[0]!.end(4401, 'authority changed');
    await vi.advanceTimersByTimeAsync(500);
    await page.openLine();
    const { requestId } = page.sockets[1]!.frames('conversation.history')[0]!;
    page.sockets[1]!.message({
      type: 'result', requestId, ok: true, result: [{ role: 'assistant', content: 'As I said', createdAt: Date.now() - 1_000 }],
    });
    await page.flush();
    expect(page.view().subtitle).toBe('As I said');
  });
});

describe('who may be with her', () => {
  const answered = (status: number, companions: string[] = []) => readAccess(COMPANION, async () => Response.json({
    schemaVersion: 1,
    companions: companions.map(companionId => ({
      companionId, displayName: 'Orchid', websocketPath: `/companion-ui/companions/${companionId}/ws`,
    })),
  }, { status }));
  const OTHER = '22222222-2222-4222-8222-222222222222';

  it('is what the gateway says of the selected companion', async () => {
    await expect(answered(200, [OTHER, COMPANION])).resolves.toBe('allowed');
    await expect(answered(200, [OTHER])).resolves.toBe('no_permission');
    await expect(answered(401)).resolves.toBe('signed_out');
    await expect(answered(503)).rejects.toThrow('503');
  });
});

describe('talking with her', () => {
  it('shows her words while they come, and for as long as they take to read', async () => {
    const page = setup();
    await page.openLine();
    expect(page.session.send('How are you?')).toBe(true);
    expect(page.view()).toMatchObject({ phase: 'thinking', heard: 'How are you?', canStop: true, said: 1 });
    const { requestId } = page.sockets[0]!.frames('conversation.interact')[0]!;
    page.sockets[0]!.message({ type: 'delta', requestId, sequence: 0, text: 'Very ' });
    await page.flush();
    expect(page.view()).toMatchObject({ phase: 'speaking', subtitle: 'Very ', said: 2 });
    expect(turnOf(page.view().phase)).toBe('talking');
    reply(page.sockets[0]!, 'Very well.');
    await page.flush();
    expect(page.view()).toMatchObject({ phase: 'here', subtitle: 'Very well.', canStop: false, said: 2 });
    await vi.advanceTimersByTimeAsync(3_700);
    expect(page.view().subtitle).toBeNull();
  });

  it('is over when she answers without words', async () => {
    const page = setup();
    await page.openLine();
    page.session.send('Just nod');
    expect(page.view()).toMatchObject({ phase: 'thinking', heard: 'Just nod' });
    await expect(conversationUnderWay()).resolves.toBe(true);
    reply(page.sockets[0]!, '');
    await page.flush();
    expect(page.view()).toMatchObject({ phase: 'here', heard: null, subtitle: null });
    await expect(conversationUnderWay()).resolves.toBe(false);
    // Nor are the words given back that she has answered already.
    page.sockets[0]!.end(4403, 'action denied');
    expect(page.view()).toMatchObject({ phase: 'lost', returned: null });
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
    // No page of this browser replaces the session now.
    await expect(conversationUnderWay()).resolves.toBe(true);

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
    page.session.stop();
    page.session.dispose();
    await page.flush();
    await expect(conversationUnderWay()).resolves.toBe(false);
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

  it('answers a microphone aloud, and no longer once she is muted', async () => {
    const page = setup({ hasVoice: true });
    await page.openLine();
    page.streamFromMicrophone();
    const [socket] = page.sockets;
    const asked = () => socket!.frames('session.configure').at(-1)!.eventCapabilities.includes('speech.v1');
    await page.session.toggleMicrophone();
    // Inside the touch: a phone opens no audio device later.
    expect(page.player.open.mock.invocationCallOrder[0]).toBeLessThan(page.capture.startFromUserGesture.mock.invocationCallOrder[0]!);
    await page.answer();
    expect([asked(), page.view().speech]).toEqual([true, 'on']);
    clip(socket!);
    await page.flush();
    expect(page.player.play).toHaveBeenCalledTimes(1);

    page.session.toggleSpeech();
    await page.answer();
    expect([asked(), page.view().speech, page.view().microphone]).toEqual([false, 'off', 'on']);
  });

  it('leaves her muted where the microphone does not start', async () => {
    const page = setup({ hasVoice: true });
    await page.openLine();
    page.capture.startFromUserGesture.mockRejectedValue(new Error('Microphone permission was denied'));
    await page.session.toggleMicrophone();
    expect(page.view()).toMatchObject({ microphone: 'off', speech: 'off' });
  });

  it('asks for no voice where the browser has no audio device', async () => {
    const page = setup({ hasVoice: true });
    await page.openLine();
    page.streamFromMicrophone();
    page.player.open.mockReturnValue(false);
    page.session.toggleSpeech();
    await page.session.toggleMicrophone();
    await page.flush();
    expect(page.view()).toMatchObject({ microphone: 'on', speech: 'unavailable' });
    expect(page.sockets[0]!.frames('session.configure').some(frame => frame.eventCapabilities.includes('speech.v1'))).toBe(false);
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
