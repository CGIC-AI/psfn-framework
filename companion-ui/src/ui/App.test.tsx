import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HER_VIEW_LINK } from '../lib/start-view.js';
import { App } from './App.js';

/** A microphone that is always allowed, and hears nothing by itself. */
vi.mock('../lib/audio/browser-microphone.js', async (original) => {
  const actual = await original<typeof import('../lib/audio/browser-microphone.js')>();
  return {
    ...actual,
    browserMicrophoneSupported: () => true,
    BrowserMicrophoneCapture: class extends actual.BrowserMicrophoneCapture {
      constructor(...[relay, options]: ConstructorParameters<typeof actual.BrowserMicrophoneCapture>) {
        super(relay, { ...options, openMicrophone: async () => ({ activate: () => undefined, close: async () => undefined }) });
      }
    },
  };
});

const CANOPY = '11111111-1111-4111-8111-111111111111';
const MAPLE = '22222222-2222-4222-8222-222222222222';
const PARTNER = 'a'.repeat(64);
const pathOf = (companionId: string) => `/companion-ui/companions/${companionId}/ws`;

/** The gateway's end of one connection. */
class GatewaySocket extends EventTarget {
  readyState = 0;
  bufferedAmount = 0;
  readonly frames: Array<Record<string, unknown>> = [];

  constructor(readonly url: string) {
    super();
    sockets.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }

  send(raw: unknown): void {
    if (typeof raw !== 'string') return;
    const frame = JSON.parse(raw) as Record<string, unknown>;
    this.frames.push(frame);
    if (frame.type === 'session.configure') {
      this.receive({
        type: 'session.ready', device: { id: 'browser', label: 'Browser' }, telemetryScopes: ['status', 'approvals'],
        capabilities: ['text', 'touch', 'audio_input', 'speech_to_text', 'audio_output', 'vision', 'avatar'],
        eventCapabilities: frame.eventCapabilities,
      });
    } else if (frame.type === 'audio.start') this.receive({ type: 'audio.ready', requestId: frame.requestId });
    else if (frame.type === 'audio.stop') this.receive({ type: 'audio.stopped', requestId: frame.requestId });
  }

  close(): void {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }

  receive(frame: Record<string, unknown>): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ schemaVersion: 1, ...frame }) }));
  }

  /** Everything that arrives before the page draws again. */
  async events(...events: ReadonlyArray<Record<string, unknown>>): Promise<void> {
    await act(async () => { for (const event of events) this.receive({ type: 'event', event }); });
  }

  sent(name: string): Array<Record<string, unknown>> {
    return this.frames.filter(frame => frame.type === name || frame.resource === name);
  }
}

/** Plays every clip until it is stopped. */
class EndlessAudioContext {
  readonly destination = {};
  async resume(): Promise<void> {}
  async close(): Promise<void> {}
  async decodeAudioData() { return this.createBuffer(1, 9_600, 48_000); }
  createBuffer(_channels: number, length: number, sampleRate: number) {
    return { sampleRate, length, getChannelData: () => new Float32Array(length), copyToChannel: () => undefined };
  }

  createBufferSource() {
    const source = { buffer: null, onended: null as (() => void) | null, connect: () => undefined, start: () => undefined, stop: () => source.onended?.() };
    return source;
  }
}

const said = (content: string) => ({ type: 'message', data: { role: 'user', content, final: true } });
const heard = (content: string) => ({ type: 'message', data: { role: 'user', content, live: true } });
const SENTENCE = [{ type: 'text', data: 'audio-init' }, { type: 'audio', data: 'AQID' }, { type: 'text', data: 'audio-end' }];

let sockets: GatewaySocket[] = [];
let person: string | null = PARTNER;
let companions: ReadonlyArray<readonly [string, string]> = [];
const track = { stop: vi.fn(), addEventListener: () => undefined };

