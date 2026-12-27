import { CompanionUiActionDeniedError } from '../../boundary/gateway/companion-ui-action-broker.js';
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { deriveApiKeyPrincipalId } from '../backplane/http/auth.js';
import { CompanionUiWebSocketAdapter } from './companion-ui-websocket.js';
import { EventBus } from '../../shared/event-bus.js';
import { CompanionEventRelay } from '../backplane/companion-relay/relay.js';
import { WEBSOCKET_OUTPUT_LIMITS } from '../../shared/net/bounded-websocket-output.js';

// Key path (psfn-framework-7oh9y): an ADMIN_TOKEN / API_KEY bearer on the
// upgrade is a complete human authority. No Hub, no device assertion, no fleet
// SSO session is required, and none may ride along.

const companionId = '11111111-1111-4111-8111-111111111111';
const adminToken = 'admin-token-with-more-than-sixteen-characters';
const apiKey = 'api-key-with-more-than-sixteen-characters-too';
const satelliteKey = 'satellite-key-with-more-than-sixteen-characters';
const origin = 'http://127.0.0.1:10183';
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
  send(value: string, _options?: unknown, callback?: (error?: Error) => void): void {
    this.sent.push(value);
    callback?.();
  }
  pong(_value: Buffer, _mask?: boolean, callback?: (error?: Error) => void): void { callback?.(); }
  terminate(): void { this.readyState = WebSocket.CLOSED; this.emit('close'); }
  close(...args: unknown[]): void { this.closeArgs = args; this.readyState = WebSocket.CLOSED; this.emit('close'); }
}

function request(
  headers: Record<string, string>,
  overrides: Partial<IncomingMessage> = {},
): IncomingMessage {
  return {
    url: `/companion-ui/companions/${companionId}/ws`,
    method: 'GET',
    headers,
    rawHeaders: Object.entries(headers).flatMap(([name, value]) => [name, value]),
    socket: {} as IncomingMessage['socket'],
    ...overrides,
  } as IncomingMessage;
}

function keyRequest(bearer = adminToken, extra: Record<string, string> = {}): IncomingMessage {
  return request({
    host: '127.0.0.1:10183',
    origin,
    authorization: `Bearer ${bearer}`,
    ...extra,
  });
}

function fixture(options: {
  keys?: readonly string[];
  adminCookie?: boolean;
  freshSockets?: boolean;
} = {}) {
  const eventBus = new EventBus();
  const eventRelay = new CompanionEventRelay({
    eventBus,
    defaultCompanionId: companionId,
    approvalBindingOf: () => ({ companionId }),
  });
  const webSocket = new FakeWebSocket();
  const webSockets: FakeWebSocket[] = [];
  const handleUpgrade = vi.fn((_request, _socket, _head, callback) => {
    const accepted = options.freshSockets ? new FakeWebSocket() : webSocket;
    webSockets.push(accepted);
    callback(accepted);
  });
  const operatorExecute = vi.fn(async () => ({ content: 'operator reply' }));
  const adapter = new CompanionUiWebSocketAdapter({
    canonicalOrigin: origin,
    operatorKeys: options.keys ?? [adminToken, apiKey],
    ...(options.adminCookie ? { adminTokenCookieKey: adminToken } : {}),
    operatorActionBroker: { execute: operatorExecute },
    eventRelay,
    authorityPollMs: 60_000,
    createWebSocketServer: () => ({
      handleUpgrade,
      close: (callback: (error?: Error) => void) => callback(),
    }) as never,
  });
  return { adapter, eventBus, handleUpgrade, operatorExecute, webSocket, webSockets };
}

async function admitted(f: ReturnType<typeof fixture>, req: IncomingMessage): Promise<FakeSocket> {
  const tcp = new FakeSocket();
  expect(f.adapter.handleUpgrade(req, tcp as unknown as Duplex, Buffer.alloc(0))).toBe(true);
  await vi.waitFor(() => expect(f.handleUpgrade).toHaveBeenCalled());
  return tcp;
}

async function denied(f: ReturnType<typeof fixture>, req: IncomingMessage): Promise<FakeSocket> {
  const tcp = new FakeSocket();
  expect(f.adapter.handleUpgrade(req, tcp as unknown as Duplex, Buffer.alloc(0))).toBe(true);
  await vi.waitFor(() => expect(tcp.destroyed).toBe(true));
  expect(tcp.written.startsWith('HTTP/1.1 403')).toBe(true);
  expect(f.handleUpgrade).not.toHaveBeenCalled();
  return tcp;
}

