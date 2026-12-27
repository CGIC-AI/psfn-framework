import { on, once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer, type ClientOptions } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../../shared/event-bus.js';
import { CompanionEventRelay } from '../backplane/companion-relay/relay.js';
import { companionDisplayOrigin } from './companion-display.js';
import { CompanionUiWebSocketAdapter } from './companion-ui-websocket.js';

const companionId = '11111111-1111-4111-8111-111111111111';
const origin = 'https://fleet.example.test';
const displayOrigin = 'https://display.example.test';
const key = 'synthetic-display-key-test';
const signedIn = { cookie: '__Host-psfn_session=' + 's'.repeat(43) };
const operator = { cookie: 'psfn_token=' + key };
const configure = { schemaVersion: 1, type: 'session.configure', eventCapabilities: ['approvals.v2'] };
const views = [{ source: 'back_camera', jpegBase64: '/9j/AAAA' }];
const turn = {
  schemaVersion: 1, requestId: 'glasses-1', action: 'companion.interact',
  resource: 'conversation.interact', body: { content: 'What do you see?' },
};
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0)) await close();
});

function peer(socket: WebSocket) {
  const messages = on(socket, 'message');
  const closed = once(socket, 'close');
  return {
    socket,
    closed,
    send(value: unknown) { socket.send(JSON.stringify(value)); },
    signal(value: unknown) { socket.send('!' + JSON.stringify(value)); },
    async read(): Promise<string> { return (await messages.next()).value[0].toString(); },
    async frame() { return JSON.parse(await this.read()) as Record<string, unknown>; },
  };
}