beforeEach(() => {
  sockets = [];
  person = PARTNER;
  companions = [[CANOPY, 'Canopy'], [MAPLE, 'Maple']];
  track.stop.mockReset();
  localStorage.clear();
  window.history.replaceState(null, '', '/companion-ui/');
  const answers: Record<string, () => unknown> = {
    'session/status': () => (person === null ? { schemaVersion: 1, state: 'signed_out' } : {
      schemaVersion: 1, state: 'signed_in', displayStateBinding: person, websocketPath: pathOf(CANOPY),
      human: { provider: 'discord', label: 'Partner', role: 'owner' },
    }),
    'session/csrf': () => ({ csrfToken: 'c'.repeat(43) }),
    'session/refresh': () => ({
      csrfToken: 'c'.repeat(43), principalStatus: 'active',
      idleExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), absoluteExpiresAt: new Date(Date.now() + 7_200_000).toISOString(),
    }),
    companions: () => ({
      schemaVersion: 1,
      companions: companions.map(([companionId, displayName]) => ({
        companionId, displayName, websocketPath: pathOf(companionId),
      })),
    }),
    approvals: () => ({ schemaVersion: 1, approvals: [] }),
  };
  vi.stubGlobal('fetch', async (url: string) => {
    const name = String(url).split('/v1/fleet-auth/')[1] ?? '';
    if (name === 'logout') return new Response(null, { status: 204 });
    const answer = answers[name];
    return answer ? Response.json(answer(), { headers: { 'Cache-Control': 'no-store' } }) : new Response(null, { status: 404 });
  });
  vi.stubGlobal('WebSocket', GatewaySocket);
  vi.stubGlobal('AudioContext', EndlessAudioContext);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }));
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: async (_name: string, _options: unknown, run: () => unknown) => await run(),
    query: async () => ({ held: [] }),
  } });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
    getUserMedia: async () => ({ getTracks: () => [track], getVideoTracks: () => [track] }),
  } });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const press = async (name: string) => { await act(async () => { fireEvent.click(screen.getByRole('button', { name })); }); };

const online = async (value: boolean) => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(value);
  await act(async () => { window.dispatchEvent(new Event(value ? 'online' : 'offline')); });
};
const connected = async () => { await waitFor(() => { expect(screen.getByLabelText('Connection ready').textContent).toBe('ready'); }); };

async function openPage(): Promise<GatewaySocket> {
  render(<App />);
  await connected();
  return sockets.at(-1)!;
}

describe('speaking with her', () => {
  async function listening(): Promise<GatewaySocket> {
    const gateway = await openPage();
    await press('Avatar');
    await press('Start hands-free voice');
    return gateway;
  }
  async function talking(): Promise<GatewaySocket> {
    const gateway = await listening();
    await act(async () => { gateway.receive({ type: 'audio.turn.started', requestId: gateway.frames.find(frame => frame.type === 'audio.start')!.requestId }); });
    await gateway.events(said('What is the weather today?'));
    return gateway;
  }

  it('leaves it to the gateway which words stop her, and falls silent when it says so', async () => {
    const gateway = await talking();
    const speaks = () => screen.queryByRole('button', { name: 'Stop Canopy speaking' }) !== null;
    await gateway.events(heard('And what about tomorrow'));
    await gateway.events(...SENTENCE);
    expect(speaks()).toBe(true);
    await gateway.events(heard('And what about tomorrow evening'));
    expect(speaks()).toBe(true);
    await gateway.events(heard('Wait'), { type: 'action', data: 'pause-audio' });
    expect(speaks()).toBe(false);
    expect(gateway.sent('audio.interrupt')).toEqual([]);
    await gateway.events(...SENTENCE);
    await press('Stop Canopy speaking');
    expect(speaks()).toBe(false);
    expect(gateway.sent('audio.interrupt')).toHaveLength(1);
  });

  it('does not say that she speaks while her answer waits for somebody to finish', async () => {
    const gateway = await talking();
    await gateway.events(heard('And what about'), SENTENCE[0]!);
    expect(screen.queryByText('Speaking')).toBeNull();
    // She can be stopped before the first sound.
    expect(screen.getByRole('button', { name: 'Stop Canopy speaking' })).toBeTruthy();
    await gateway.events(heard(''));
    expect(screen.getByText('Speaking')).toBeTruthy();
  });

  it('leaves the reply to a typed message to its end when somebody makes a sound, and to the Stop button', async () => {
    const gateway = await listening();
    await press('Write a message');
    await act(async () => { fireEvent.change(screen.getByLabelText('Write to Canopy'), { target: { value: 'When does the parcel come?' } }); });
    await press('Send to Canopy');
    const { requestId } = gateway.sent('conversation.interact')[0]!;
    await act(async () => { gateway.receive({ type: 'delta', requestId, sequence: 0, text: 'It comes on Friday' }); });
    await gateway.events(heard('Hm'));
    await gateway.events(heard(''));
    expect(gateway.sent('conversation.interrupt')).toEqual([]);
    await press('Stop this reply');
    expect(gateway.sent('conversation.interrupt')).toMatchObject([{ body: { interactionId: requestId } }]);
  });
});