describe('Companion UI WebSocket operator key path', () => {
  it('terminates only the pressured socket when a protocol pong would cross the output cap', async () => {
    const f = fixture();
    await admitted(f, keyRequest());
    f.webSocket.bufferedAmount = WEBSOCKET_OUTPUT_LIMITS.maxPendingBytes;

    f.webSocket.emit('ping', Buffer.of(1));

    await vi.waitFor(() => expect(f.webSocket.readyState).toBe(WebSocket.CLOSED));
    expect(f.operatorExecute).not.toHaveBeenCalled();
    await f.adapter.stop();

    const recovered = fixture();
    await admitted(recovered, keyRequest());
    recovered.webSocket.emit('message', CONFIGURE, false);
    await vi.waitFor(() => expect(recovered.webSocket.sent).toHaveLength(1));
    expect(recovered.webSocket.readyState).toBe(WebSocket.OPEN);
    await recovered.adapter.stop();
  });

  it('rejects a connection beyond the finite socket population before upgrading it', async () => {
    const f = fixture({ freshSockets: true });
    for (let index = 0; index < WEBSOCKET_OUTPUT_LIMITS.maxConnections; index += 1) {
      const tcp = new FakeSocket();
      f.adapter.handleUpgrade(keyRequest(), tcp as unknown as Duplex, Buffer.alloc(0));
      await vi.waitFor(() => expect(f.handleUpgrade).toHaveBeenCalledTimes(index + 1));
      expect(tcp.destroyed).toBe(false);
    }

    const excess = new FakeSocket();
    f.adapter.handleUpgrade(keyRequest(), excess as unknown as Duplex, Buffer.alloc(0));
    await vi.waitFor(() => expect(excess.destroyed).toBe(true));
    expect(excess.written.startsWith('HTTP/1.1 503')).toBe(true);
    expect(f.handleUpgrade).toHaveBeenCalledTimes(WEBSOCKET_OUTPUT_LIMITS.maxConnections);
    await f.adapter.stop();
  });

  it('composes without any Hub or fleet SSO authority and pins a loopback HTTP origin', () => {
    expect(() => fixture()).not.toThrow();
    expect(() => new CompanionUiWebSocketAdapter({
      canonicalOrigin: 'http://fleet.example.test',
      operatorKeys: [adminToken],
      operatorActionBroker: { execute: vi.fn() },
      eventRelay: fixture().adapter as never,
    })).toThrow(/HTTPS origin/u);
    expect(() => new CompanionUiWebSocketAdapter({
      canonicalOrigin: origin,
      eventRelay: fixture().adapter as never,
    })).toThrow(/fleet sign-in or an operator key/u);
  });

  it.each([['ADMIN_TOKEN', adminToken], ['API_KEY', apiKey]])(
    'admits an %s bearer as the human authority and dispatches frames with its principal',
    async (_label, key) => {
      const f = fixture();
      await admitted(f, keyRequest(key));
      f.webSocket.emit('message', CONFIGURE, false);
      await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(1));
      const ready = JSON.parse(f.webSocket.sent[0]!) as {
        type: string; device: { id: string }; capabilities: string[]; telemetryScopes: string[]; eventCapabilities: string[];
      };
      expect(ready.type).toBe('session.ready');
      expect(ready.device.id).toBe('operator-key');
      expect(ready.capabilities).toContain('text');
      expect(ready.capabilities).not.toContain('audio_output');
      // No STT ingress composed in this fixture: audio input is not advertised.
      expect(ready.capabilities).not.toContain('speech_to_text');
      expect(ready.telemetryScopes).toEqual(['status', 'approvals', 'artifacts', 'tool_activity', 'emotion']);
      expect(ready.eventCapabilities).toEqual(['approvals.v2']);

      const body = Buffer.from(JSON.stringify({
        schemaVersion: 1,
        requestId: 'req-1',
        action: 'companion.interact',
        resource: 'conversation.interact',
        body: { content: 'hello from the operator' },
      }));
      f.webSocket.emit('message', body, false);
      await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(2));
      expect(JSON.parse(f.webSocket.sent[1]!)).toEqual({
        schemaVersion: 1, type: 'result', requestId: 'req-1', ok: true, result: { content: 'operator reply' },
      });
      expect(f.operatorExecute).toHaveBeenCalledWith(expect.objectContaining({
        companionId,
        principal: { id: deriveApiKeyPrincipalId(key), mode: 'api_key' },
        physicalCeiling: expect.objectContaining({ capabilities: expect.arrayContaining(['text']) }),
      }));
      await f.adapter.stop();
    },
  );

  it('names each socket of one key, so that the agent can tell their turns apart', async () => {
    const f = fixture({ freshSockets: true });
    for (let index = 0; index < 2; index += 1) {
      f.adapter.handleUpgrade(keyRequest(), new FakeSocket() as unknown as Duplex, Buffer.alloc(0));
      await vi.waitFor(() => expect(f.webSockets).toHaveLength(index + 1));
      f.webSockets[index]!.emit('message', CONFIGURE, false);
      await vi.waitFor(() => expect(f.webSockets[index]!.sent).toHaveLength(1));
    }
    const say = async (socket: number, requestId: string): Promise<unknown> => {
      const sent = f.webSockets[socket]!.sent.length;
      f.webSockets[socket]!.emit('message', Buffer.from(JSON.stringify({
        schemaVersion: 1, requestId, action: 'companion.interact', resource: 'conversation.interact', body: { content: 'hi' },
      })), false);
      await vi.waitFor(() => expect(f.webSockets[socket]!.sent).toHaveLength(sent + 1));
      return (f.operatorExecute.mock.calls.at(-1) as unknown as [{ connectionId: unknown }])[0].connectionId;
    };
    const first = await say(0, 'same-id');
    expect(first).toEqual(expect.any(String));
    expect(await say(0, 'next-id')).toBe(first);
    expect(await say(1, 'same-id')).not.toBe(first);
    await f.adapter.stop();
  });

  it('denies an unknown bearer, and denies a key that borrows cookie, Hub, or identity provenance', async () => {
    await denied(fixture(), keyRequest('not-a-configured-key-at-all-here'));
    await denied(fixture(), keyRequest(adminToken, { cookie: `__Host-psfn_session=${'s'.repeat(43)}` }));
    await denied(fixture(), keyRequest(adminToken, { 'x-psfn-hub-device-assertion': 'signed' }));
    await denied(fixture(), keyRequest(adminToken, { 'x-psfn-satellite-id': 'office' }));
    await denied(fixture(), keyRequest(adminToken, { 'x-identity-claim-author': 'someone' }));
    await denied(fixture(), request({ host: '127.0.0.1:10183', origin: 'http://evil.example.test', authorization: `Bearer ${adminToken}` }));
  });

  it('denies a satellite bearer, alone or with all a Hub presents for its device', async () => {
    await denied(fixture(), keyRequest(satelliteKey));
    await denied(fixture(), keyRequest(satelliteKey, {
      'x-psfn-hub-device-assertion': 'signed-hub-assertion',
      'x-psfn-satellite-claim-type': 'hub-device',
      'x-psfn-satellite-id': 'office',
      'x-psfn-satellite-endpoint-id': 'display',
      'x-psfn-satellite-session-id': 'hub-session-1',
      'x-psfn-satellite-capabilities': 'text',
      'x-psfn-satellite-telemetry-scopes': 'status',
    }));
  });

  it('delivers companion relay events under the operator ceiling and refuses Hub renewals', async () => {
    const f = fixture();
    await admitted(f, keyRequest());
    f.webSocket.emit('message', CONFIGURE, false);
    await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(1));
    await f.eventBus.emit('companion.approval.requested', {
      companionId,
      payload: {
        id: 'approval-1',
        title: 'web.fetch: example.test',
        requestedAt: '2026-07-17T00:00:00.000Z',
        redactedContext: 'Read documentation',
        status: 'pending',
        sourceSystem: 'tool-access',
        attribution: { parentId: companionId, parentLabel: 'Companion' },
        action: 'web.fetch',
        scope: 'example.test',
        reason: 'Read documentation',
        grantMode: { kind: 'once' },
      },
      timestamp: Date.now(),
    });
    await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(2));
    expect(JSON.parse(f.webSocket.sent[1]!)).toMatchObject({
      type: 'event', event: { type: 'approval.requested' },
    });

    f.webSocket.emit('message', Buffer.from(JSON.stringify({
      schemaVersion: 1, type: 'hub.session.renew', requestId: 'renew-1', assertion: 'fresh-signed-assertion',
    })), false);
    await vi.waitFor(() => expect(f.webSocket.closeArgs[0]).toBe(4403));
    await f.adapter.stop();
  });

  // psfn-framework-u42t5: a provider outage behind an admitted action is not a
  // denial; the client sees which one happened, with the request id, and never
  // the error text.
  it.each([
    ['a typed refusal', () => new CompanionUiActionDeniedError(), 'denied'],
    ['a server fault', () => new Error('provider outage: upstream 502 at https://provider.example'), 'internal_error'],
  ] as const)('reports %s as %s with its request id', async (_label, makeError, code) => {
    const f = fixture();
    f.operatorExecute.mockImplementationOnce(async () => { throw makeError(); });
    await admitted(f, keyRequest());
    f.webSocket.emit('message', CONFIGURE, false);
    await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(1));
    f.webSocket.emit('message', Buffer.from(JSON.stringify({
      schemaVersion: 1,
      requestId: 'req-fail',
      action: 'companion.interact',
      resource: 'conversation.interact',
      body: { content: 'hello' },
    })), false);
    await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(2));
    expect(JSON.parse(f.webSocket.sent[1]!)).toEqual({
      schemaVersion: 1, type: 'result', requestId: 'req-fail', ok: false, error: { code },
    });
    expect(f.webSocket.sent[1]).not.toContain('provider');
    expect(f.webSocket.closeArgs[0]).toBe(4403);
    await f.adapter.stop();
  });

  it('reports a duplicate request id as denied without echoing it', async () => {
    const f = fixture();
    await admitted(f, keyRequest());
    f.webSocket.emit('message', CONFIGURE, false);
    await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(1));
    const frame = Buffer.from(JSON.stringify({
      schemaVersion: 1,
      requestId: 'req-dup',
      action: 'companion.interact',
      resource: 'conversation.interact',
      body: { content: 'hello' },
    }));
    f.webSocket.emit('message', frame, false);
    await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(2));
    f.webSocket.emit('message', frame, false);
    await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(3));
    expect(JSON.parse(f.webSocket.sent[2]!)).toEqual({
      schemaVersion: 1, type: 'result', requestId: '', ok: false, error: { code: 'denied' },
    });
    await f.adapter.stop();
  });

  describe('reply deltas and thread history negotiation (mg891, jtr6e)', () => {
    const configure = (capabilities: unknown[]) => Buffer.from(JSON.stringify({
      schemaVersion: 1, type: 'session.configure', eventCapabilities: capabilities,
    }));
    const interact = (requestId: string) => Buffer.from(JSON.stringify({
      schemaVersion: 1, requestId, action: 'companion.interact', resource: 'conversation.interact',
      body: { content: 'stream this' },
    }));

    it('echoes negotiated capabilities and streams correlated deltas before the terminal result', async () => {
      const f = fixture();
      f.operatorExecute.mockImplementationOnce(async (input: { onReplyDelta?: (text: string) => void }) => {
        input.onReplyDelta?.('Hel');
        input.onReplyDelta?.('');
        input.onReplyDelta?.('lo');
        return { content: 'Hello' };
      });
      await admitted(f, keyRequest());
      f.webSocket.emit('message', configure(['approvals.v2', 'reply.deltas.v1', 'thread.history.v1']), false);
      await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(1));
      expect(JSON.parse(f.webSocket.sent[0]!).eventCapabilities)
        .toEqual(['approvals.v2', 'reply.deltas.v1', 'thread.history.v1']);
      f.webSocket.emit('message', interact('req-stream'), false);
      await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(4));
      expect(f.webSocket.sent.slice(1).map(frame => JSON.parse(frame))).toEqual([
        { schemaVersion: 1, type: 'delta', requestId: 'req-stream', sequence: 0, text: 'Hel' },
        { schemaVersion: 1, type: 'delta', requestId: 'req-stream', sequence: 1, text: 'lo' },
        { schemaVersion: 1, type: 'result', requestId: 'req-stream', ok: true, result: { content: 'Hello' } },
      ]);
      await f.adapter.stop();
    });

    it('sends no deltas without negotiation and never after the terminal', async () => {
      const f = fixture();
      let late: ((text: string) => void) | undefined;
      f.operatorExecute.mockImplementation(async (input: { onReplyDelta?: (text: string) => void }) => {
        late = input.onReplyDelta;
        input.onReplyDelta?.('partial');
        return { content: 'done' };
      });
      await admitted(f, keyRequest());
      f.webSocket.emit('message', CONFIGURE, false);
      await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(1));
      expect(JSON.parse(f.webSocket.sent[0]!).eventCapabilities).toEqual(['approvals.v2']);
      f.webSocket.emit('message', interact('req-plain'), false);
      await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(2));
      expect(JSON.parse(f.webSocket.sent[1]!)).toMatchObject({ type: 'result', requestId: 'req-plain' });
      expect(late).toBeUndefined();
      await f.adapter.stop();

      const g = fixture();
      g.operatorExecute.mockImplementation(async (input: { onReplyDelta?: (text: string) => void }) => {
        late = input.onReplyDelta;
        return { content: 'done' };
      });
      await admitted(g, keyRequest());
      g.webSocket.emit('message', configure(['approvals.v2', 'reply.deltas.v1']), false);
      await vi.waitFor(() => expect(g.webSocket.sent.length).toBe(1));
      g.webSocket.emit('message', interact('req-late'), false);
      await vi.waitFor(() => expect(g.webSocket.sent.length).toBe(2));
      late?.('after the terminal');
      expect(g.webSocket.sent).toHaveLength(2);
      await g.adapter.stop();
    });

    it.each([
      [['reply.deltas.v1']],
      [['approvals.v2', 'thread.history.v1', 'reply.deltas.v1']],
      [['approvals.v2', 'reply.deltas.v1', 'reply.deltas.v1']],
      [['approvals.v2', 'embodiment.v1', 'thread.history.v1']],
      [['approvals.v2', 'speech.dialogue.v1']],
      [['approvals.v2', 'speech.v1', 'embodiment.v1']],
      [['approvals.v2', 'contact.unlinked.v1', 'speech.v1']],
      [['approvals.v2', 'transcript.everyone.v1']],
    ])('denies the non-canonical capability set %j', async (capabilities) => {
      const f = fixture();
      await admitted(f, keyRequest());
      f.webSocket.emit('message', configure(capabilities), false);
      await vi.waitFor(() => expect(f.webSocket.closeArgs[0]).toBeDefined());
      expect(f.webSocket.sent.some(frame => frame.includes('session.ready'))).toBe(false);
      await f.adapter.stop();
    });

    const screen = { form: 'phone', shot: 'half', backdrop: 'studio', light: 'day', figure: 'own', drawn: 'moving' };
    it.each<[string, Record<string, unknown>]>([
      ['of a page that does not show her', { eventCapabilities: ['approvals.v2'], screen }],
      ['with a word of its own', { screen: { ...screen, form: 'fridge' } }],
      ['that says where the person is', { screen: { ...screen, place: 'at the beach' } }],
      ['that leaves something out', { screen: { form: 'phone' } }],
      ['that is empty', { screen: null }],
    ])('denies a description %s', async (_case, fields) => {
      const f = fixture();
      await admitted(f, keyRequest());
      f.webSocket.emit('message', Buffer.from(JSON.stringify({
        schemaVersion: 1, type: 'session.configure', eventCapabilities: ['approvals.v2', 'embodiment.v1'], ...fields,
      })), false);
      await vi.waitFor(() => expect(f.webSocket.closeArgs[0]).toBeDefined());
      expect(f.webSocket.sent.some(frame => frame.includes('session.ready'))).toBe(false);
      await f.adapter.stop();
    });

    const VIEW = { source: 'desktop', jpegBase64: '/9j/AAAA' };
    const sight = (views: unknown) => Buffer.from(JSON.stringify({ schemaVersion: 1, type: 'session.sight', views }));
    const status = Buffer.from(JSON.stringify({
      schemaVersion: 1, requestId: 'req-status', action: 'companion.read', resource: 'conversation.status', body: {},
    }));

    it('gives the newest thing the person shows her to each of their messages, and to nothing else', async () => {
      const f = fixture();
      await admitted(f, keyRequest());
      const later = { ...VIEW, jpegBase64: '/9j/BBBB' };
      for (const frame of [configure(['approvals.v2']), sight([VIEW]), sight([later]), status, interact('req-1'), interact('req-2')]) {
        f.webSocket.emit('message', frame, false);
      }
      await vi.waitFor(() => expect(f.operatorExecute).toHaveBeenCalledTimes(3));
      const pages = (f.operatorExecute.mock.calls as unknown as [{ page: unknown }][]).map(([{ page }]) => page);
      expect(pages).toEqual([
        { heard: false, seen: false }, { heard: false, seen: false, views: [later] }, { heard: false, seen: false, views: [later] },
      ]);
      expect(f.webSocket.sent.join('')).not.toContain('/9j/');
      await f.adapter.stop();
    });

    it('forgets what was shown when it is taken back, or too old to be meant', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const f = fixture();
      try {
        await admitted(f, keyRequest());
        f.webSocket.emit('message', configure(['approvals.v2']), false);
        for (const frame of [sight([VIEW]), sight([]), interact('req-1'), sight([VIEW])]) f.webSocket.emit('message', frame, false);
        vi.advanceTimersByTime(30_000);
        f.webSocket.emit('message', interact('req-2'), false);
        await vi.waitFor(() => expect(f.operatorExecute).toHaveBeenCalledTimes(2));
        for (const [input] of f.operatorExecute.mock.calls as unknown as [{ page: object }][]) expect(input.page).not.toHaveProperty('views');
      } finally {
        vi.useRealTimers();
        await f.adapter.stop();
      }
    });

    it.each<[string, Buffer[]]>([
      ['before the session is configured', [sight([VIEW])]],
      ['that is no picture', [configure(['approvals.v2']), sight([{ ...VIEW, jpegBase64: 'aGVsbG8=' }])]],
      ['with a title', [configure(['approvals.v2']), sight([{ ...VIEW, title: 'my bank' }])]],
    ])('closes over a view %s', async (_case, frames) => {
      const f = fixture();
      await admitted(f, keyRequest());
      for (const frame of frames) f.webSocket.emit('message', frame, false);
      await vi.waitFor(() => expect(f.webSocket.closeArgs[0]).toBeDefined());
      expect(f.operatorExecute).not.toHaveBeenCalled();
      await f.adapter.stop();
    });

    it('serves conversation.history only on a session that negotiated thread.history.v1', async () => {
      const history = (requestId: string) => Buffer.from(JSON.stringify({
        schemaVersion: 1, requestId, action: 'companion.read', resource: 'conversation.history', body: {},
      }));
      const granted = fixture();
      granted.operatorExecute.mockImplementationOnce(async () => ({ turns: [] }) as never);
      await admitted(granted, keyRequest());
      granted.webSocket.emit('message', configure(['approvals.v2', 'thread.history.v1']), false);
      await vi.waitFor(() => expect(granted.webSocket.sent.length).toBe(1));
      granted.webSocket.emit('message', history('req-history'), false);
      await vi.waitFor(() => expect(granted.webSocket.sent.length).toBe(2));
      expect(JSON.parse(granted.webSocket.sent[1]!)).toEqual({
        schemaVersion: 1, type: 'result', requestId: 'req-history', ok: true, result: { turns: [] },
      });
      expect(granted.operatorExecute).toHaveBeenCalledTimes(1);
      await granted.adapter.stop();

      const ungranted = fixture();
      await admitted(ungranted, keyRequest());
      ungranted.webSocket.emit('message', configure(['approvals.v2', 'reply.deltas.v1']), false);
      await vi.waitFor(() => expect(ungranted.webSocket.sent.length).toBe(1));
      expect(JSON.parse(ungranted.webSocket.sent[0]!).eventCapabilities)
        .toEqual(['approvals.v2', 'reply.deltas.v1']);
      ungranted.webSocket.emit('message', history('req-unnegotiated'), false);
      await vi.waitFor(() => expect(ungranted.webSocket.sent.length).toBe(2));
      expect(JSON.parse(ungranted.webSocket.sent[1]!)).toEqual({
        schemaVersion: 1, type: 'result', requestId: 'req-unnegotiated', ok: false, error: { code: 'denied' },
      });
      expect(ungranted.operatorExecute).not.toHaveBeenCalled();
      expect(ungranted.webSocket.closeArgs[0]).toBe(4403);
      await ungranted.adapter.stop();
    });

    it('reports an interrupted turn as cancelled and keeps the socket for the next request', async () => {
      const f = fixture();
      const { CompanionUiInteractionCancelledError } = await import('./companion-ui-action-failure.js');
      f.operatorExecute
        .mockImplementationOnce(async () => { throw new CompanionUiInteractionCancelledError(); })
        .mockImplementationOnce(async () => ({ content: 'after cancel' }));
      await admitted(f, keyRequest());
      f.webSocket.emit('message', configure(['approvals.v2', 'reply.deltas.v1']), false);
      await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(1));
      f.webSocket.emit('message', interact('req-cancelled'), false);
      await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(2));
      expect(JSON.parse(f.webSocket.sent[1]!)).toEqual({
        schemaVersion: 1, type: 'result', requestId: 'req-cancelled', ok: false, error: { code: 'cancelled' },
      });
      expect(f.webSocket.closeArgs).toEqual([]);
      f.webSocket.emit('message', interact('req-next'), false);
      await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(3));
      expect(JSON.parse(f.webSocket.sent[2]!)).toMatchObject({ requestId: 'req-next', ok: true });
      await f.adapter.stop();
    });
  });

  it('shows her body to a key session that asked for it, and never to one that did not', async () => {
    const payload = {
      id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
      provenance: 'chosen' as const,
      expression: 'joy' as const,
      intensity: 0.7,
      gesture: 'wave' as const,
      holdMs: 6_000,
      timestamp: '2026-01-02T03:04:05.000Z',
    };
    for (const capabilities of [['approvals.v2', 'embodiment.v1'], ['approvals.v2']]) {
      const f = fixture();
      await admitted(f, keyRequest());
      f.webSocket.emit('message', Buffer.from(JSON.stringify({
        schemaVersion: 1, type: 'session.configure', eventCapabilities: capabilities,
      })), false);
      await vi.waitFor(() => expect(f.webSocket.sent).toHaveLength(1));
      expect(JSON.parse(f.webSocket.sent[0]!)).toMatchObject({ eventCapabilities: capabilities });

      await f.eventBus.emit('companion.embodiment.action', { payload, companionId, timestamp: Date.now() });
      await new Promise(resolve => setImmediate(resolve));

      expect(f.webSocket.sent.slice(1).map(frame => JSON.parse(frame))).toEqual(
        capabilities.includes('embodiment.v1')
          ? [{ schemaVersion: 1, type: 'event', event: { type: 'embodiment.action', data: payload } }]
          : [],
      );
      expect(f.webSocket.closeArgs).toEqual([]);
      await f.adapter.stop();
    }
  });

  describe('browser ADMIN_TOKEN cookie (key-or-SSO ruling)', () => {
    const cookieRequest = (cookie: string, extra: Record<string, string> = {}) => request({
      host: '127.0.0.1:10183', origin, cookie, ...extra,
    });

    it('admits the HttpOnly psfn_token cookie as the ADMIN_TOKEN key', async () => {
      const f = fixture({ adminCookie: true });
      await admitted(f, cookieRequest(`psfn_token=${adminToken}`));
      f.webSocket.emit('message', CONFIGURE, false);
      await vi.waitFor(() => expect(f.webSocket.sent.length).toBe(1));
      expect(JSON.parse(f.webSocket.sent[0]!)).toMatchObject({ type: 'session.ready', device: { id: 'operator-key' } });
      await f.adapter.stop();
    });

    it('denies a wrong cookie, a foreign origin, extra cookies, and the cookie when not composed', async () => {
      await denied(fixture({ adminCookie: true }), cookieRequest('psfn_token=not-the-admin-token-value'));
      await denied(fixture({ adminCookie: true }), request({
        host: '127.0.0.1:10183', origin: 'http://evil.example.test', cookie: `psfn_token=${adminToken}`,
      }));
      await denied(fixture({ adminCookie: true }), cookieRequest(`psfn_token=${adminToken}; other=1`, {
        'x-identity-claim-author': 'someone',
      }));
      await denied(fixture(), cookieRequest(`psfn_token=${adminToken}`));
    });
  });
});