/** Both sides of the gateway run real WebSockets. The dialer redirects only the synthetic test origin. */
async function fixture(enabled = true) {
  const server = createServer();
  const relay = new WebSocketServer({ noServer: true });
  const eventRelay = new CompanionEventRelay({
    eventBus: new EventBus(), defaultCompanionId: companionId, approvalBindingOf: () => ({ companionId }),
  });
  const execute = vi.fn(async (_input: unknown) => ({ content: 'reply' }));
  const admitBrowserSession = vi.fn(async () => ({
    attachment: {
      deviceActor: { sessionRecordId: 'session-1' }, actor: { principalId: 'member-1' },
      channel: { id: 'thread-1' },
    },
    physicalCeiling: { capabilities: ['text', 'vision', 'audio_input', 'speech_to_text'],
      telemetryScopes: ['status', 'approvals', 'artifacts', 'tool_activity', 'emotion'] },
    authorizationEventId: 'event-1',
  }));
  const cancel = vi.fn(async () => undefined);
  const connect = vi.fn((_url: string, options: ClientOptions) => new WebSocket(address + '/bridge', options));
  const adapter = new CompanionUiWebSocketAdapter({
    canonicalOrigin: origin, eventRelay, authorityPollMs: 250,
    actionBroker: { admitBrowserSession, execute } as never,
    operatorKeys: [key], adminTokenCookieKey: key, operatorActionBroker: { execute },
    audioIngress: {
      available: () => true,
      start: async () => ({ writePcm: async () => undefined, stop: async () => undefined, cancel }),
    },
    screenAudioTranscript: async ({ transcript }) => transcript,
    ...(enabled ? { display: { origin: displayOrigin, roster: [{ companionId, displayName: 'Mira' }], connect } } : {}),
  });
  server.on('upgrade', (request, socket, head) => {
    if (request.url === '/bridge') {
      relay.handleUpgrade(request, socket, head, ws => relay.emit('connection', ws, request));
    } else adapter.handleUpgrade(request, socket, head);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port;
  const controls: WebSocket[] = [];
  cleanup.push(async () => {
    for (const socket of controls) if (socket.readyState === WebSocket.OPEN) socket.terminate();
    for (const socket of relay.clients) socket.terminate();
    await adapter.stop();
    relay.close();
    server.close();
  });
  function control(headers: Record<string, string> = signedIn, source = origin, suffix = '') {
    const socket = new WebSocket(address + '/companion-ui/companions/' + companionId + '/display' + suffix,
      { origin: source, headers: { host: new URL(origin).host, ...headers } });
    controls.push(socket);
    return socket;
  }
  async function begin(headers = signedIn) {
    const phone = peer(control(headers));
    expect(await phone.frame()).toEqual({ type: 'idle' });
    const connected = once(relay, 'connection');
    phone.send({ type: 'start' });
    expect(await phone.frame()).toEqual({ type: 'opening' });
    const [socket, request] = await connected;
    expect(request.headers.origin).toBe(origin);
    expect(request.headers.cookie).toBeUndefined();
    expect(request.headers.authorization).toBeUndefined();
    const bridge = peer(socket as WebSocket);
    const expiresAt = Date.now() + 60_000;
    bridge.signal({ type: 'code', code: '001234', expiresAt });
    expect(await phone.frame()).toEqual({ type: 'code', code: '001234', expiresAt });
    bridge.signal({ type: 'match', match: '0099', expiresAt });
    expect(await phone.frame()).toEqual({ type: 'match', match: '0099', expiresAt });
    return { phone, bridge };
  }
  async function link(headers = signedIn) {
    const { phone, bridge } = await begin(headers);
    phone.socket.send(Buffer.from('optional sprite packet'));
    phone.send({ type: 'confirm', match: '0099' });
    expect(await bridge.read()).toBe('optional sprite packet');
    expect(await bridge.read()).toBe('!' + JSON.stringify({
      type: 'confirm', match: '0099', companionId, displayName: 'Mira',
      provider: headers === operator ? 'admin_token' : 'discord',
    }));
    const linked = { type: 'linked', expiresAt: Date.now() + 600_000 };
    bridge.signal(linked);
    expect(await phone.frame()).toEqual(linked);
    return { phone, bridge, linked };
  }
  return { adapter, control, begin, link, execute, admitBrowserSession, connect, cancel };
}

describe('display pairing at the Companion UI gateway', () => {
  it('accepts only an exact configured HTTPS origin', () => {
    expect(companionDisplayOrigin(undefined)).toBeUndefined();
    expect(companionDisplayOrigin(displayOrigin)).toBe(displayOrigin);
    for (const value of ['not a url', 'https://name@display.example.test', 'http://localhost', displayOrigin + '/',
      displayOrigin + '/path', displayOrigin + '?source=untrusted', displayOrigin + '#section']) {
      expect(() => companionDisplayOrigin(value)).toThrow('exact HTTPS origin');
    }
  });

  it('requires an enabled same-origin signed-in cookie control with no query string', async () => {
    const { control, connect } = await fixture();
    for (const make of [() => control({}), () => control({ authorization: 'Bearer ' + key }),
      () => control(signedIn, displayOrigin), () => control(signedIn, origin, '?next=other')]) {
      await expect(once(make(), 'open')).rejects.toThrow(/403|404/u);
    }
    const disabled = await fixture(false);
    await expect(once(disabled.control(), 'open')).rejects.toThrow('404');
    expect(connect).not.toHaveBeenCalled();
  });

  it('carries live camera views and typed turns after closing the phone, then disconnects via a new tab', async () => {
    const f = await fixture();
    const { phone, bridge, linked } = await f.link();
    expect(f.connect).toHaveBeenCalledWith('wss://display.example.test/bridge',
      expect.objectContaining({ followRedirects: false, origin, perMessageDeflate: false }));
    phone.socket.close();
    await phone.closed;
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 45_000);
    const pong = once(bridge.socket, 'pong');
    bridge.socket.ping('still connected');
    expect((await pong)[0].toString()).toBe('still connected');
    bridge.send(configure);
    expect(await bridge.frame()).toMatchObject({
      type: 'session.ready', device: { id: 'display' }, telemetryScopes: ['status', 'emotion'], eventCapabilities: [],
    });
    bridge.send({ schemaVersion: 1, type: 'session.sight', views });
    bridge.send(turn);
    expect(await bridge.frame()).toMatchObject({ type: 'result', ok: true });
    expect(f.execute).toHaveBeenCalledWith(expect.objectContaining({ page: expect.objectContaining({ views }) }));

    bridge.send({ schemaVersion: 1, type: 'audio.start', requestId: 'stream-1' });
    expect(await bridge.frame()).toMatchObject({ type: 'audio.ready' });
    bridge.send({ schemaVersion: 1, type: 'display.detached' });
    bridge.send(configure);
    expect(await bridge.frame()).toMatchObject({ type: 'session.ready' });
    expect(f.cancel).toHaveBeenCalledOnce();
    bridge.send(turn);
    expect(await bridge.frame()).toMatchObject({ type: 'result', ok: true });
    expect(f.execute.mock.calls[1]?.[0]).toMatchObject({ page: { heard: false } });
    expect(f.execute.mock.calls[1]?.[0]).not.toHaveProperty('page.views');

    const other = peer(f.control(operator));
    expect(await other.frame()).toEqual({ type: 'idle' });
    const reopened = peer(f.control());
    expect(await reopened.frame()).toEqual(linked);
    reopened.send({ type: 'stop' });
    expect(await reopened.frame()).toEqual({ type: 'idle' });
    expect((await bridge.closed)[0]).toBe(1000);
  });

  it('cancels an unapproved link on mismatch and refuses unsolicited relay approval', async () => {
    const f = await fixture();
    const { phone, bridge } = await f.begin();
    phone.send({ type: 'confirm', match: '0098' });
    expect((await phone.closed)[0]).toBe(4403);
    await bridge.closed;
    const next = await f.begin();
    next.bridge.signal({ type: 'linked', expiresAt: Date.now() + 10_000 });
    expect(await next.phone.frame()).toEqual({ type: 'error' });
    await next.bridge.closed;
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('rechecks authority before approval and after losing the page', async () => {
    const f = await fixture();
    const first = await f.begin();
    f.admitBrowserSession.mockRejectedValueOnce(new Error('session revoked'));
    first.phone.send({ type: 'confirm', match: '0099' });
    await first.bridge.closed;
    expect((await first.phone.closed)[0]).toBe(4401);
    const { phone, bridge } = await f.link();
    phone.socket.close();
    await phone.closed;
    f.admitBrowserSession.mockRejectedValue(new Error('session revoked'));
    expect((await bridge.closed)[0]).toBe(4401);
  });

  it('revokes the operator link on sign-out and the next link on gateway shutdown', async () => {
    const f = await fixture();
    const first = await f.link(operator);
    first.phone.socket.close();
    await first.phone.closed;
    f.adapter.signOutOperatorDisplays();
    await first.bridge.closed;
    const second = await f.link(operator);
    await f.adapter.stop();
    await second.bridge.closed;
  });

  it.each([
    ['confirmations.list', 'confirmations.read', {}],
    ['confirmations.resolve', 'confirmations.resolve', { id: 'confirmation-1', decision: 'approve' }],
    ['artifact.preview', 'artifacts.read', { id: 'artifact-1' }],
    ['shards.interact', 'companion.interact', { shardId: 'shard-a', content: 'question' }],
  ])('denies %s on the gateway even if the relay forwards it', async (resource, action, body) => {
    const f = await fixture();
    const { bridge } = await f.link(operator);
    bridge.send(configure);
    await bridge.frame();
    bridge.send({ schemaVersion: 1, requestId: 'denied-1', resource, action, body });
    expect((await bridge.closed)[0]).toBe(4403);
    expect(f.execute).not.toHaveBeenCalled();
  });
});