describe('an account that is linked to no contact here', () => {
  it('is told who can repair that, and may write again', async () => {
    const gateway = await openPage();
    const write = async (words: string) => {
      await act(async () => { fireEvent.change(screen.getByLabelText('Message your companion'), { target: { value: words } }); });
      await press('Send message');
      return gateway.sent('conversation.interact').at(-1)!.requestId;
    };
    const requestId = await write('Hello');
    await act(async () => { gateway.receive({ type: 'result', requestId, ok: false, error: { code: 'contact_unlinked' } }); });
    const notice = () => screen.queryByText(/not linked to a contact here.*The owner of this installation can repair that/u);
    expect(notice()).toBeTruthy();
    expect(sockets).toHaveLength(1);
    await write('Hello again');
    expect(notice()).toBeNull();
  });
});

describe('what the person lets her see', () => {
  it('keeps the attachment and camera menus to their actions', async () => {
    await openPage();
    await press('Open attachment menu');
    const attachments = screen.getByRole('group', { name: 'Attachments' });
    expect(attachments.querySelector('p')).toBeNull();
    expect(attachments.textContent).toContain('Use the camera');
    await press('Open attachment menu');
    await press('Avatar');
    await press('Show her something');
    expect(screen.getByRole('group', { name: 'What she can see' }).querySelector('p')).toBeNull();
  });

  async function sharing(): Promise<void> {
    await openPage();
    await press('Avatar');
    await press('Show her something');
    await press('Use the camera');
    expect(screen.getByRole('button', { name: 'Turn the camera off' })).toBeTruthy();
  }

  it('stays on for them, and in their hands, while the device is offline for a moment', async () => {
    await sharing();
    await online(false);
    expect(screen.getByLabelText('Connection idle')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn the camera off' })).toBeTruthy();
    await online(true);
    await connected();
    expect(track.stop).not.toHaveBeenCalled();
  });

  it.each([['another person', 'b'.repeat(64)], ['nobody', null]])('ends when %s is signed in after that', async (_, next) => {
    await sharing();
    await online(false);
    person = next;
    await online(true);
    await waitFor(() => { expect(track.stop).toHaveBeenCalled(); });
  });

  it('ends, and the microphone with it, when the person may no longer talk to any companion', async () => {
    await sharing();
    await press('Start hands-free voice');
    expect(sockets.at(-1)!.sent('audio.start')).toHaveLength(1);
    await online(false);
    expect(track.stop).not.toHaveBeenCalled();
    companions = [];
    await online(true);
    await waitFor(() => { expect(track.stop).toHaveBeenCalled(); });
    companions = [[CANOPY, 'Canopy']];
    await online(false);
    await online(true);
    await connected();
    expect(sockets.at(-1)!.sent('audio.start')).toEqual([]);
  });

  it.each([
    ['signs out', ['Open settings', 'Log out']],
    ['chooses another companion', ['Open settings', 'Choose a companion', 'Talk to Maple']],
  ])('ends at once when somebody %s', async (_, steps) => {
    await sharing();
    for (const step of steps) await press(step);
    expect(track.stop).toHaveBeenCalled();
  });
});

describe('the view the app opens with', () => {
  const herView = () => screen.getByRole('button', { name: 'Avatar' }).getAttribute('aria-pressed') === 'true';
  const openAgain = async (address = '/companion-ui/') => {
    cleanup();
    window.history.replaceState(null, '', address);
    await openPage();
  };

  it('is the one that was used last on this device', async () => {
    await openPage();
    expect(herView()).toBe(false);
    await press('Avatar');
    await openAgain();
    expect(herView()).toBe(true);
    await press('Thread');
    await openAgain();
    expect(herView()).toBe(false);
  });

  it('is hers when a link asks for it, once', async () => {
    await openAgain(HER_VIEW_LINK);
    expect(herView()).toBe(true);
    expect(window.location.pathname + window.location.hash).toBe('/companion-ui/');
    await openAgain();
    expect(herView()).toBe(true);
  });

  it('opens Glasses in Settings from a shortcut on first load and while already running', async () => {
    const request = fetch;
    vi.stubGlobal('fetch', async (url: string) => {
      const response = await request(url);
      if (url.endsWith('/session/status')) response.headers.set('X-Companion-Display-Origin', 'https://display.example.test');
      return response;
    });
    await openAgain('/companion-ui/#glasses');
    const pairing = () => sockets.filter(socket => socket.url.endsWith('/display')).at(-1)!;
    await waitFor(() => expect(pairing()?.url).toBe('ws://' + window.location.host + pathOf(CANOPY).replace('/ws', '/display')));
    expect(pairing().frames).toEqual([]);
    expect(screen.getByRole('region', { name: 'Glasses' }).previousElementSibling).toBeNull();
    expect(window.location.hash).toBe('');
    await press('Close Settings');
    expect(pairing().readyState).toBe(3);
    await act(async () => {
      window.history.replaceState(null, '', '/companion-ui/#glasses');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(pairing().readyState).toBe(1);
    expect(screen.getByRole('button', { name: 'Generate pairing code' })).toBeTruthy();
    expect(window.location.hash).toBe('');
  });

  it('is still known when somebody signs in again', async () => {
    await openAgain(HER_VIEW_LINK);
    await press('Open settings');
    await press('Log out');
    expect(herView()).toBe(false);
    await openAgain();
    expect(herView()).toBe(true);
  });
});

describe('full screen', () => {
  const full = () => document.querySelector('main')!.dataset.fullScreen;
  async function filled(): Promise<GatewaySocket> {
    const gateway = await openPage();
    await press('Avatar');
    await press('Full screen');
    expect(full()).toBe('on');
    return gateway;
  }

  it('belongs to her view, whether or not she has a body, and leads back', async () => {
    await openPage();
    expect(screen.queryByRole('button', { name: 'Full screen' })).toBeNull();
    await press('Avatar');
    await press('Full screen');
    expect(full()).toBe('on');
    await press('Leave full screen');
    expect(full()).toBeUndefined();
    expect(sockets).toHaveLength(1);
  });

  it.each([['her view is closed', 'Thread'], ['settings open', 'Choose an appearance']])('ends when %s', async (_, step) => {
    await filled();
    await press(step);
    expect(full()).toBeUndefined();
  });

  it('gives Escape to the text field first', async () => {
    await filled();
    await press('Write a message');
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Write to Canopy'), { key: 'Escape' }); });
    expect(screen.queryByLabelText('Write to Canopy')).toBeNull();
    expect(full()).toBe('on');
    await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }); });
    expect(full()).toBeUndefined();
  });

  it('shows the controls again when a message comes, not with every word of it', async () => {
    const gateway = await openPage();
    await press('Avatar');
    vi.useFakeTimers();
    try {
      await press('Full screen');
      const later = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms); }); };
      const says = async (content: string, live: boolean) => { await gateway.events({ type: 'message', data: { role: 'assistant', content, live, final: !live } }); };
      await later(4_000);
      expect(full()).toBe('quiet');
      await says('There', true);
      expect(full()).toBe('on');
      await later(3_000);
      await says('There you', true);
      await later(1_000);
      expect(full()).toBe('quiet');
      await says('There you are.', false);
      expect(full()).toBe('quiet');
      await gateway.events(said('Here I am.'));
      expect(full()).toBe('on');
    } finally {
      vi.useRealTimers();
    }
  });
});
