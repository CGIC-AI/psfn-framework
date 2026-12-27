import type { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { Readable } from 'node:stream';
import { TLSSocket } from 'node:tls';
import { describe, expect, it, vi } from 'vitest';
import {
  FleetAuthBrokerError,
  type GatewayFleetAuthBroker,
} from '../../../boundary/gateway/fleet-auth-broker.js';
import {
  FleetAuthHttpRoutes,
  type FleetAuthApprovalsSource,
  type FleetAuthRosterSource,
} from './fleet-auth-routes.js';
import { FleetAuthorizationDeniedError } from '../../../boundary/gateway/fleet-authorization-context.js';
import type { ConfirmationQueueEntry } from '../../../system/capabilities/confirmation-queue.js';

const COMPANION_ID = '11111111-1111-4111-8111-111111111111';
const COMPANION_ID_B = '22222222-2222-4222-8222-222222222222';
const COMPANION_ID_C = '33333333-3333-4333-8333-333333333333';

interface CapturedResponse {
  statusCode: number;
  headers: Map<string, string | number | readonly string[]>;
  body: string;
  writableEnded: boolean;
}

function response(): ServerResponse & CapturedResponse {
  const captured: CapturedResponse = {
    statusCode: 200,
    headers: new Map(),
    body: '',
    writableEnded: false,
  };
  return Object.assign(captured, {
    setHeader(name: string, value: string | number | readonly string[]) {
      captured.headers.set(name.toLowerCase(), value);
      return this;
    },
    writeHead(statusCode: number, headers?: Record<string, string>) {
      captured.statusCode = statusCode;
      for (const [name, value] of Object.entries(headers ?? {})) {
        captured.headers.set(name.toLowerCase(), value);
      }
      return this;
    },
    end(body?: string) {
      captured.body = body ?? '';
      captured.writableEnded = true;
      return this;
    },
  }) as unknown as ServerResponse & CapturedResponse;
}

function request(
  method: string,
  headers: IncomingMessage['headers'] = {},
  socket: object = {},
): IncomingMessage {
  return { method, headers, socket } as IncomingMessage;
}

function jsonRequest(body: unknown, headers: IncomingMessage['headers']): IncomingMessage {
  return Object.assign(Readable.from([JSON.stringify(body)]), {
    method: 'POST',
    headers,
    socket: {},
  }) as unknown as IncomingMessage;
}

function routes(
  overrides: Partial<Record<keyof GatewayFleetAuthBroker, unknown>> = {},
  options: { trustProxy?: boolean; displayOrigin?: string; adminToken?: string } = {},
) {
  const broker = {
    beginLogin: vi.fn(async () => ({
      authorizationUrl: 'https://discord.com/oauth2/authorize?state=opaque',
      initiatingBrowserToken: 'p'.repeat(43),
      expiresAt: new Date('2099-07-15T12:05:00.000Z'),
    })),
    beginLifecycleOAuth: vi.fn(async () => ({
      authorizationUrl: 'https://discord.com/oauth2/authorize?state=lifecycle',
      initiatingBrowserToken: 'q'.repeat(43),
      expiresAt: new Date('2099-07-15T12:05:00.000Z'),
    })),
    completeOAuthCallback: vi.fn(async (input: { requestOrigin: string }) => {
      if (input.requestOrigin !== 'https://fleet.example.test') {
        throw new FleetAuthBrokerError('callback_origin_mismatch', 400);
      }
      return {
        kind: 'login' as const,
        returnPath: '/fleet',
        session: {
          recordId: 'record',
          principalId: 'principal',
          principalStatus: 'pending' as const,
          token: 'a'.repeat(43),
          csrfToken: 'b'.repeat(43),
          idleExpiresAt: new Date('2026-07-15T12:30:00.000Z'),
          absoluteExpiresAt: new Date('2099-07-15T20:00:00.000Z'),
        },
      };
    }),
    issueCsrf: vi.fn(async () => 'b'.repeat(43)),
    rotateSession: vi.fn(async () => ({
      recordId: 'rotated',
      principalId: 'principal',
      principalStatus: 'pending' as const,
      token: 'c'.repeat(43),
      csrfToken: 'd'.repeat(43),
      idleExpiresAt: new Date('2026-07-15T12:30:00.000Z'),
      absoluteExpiresAt: new Date('2099-07-15T20:00:00.000Z'),
    })),
    logout: vi.fn(async () => undefined),
    revokeProvider: vi.fn(async () => undefined),
    displayStateBinding: vi.fn(() => 'b'.repeat(64)),
    resolveAuthorizationContext: vi.fn(async () => ({
      principalId: 'current-principal',
      companionId: COMPANION_ID,
      session: { recordId: 'current-session-record' },
      authority: { authorityGeneration: 1, globalAuthEpoch: 2 },
      providerSubject: { provider: 'discord', subjectId: '123456789012345678' },
      operator: { role: 'member' },
      authorization: { action: 'companion.read', decision: 'allow' },
    })),
    ...overrides,
  };
  return {
    broker,
    handler: new FleetAuthHttpRoutes({
      broker: broker as unknown as GatewayFleetAuthBroker,
      canonicalOrigin: 'https://fleet.example.test',
      callbackPath: '/auth/discord/callback',
      ...(options.trustProxy ? { trustProxy: true } : {}),
      companionUi: { companionId: COMPANION_ID, displayOrigin: options.displayOrigin },
      adminToken: options.adminToken,
    }),
  };
}

describe('gateway-only fleet auth HTTP routes', () => {
  it('returns an exact no-store signed-out status without exposing authority identifiers', async () => {
    const { handler, broker } = routes();
    const res = response();
    await handler.handle(
      request('GET'),
      res,
      new URL('https://fleet.example.test/v1/fleet-auth/session/status'),
    );

    expect(res.statusCode).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store, private');
    expect(res.headers.get('vary')).toBe('Cookie');
    expect(JSON.parse(res.body)).toEqual({
      schemaVersion: 1,
      state: 'signed_out',
      guestMode: 'disabled',
    });
    expect(broker.resolveAuthorizationContext).not.toHaveBeenCalled();
    expect(res.body).not.toMatch(/companion|device|session|subject|token/iu);
  });

  it('advertises the display on signed-in sessions only, without changing the status body', async () => {
    const displayOrigin = 'https://display.example.test';
    const adminToken = 'synthetic-key-for-display-test';
    const { handler } = routes({}, { displayOrigin, adminToken });
    for (const cookie of ['', 'psfn_token=' + adminToken, '__Host-psfn_session=' + 'a'.repeat(43)]) {
      const res = response();
      await handler.handle(request('GET', { cookie }), res, new URL('https://fleet.example.test/v1/fleet-auth/session/status'));
      expect(res.headers.get('x-companion-display-origin')).toBe(cookie ? displayOrigin : undefined);
      expect(res.body).not.toContain(displayOrigin);
    }
  });

  it('projects only sanitized current human authority for the configured Companion UI', async () => {
    const { handler, broker } = routes();
    const res = response();
    await handler.handle(
      request('GET', { cookie: `__Host-psfn_session=${'a'.repeat(43)}` }),
      res,
      new URL('https://fleet.example.test/v1/fleet-auth/session/status'),
    );

    expect(broker.resolveAuthorizationContext).toHaveBeenCalledWith({
      sessionToken: 'a'.repeat(43),
      audience: 'fleet',
      companionId: COMPANION_ID,
      action: 'companion.read',
    });
    expect(JSON.parse(res.body)).toEqual({
      schemaVersion: 1,
      state: 'signed_in',
      displayStateBinding: 'b'.repeat(64),
      guestMode: 'disabled',
      websocketPath: `/companion-ui/companions/${COMPANION_ID}/ws`,
      human: { provider: 'discord', label: 'Discord user', role: 'member' },
    });
    expect(res.body).not.toMatch(/123456789012345678|a{20}|record|contact/iu);
    expect(res.body).not.toMatch(/current-principal|authorityGeneration|globalAuthEpoch/iu);
    expect(broker.displayStateBinding).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        principalId: 'current-principal',
        authority: { authorityGeneration: 1, globalAuthEpoch: 2 },
      }),
    );
  });

  it('reports a denied stale cookie without erasing a concurrently rotated successor', async () => {
    const broker = {
      resolveAuthorizationContext: vi.fn(async () => {
        throw new FleetAuthorizationDeniedError('session_revoked');
      }),
    };
    const handler = new FleetAuthHttpRoutes({
      broker: broker as unknown as GatewayFleetAuthBroker,
      canonicalOrigin: 'https://fleet.example.test',
      callbackPath: '/auth/discord/callback',
      companionUi: { companionId: COMPANION_ID },
    });
    const res = response();
    await handler.handle(
      request('GET', { cookie: `__Host-psfn_session=${'a'.repeat(43)}` }),
      res,
      new URL('https://fleet.example.test/v1/fleet-auth/session/status'),
    );

    expect(JSON.parse(res.body)).toEqual({
      schemaVersion: 1,
      state: 'signed_out',
      guestMode: 'disabled',
    });
    expect(res.headers.get('set-cookie')).toBeUndefined();
  });

  it('cannot authenticate with the display-state binding as a session cookie', async () => {
    const { handler, broker } = routes();
    const res = response();
    await handler.handle(
      request('GET', { cookie: `__Host-psfn_session=${'b'.repeat(64)}` }),
      res,
      new URL('https://fleet.example.test/v1/fleet-auth/session/status'),
    );
    expect(JSON.parse(res.body)).toEqual({ schemaVersion: 1, state: 'signed_out', guestMode: 'disabled' });
    expect(broker.resolveAuthorizationContext).not.toHaveBeenCalled();
    expect(broker.displayStateBinding).not.toHaveBeenCalled();
  });

  it('fails status closed without clearing the session on an authorization-store outage', async () => {
    const broker = {
      resolveAuthorizationContext: vi.fn(async () => {
        throw new FleetAuthorizationDeniedError('authorization_store_error');
      }),
    };
    const handler = new FleetAuthHttpRoutes({
      broker: broker as unknown as GatewayFleetAuthBroker,
      canonicalOrigin: 'https://fleet.example.test',
      callbackPath: '/auth/discord/callback',
      companionUi: { companionId: COMPANION_ID },
    });
    const res = response();
    await handler.handle(
      request('GET', { cookie: `__Host-psfn_session=${'a'.repeat(43)}` }),
      res,
      new URL('https://fleet.example.test/v1/fleet-auth/session/status'),
    );

    expect(res.statusCode).toBe(503);
    expect(res.headers.get('set-cookie')).toBeUndefined();
    expect(JSON.parse(res.body)).toEqual({
      error: {
        type: 'authorization_context_unavailable',
        message: 'Fleet authorization context is temporarily unavailable',
      },
    });
  });

  it('redirects login with only an opaque initiating-browser __Host- cookie', async () => {
    const { handler, broker } = routes();
    const res = response();
    await handler.handle(
      request('GET'),
      res,
      new URL('https://fleet.example.test/v1/fleet-auth/login?return_to=%2Ffleet'),
    );
    expect(broker.beginLogin).toHaveBeenCalledWith({ returnPath: '/fleet' });
    expect(res.statusCode).toBe(302);
    expect(res.headers.get('location')).toBe('https://discord.com/oauth2/authorize?state=opaque');
    expect(res.headers.get('set-cookie')).toMatch(
      /^__Host-psfn_preauth=p{43}; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax$/u,
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('rejects non-TLS callback origins before issuing a cookie', async () => {
    const { handler, broker } = routes();
    const res = response();
    await handler.handle(
      request('GET', { host: 'fleet.example.test' }),
      res,
      new URL('https://fleet.example.test/auth/discord/callback?state=opaque&code=code'),
    );
    expect(broker.completeOAuthCallback).toHaveBeenCalledWith(expect.objectContaining({
      requestOrigin: 'invalid://callback-origin',
    }));
    expect(res.statusCode).toBe(400);
    expect(res.headers.get('set-cookie')).toBe(
      '__Host-psfn_preauth=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax',
    );
  });

  it.each(['', '&iss=https%3A%2F%2Fdiscord.com'])(
    'sets only an opaque secure HttpOnly __Host- cookie on an exact TLS callback (%s)', async (issuerQuery) => {
    const { handler, broker } = routes();
    const res = response();
    const tlsSocket = new TLSSocket(new Socket());
    await handler.handle(
      request('GET', {
        host: 'fleet.example.test',
        cookie: `__Host-psfn_preauth=${'p'.repeat(43)}`,
      }, tlsSocket),
      res,
      new URL(`https://fleet.example.test/auth/discord/callback?state=opaque&code=code${issuerQuery}`),
    );
    expect(res.statusCode).toBe(303);
    expect(res.headers.get('location')).toBe('/fleet');
    expect(broker.completeOAuthCallback).toHaveBeenCalledWith(expect.objectContaining({
      initiatingBrowserToken: 'p'.repeat(43),
    }));
    expect(res.headers.get('set-cookie')).toEqual([
      '__Host-psfn_preauth=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax',
      expect.stringMatching(
        /^__Host-psfn_session=a{43}; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax$/u,
      ),
    ]);
    expect(res.body).toBe('');
    expect(String(res.headers.get('location'))).not.toContain('a'.repeat(43));
    tlsSocket.destroy();
  });

  it.each(['', '&iss=https%3A%2F%2Fdiscord.com'])(
    'accepts only the exact configured trusted-proxy callback provenance (%s)', async (issuerQuery) => {
    const { handler, broker } = routes({}, { trustProxy: true });
    const exactProxyHeaders = {
      host: 'fleet.example.test',
      cookie: `__Host-psfn_preauth=${'p'.repeat(43)}`,
      'x-forwarded-host': 'fleet.example.test',
      'x-forwarded-proto': 'https',
      'x-forwarded-port': '443',
      'x-forwarded-for': '198.51.100.9',
    };
    const accepted = response();
    await handler.handle(
      request('GET', exactProxyHeaders),
      accepted,
      new URL(`https://fleet.example.test/auth/discord/callback?state=opaque&code=code${issuerQuery}`),
    );
    expect(accepted.statusCode).toBe(303);
    expect(broker.completeOAuthCallback).toHaveBeenLastCalledWith(expect.objectContaining({
      requestOrigin: 'https://fleet.example.test',
      initiatingBrowserToken: 'p'.repeat(43),
    }));
    expect(accepted.headers.get('set-cookie')).toEqual(expect.arrayContaining([
      expect.stringMatching(/^__Host-psfn_session=a{43};.*Secure; HttpOnly; SameSite=Lax$/u),
    ]));

    const spoofed = response();
    await handler.handle(
      request('GET', { ...exactProxyHeaders, 'x-forwarded-host': 'attacker.example.test' }),
      spoofed,
      new URL('https://fleet.example.test/auth/discord/callback?state=opaque&code=code'),
    );
    expect(spoofed.statusCode).toBe(400);
    expect(spoofed.headers.get('set-cookie')).toBe(
      '__Host-psfn_preauth=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax',
    );
  });

  it.each([
    'iss=',
    'iss=https%3A%2F%2Fother.example.test',
    'iss=https%3A%2F%2Fdiscord.com%2F',
    'iss=http%3A%2F%2Fdiscord.com',
    'iss=https%3A%2F%2Fdiscord.com.evil.example',
    'iss=https%3A%2F%2Fdiscord.com%40evil.example',
    'iss=https%3A%2F%2Fdiscord.com&iss=https%3A%2F%2Fdiscord.com',
    'iss=https%3A%2F%2Fdiscord.com&iss=',
    'iss=https%3A%2F%2Fdiscord.com&unexpected=value',
    'iss=https%3A%2F%2Fdiscord.com&code=duplicate',
    'iss=https%3A%2F%2Fdiscord.com&state=duplicate',
  ])('rejects malformed callback parameters before calling the broker (%s)', async (query) => {
    const { handler, broker } = routes({}, { trustProxy: true });
    const res = response();
    await handler.handle(
      request('GET', {
        host: 'fleet.example.test',
        'x-forwarded-host': 'fleet.example.test',
        'x-forwarded-proto': 'https',
        'x-forwarded-for': '192.0.2.1',
        cookie: `__Host-psfn_preauth=${'p'.repeat(43)}`,
      }),
      res,
      new URL(`https://fleet.example.test/auth/discord/callback?state=opaque&code=code&${query}`),
    );

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error.type).toBe('invalid_oauth_callback');
    expect(broker.completeOAuthCallback).not.toHaveBeenCalled();
    expect(res.headers.get('set-cookie')).toBe(
      '__Host-psfn_preauth=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax',
    );
  });

  it('clears callback cookies and returns only the stable reauthentication response', async () => {
    const { handler } = routes({
      completeOAuthCallback: vi.fn(async () => {
        throw new FleetAuthBrokerError(
          'reauthentication_required',
          401,
          'Reauthentication is required',
        );
      }),
    });
    const res = response();
    const tlsSocket = new TLSSocket(new Socket());
    await handler.handle(
      request('GET', {
        host: 'fleet.example.test',
        cookie: `__Host-psfn_preauth=${'p'.repeat(43)}`,
      }, tlsSocket),
      res,
      new URL('https://fleet.example.test/auth/discord/callback?state=opaque&code=code'),
    );

    expect(res.statusCode).toBe(401);
    expect(res.headers.get('set-cookie')).toEqual([
      '__Host-psfn_preauth=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax',
      '__Host-psfn_session=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax',
    ]);
    expect(JSON.parse(res.body)).toEqual({
      error: {
        type: 'reauthentication_required',
        message: 'Reauthentication is required',
      },
    });
    expect(res.body).not.toMatch(/provider|subject|token|secret/iu);
    tlsSocket.destroy();
  });

  it('starts lifecycle OAuth only through an authenticated origin-and-CSRF-bound mutation', async () => {
    const { handler, broker } = routes();
    const res = response();
    await handler.handle(
      jsonRequest({
        returnPath: '/fleet/providers',
        ceremonyId: '00000000-0000-4000-8000-000000000301',
        action: 'provider.replace',
        proofRole: 'new',
      }, {
        cookie: `__Host-psfn_session=${'a'.repeat(43)}`,
        origin: 'https://fleet.example.test',
        'x-psfn-csrf': 'b'.repeat(43),
      }),
      res,
      new URL('https://fleet.example.test/v1/fleet-auth/lifecycle/oauth'),
    );

    expect(broker.beginLifecycleOAuth).toHaveBeenCalledWith({
      token: 'a'.repeat(43),
      csrfToken: 'b'.repeat(43),
      requestOrigin: 'https://fleet.example.test',
      returnPath: '/fleet/providers',
      ceremonyId: '00000000-0000-4000-8000-000000000301',
      action: 'provider.replace',
      proofRole: 'new',
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.get('location')).toBe(
      'https://discord.com/oauth2/authorize?state=lifecycle',
    );
    expect(res.headers.get('set-cookie')).toMatch(
      /^__Host-psfn_preauth=q{43}; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax$/u,
    );
  });

  it.each(['', '&iss=https%3A%2F%2Fdiscord.com'])(
    'returns a purpose-bound lifecycle proof without creating or exposing a session token (%s)', async (issuerQuery) => {
    const callbackTransactionId = '00000000-0000-4000-8000-000000000302';
    const { handler } = routes({
      completeOAuthCallback: vi.fn(async () => ({
        kind: 'lifecycle' as const,
        returnPath: '/fleet/providers',
        ceremonyId: '00000000-0000-4000-8000-000000000301',
        action: 'provider.replace' as const,
        proofRole: 'new' as const,
        proof: {
          provider: 'discord' as const,
          subjectId: '123456789012345679',
          callbackTransactionId,
          proofDigest: 'c'.repeat(64),
        },
      })),
    });
    const res = response();
    const tlsSocket = new TLSSocket(new Socket());
    await handler.handle(
      request('GET', {
        host: 'fleet.example.test',
        cookie: `__Host-psfn_preauth=${'p'.repeat(43)}; __Host-psfn_session=${'a'.repeat(43)}`,
      }, tlsSocket),
      res,
      new URL(`https://fleet.example.test/auth/discord/callback?state=opaque&code=code${issuerQuery}`),
    );

    expect(res.statusCode).toBe(200);
    expect(res.headers.get('set-cookie')).toBe(
      '__Host-psfn_preauth=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax',
    );
    expect(JSON.parse(res.body)).toEqual({
      kind: 'lifecycle',
      returnPath: '/fleet/providers',
      ceremonyId: '00000000-0000-4000-8000-000000000301',
      action: 'provider.replace',
      proofRole: 'new',
      proof: {
        provider: 'discord',
        subjectId: '123456789012345679',
        callbackTransactionId,
        proofDigest: 'c'.repeat(64),
      },
    });
    expect(res.body).not.toContain('a'.repeat(43));
    expect(res.body).not.toContain('provider-access-secret');
    expect(res.headers.get('location')).toBeUndefined();
    tlsSocket.destroy();
  });

  it('requires one opaque __Host- session cookie, exact Origin, and session-bound CSRF to rotate', async () => {
    const { handler, broker } = routes();
    const res = response();
    await handler.handle(
      request('POST', {
        cookie: `__Host-psfn_session=${'a'.repeat(43)}`,
        origin: 'https://fleet.example.test',
        'x-psfn-csrf': 'b'.repeat(43),
      }),
      res,
      new URL('https://fleet.example.test/v1/fleet-auth/session/refresh'),
    );
    expect(broker.rotateSession).toHaveBeenCalledWith({
      token: 'a'.repeat(43),
      csrfToken: 'b'.repeat(43),
      requestOrigin: 'https://fleet.example.test',
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers.get('set-cookie')).toMatch(
      /^__Host-psfn_session=c{43}; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Lax$/u,
    );

    const duplicate = response();
    await handler.handle(
      request('POST', {
        cookie: `__Host-psfn_session=${'a'.repeat(43)}; __Host-psfn_session=${'e'.repeat(43)}`,
        origin: 'https://fleet.example.test',
        'x-psfn-csrf': 'b'.repeat(43),
      }),
      duplicate,
      new URL('https://fleet.example.test/v1/fleet-auth/session/refresh'),
    );
    expect(duplicate.statusCode).toBe(401);
    expect(broker.rotateSession).toHaveBeenCalledTimes(1);
  });

  it('clears the prior session cookie when rotation requires reauthentication', async () => {
    const { handler } = routes({
      rotateSession: vi.fn(async () => {
        throw new FleetAuthBrokerError(
          'reauthentication_required',
          401,
          'Reauthentication is required',
        );
      }),
    });
    const res = response();
    await handler.handle(
      request('POST', {
        cookie: `__Host-psfn_session=${'a'.repeat(43)}`,
        origin: 'https://fleet.example.test',
        'x-psfn-csrf': 'b'.repeat(43),
      }),
      res,
      new URL('https://fleet.example.test/v1/fleet-auth/session/refresh'),
    );

    expect(res.statusCode).toBe(401);
    expect(res.headers.get('set-cookie')).toBe(
      '__Host-psfn_session=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax',
    );
    expect(JSON.parse(res.body)).toEqual({
      error: {
        type: 'reauthentication_required',
        message: 'Reauthentication is required',
      },
    });
  });

  function pendingEntry(overrides: Partial<ConfirmationQueueEntry> = {}): ConfirmationQueueEntry {
    return {
      id: 'confirm-1',
      method: 'web.fetch',
      action: 'web.fetch',
      scope: 'https://example.test/secret-path',
      params: { url: 'https://example.test/secret-path', apiKey: 'super-secret' },
      companionReason: 'I need to read the docs.',
      requestedAt: Date.parse('2026-07-17T10:00:00.000Z'),
      expiresAt: Date.parse('2026-07-18T10:00:00.000Z'),
      ...overrides,
    };
  }

  function rosterHandler(input: {
    rosterSource?: FleetAuthRosterSource;
    approvalsSource?: FleetAuthApprovalsSource;
  }): FleetAuthHttpRoutes {
    return new FleetAuthHttpRoutes({
      broker: {} as unknown as GatewayFleetAuthBroker,
      canonicalOrigin: 'https://fleet.example.test',
      callbackPath: '/auth/discord/callback',
      companionUi: { companionId: COMPANION_ID },
      ...(input.rosterSource ? { rosterSource: input.rosterSource } : {}),
      ...(input.approvalsSource ? { approvalsSource: input.approvalsSource } : {}),
    });
  }

  const authorizedRoster: FleetAuthRosterSource = {
    resolveAdminTokenRoster: () => { throw new Error('ADMIN_TOKEN roster not expected'); },
    resolveRoster: async () => ({
      schemaVersion: 1,
      companions: [
        {
          companionId: COMPANION_ID,
          displayName: 'Flagship',
          websocketPath: `/companion-ui/companions/${COMPANION_ID}/ws`,
        },
        {
          companionId: COMPANION_ID_B,
          displayName: 'Aria',
          websocketPath: `/companion-ui/companions/${COMPANION_ID_B}/ws`,
          avatarRef: 'avatars/aria.png',
        },
      ],
    }),
  };

  describe('companion roster route', () => {
    it('matches only when a roster source is wired', () => {
      expect(rosterHandler({ rosterSource: authorizedRoster })
        .matches('GET', '/v1/fleet-auth/companions')).toBe(true);
      expect(rosterHandler({}).matches('GET', '/v1/fleet-auth/companions')).toBe(false);
    });

    it('returns the authenticated roster with private no-store caching', async () => {
      const resolveRoster = vi.fn(authorizedRoster.resolveRoster);
      const handler = rosterHandler({ rosterSource: { resolveRoster, resolveAdminTokenRoster: () => { throw new Error('unexpected'); } } });
      const res = response();
      await handler.handle(
        request('GET', { cookie: `__Host-psfn_session=${'a'.repeat(43)}` }),
        res,
        new URL('https://fleet.example.test/v1/fleet-auth/companions'),
      );
      expect(resolveRoster).toHaveBeenCalledWith({ sessionToken: 'a'.repeat(43) });
      expect(res.statusCode).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store, private');
      expect(res.headers.get('vary')).toBe('Cookie');
      expect(JSON.parse(res.body)).toEqual({
        schemaVersion: 1,
        companions: [
          {
            companionId: COMPANION_ID,
            displayName: 'Flagship',
            websocketPath: `/companion-ui/companions/${COMPANION_ID}/ws`,
          },
          {
            companionId: COMPANION_ID_B,
            displayName: 'Aria',
            websocketPath: `/companion-ui/companions/${COMPANION_ID_B}/ws`,
            avatarRef: 'avatars/aria.png',
          },
        ],
      });
    });

    it('rejects a roster request with a query string', async () => {
      const handler = rosterHandler({ rosterSource: authorizedRoster });
      const res = response();
      await handler.handle(
        request('GET', { cookie: `__Host-psfn_session=${'a'.repeat(43)}` }),
        res,
        new URL('https://fleet.example.test/v1/fleet-auth/companions?companionId=x'),
      );
      expect(res.statusCode).toBe(404);
    });

    it('requires a session cookie', async () => {
      const handler = rosterHandler({ rosterSource: authorizedRoster });
      const res = response();
      await handler.handle(
        request('GET'),
        res,
        new URL('https://fleet.example.test/v1/fleet-auth/companions'),
      );
      expect(res.statusCode).toBe(401);
      expect(res.headers.get('set-cookie')).toBeUndefined();
    });

    it('fails closed without clearing a possibly newer cookie when authorization is denied', async () => {
      const handler = rosterHandler({
        rosterSource: {
          resolveRoster: async () => {
            throw new FleetAuthorizationDeniedError('session_revoked');
          },
        },
      });
      const res = response();
      await handler.handle(
        request('GET', { cookie: `__Host-psfn_session=${'a'.repeat(43)}` }),
        res,
        new URL('https://fleet.example.test/v1/fleet-auth/companions'),
      );
      expect(res.statusCode).toBe(401);
      expect(res.headers.get('set-cookie')).toBeUndefined();
      expect(JSON.parse(res.body)).toEqual({
        error: { type: 'invalid_session', message: 'Session is invalid or expired' },
      });
    });

    it('preserves the cookie and reports an unavailable authorization store', async () => {
      const handler = rosterHandler({
        rosterSource: {
          resolveRoster: async () => {
            throw new FleetAuthorizationDeniedError('authorization_store_error');
          },
        },
      });
      const res = response();
      await handler.handle(
        request('GET', { cookie: `__Host-psfn_session=${'a'.repeat(43)}` }),
        res,
        new URL('https://fleet.example.test/v1/fleet-auth/companions'),
      );
      expect(res.statusCode).toBe(503);
      expect(res.headers.get('set-cookie')).toBeUndefined();
      expect(JSON.parse(res.body)).toEqual({
        error: {
          type: 'authorization_context_unavailable',
          message: 'Fleet authorization context is temporarily unavailable',
        },
      });
    });
  });

  describe('fleet-wide approvals route', () => {
    it('matches only when both roster and approvals sources are wired', () => {
      expect(rosterHandler({ rosterSource: authorizedRoster, approvalsSource: {
        listPending: () => [], ownerOfConfirmation: () => undefined,
      } }).matches('GET', '/v1/fleet-auth/approvals')).toBe(true);
      expect(rosterHandler({ rosterSource: authorizedRoster })
        .matches('GET', '/v1/fleet-auth/approvals')).toBe(false);
    });

    it('attributes approvals, excludes ownerless + unauthorized owners, and drops raw params', async () => {
      const entries = [
        pendingEntry({ id: 'confirm-authorized' }),
        pendingEntry({ id: 'confirm-ownerless' }),
        pendingEntry({ id: 'confirm-foreign-companion' }),
      ];
      const owners: Record<string, string | undefined> = {
        'confirm-authorized': COMPANION_ID_B,
        'confirm-ownerless': undefined,
        // Owner is a real companion but NOT in this session's authorized roster.
        'confirm-foreign-companion': COMPANION_ID_C,
      };
      const approvalsSource: FleetAuthApprovalsSource = {
        listPending: () => entries,
        ownerOfConfirmation: (id: string) => owners[id],
      };
      const handler = rosterHandler({ rosterSource: authorizedRoster, approvalsSource });
      const res = response();
      await handler.handle(
        request('GET', { cookie: `__Host-psfn_session=${'a'.repeat(43)}` }),
        res,
        new URL('https://fleet.example.test/v1/fleet-auth/approvals'),
      );

      expect(res.statusCode).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store, private');
      expect(res.headers.get('vary')).toBe('Cookie');
      expect(JSON.parse(res.body)).toEqual({
        schemaVersion: 1,
        approvals: [
          {
            companionId: COMPANION_ID_B,
            companionDisplayName: 'Aria',
            id: 'confirm-authorized',
            title: 'web.fetch: https://example.test/secret-path',
            requestedAt: '2026-07-17T10:00:00.000Z',
            expiresAt: '2026-07-18T10:00:00.000Z',
            redactedContext: 'I need to read the docs.',
            status: 'pending',
            sourceSystem: 'tool-access',
            attribution: {
              parentId: COMPANION_ID_B,
              parentLabel: 'Aria',
            },
            action: 'web.fetch',
            scope: 'https://example.test/secret-path',
            reason: 'I need to read the docs.',
            grantMode: { kind: 'once' },
          },
        ],
      });
      // Redaction: raw params / secrets never reach the view.
      expect(res.body).not.toContain('super-secret');
      expect(res.body).not.toContain('apiKey');
      expect(res.body).not.toContain(COMPANION_ID_C);
    });

    it('requires a session cookie for the approvals view', async () => {
      const handler = rosterHandler({
        rosterSource: authorizedRoster,
        approvalsSource: { listPending: () => [], ownerOfConfirmation: () => undefined },
      });
      const res = response();
      await handler.handle(
        request('GET'),
        res,
        new URL('https://fleet.example.test/v1/fleet-auth/approvals'),
      );
      expect(res.statusCode).toBe(401);
    });

    it.each([
      ['session_revoked', 401, 'invalid_session'],
      ['authorization_store_error', 503, 'authorization_context_unavailable'],
    ] as const)(
      'does not clear the cookie when approvals authorization fails with %s',
      async (reason, status, errorType) => {
        const handler = rosterHandler({
          rosterSource: {
            resolveRoster: async () => {
              throw new FleetAuthorizationDeniedError(reason);
            },
          },
          approvalsSource: { listPending: () => [], ownerOfConfirmation: () => undefined },
        });
        const res = response();
        await handler.handle(
          request('GET', { cookie: `__Host-psfn_session=${'a'.repeat(43)}` }),
          res,
          new URL('https://fleet.example.test/v1/fleet-auth/approvals'),
        );
        expect(res.statusCode).toBe(status);
        expect(res.headers.get('set-cookie')).toBeUndefined();
        expect(JSON.parse(res.body).error.type).toBe(errorType);
      },
    );
  });

  it('logs out through session-bound CSRF even when companion runtimes are unavailable', async () => {
    const logout = vi.fn(async (input: { requestOrigin: string }) => {
      if (input.requestOrigin !== 'https://fleet.example.test') {
        throw new FleetAuthBrokerError('origin_mismatch', 403, 'Origin is invalid');
      }
    });
    const { handler } = routes({ logout });
    const res = response();
    await handler.handle(
      request('POST', {
        cookie: `__Host-psfn_session=${'a'.repeat(43)}`,
        origin: 'https://fleet.example.test',
        'x-psfn-csrf': 'b'.repeat(43),
      }),
      res,
      new URL('https://fleet.example.test/v1/fleet-auth/logout'),
    );
    expect(logout).toHaveBeenCalledWith({
      token: 'a'.repeat(43),
      csrfToken: 'b'.repeat(43),
      requestOrigin: 'https://fleet.example.test',
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers.get('set-cookie')).toBe(
      '__Host-psfn_session=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax',
    );

    const confusedOrigin = response();
    await handler.handle(
      request('POST', {
        cookie: `__Host-psfn_session=${'a'.repeat(43)}`,
        origin: 'https://attacker.example.test',
        'x-psfn-csrf': 'b'.repeat(43),
      }),
      confusedOrigin,
      new URL('https://fleet.example.test/v1/fleet-auth/logout'),
    );
    expect(confusedOrigin.statusCode).toBe(403);
    expect(confusedOrigin.headers.get('set-cookie')).toBeUndefined();
  });
});

describe('ADMIN_TOKEN operator lifecycle ceremony door (psfn-framework-ja7n0)', () => {
  const ADMIN_TOKEN = 'fleet-admin-token-for-ceremony-tests';
  const ceremonyBody = {
    request: {
      action: 'role.grant',
      ceremonyId: '00000000-0000-4000-8000-000000000503',
      companionId: COMPANION_ID,
      targetPrincipalId: '00000000-0000-4000-8000-000000000502',
      grantId: '00000000-0000-4000-8000-000000000504',
      role: 'member',
      reason: 'operator grants ordinary access',
    },
  };

  function ceremonyHandler() {
    const ceremonies = {
      complete: vi.fn(),
      completeAsAdminTokenOperator: vi.fn(async () => ({
        decisionId: '00000000-0000-4000-8000-000000000505',
        action: 'role.grant' as const,
        authorityGeneration: 3,
        globalAuthEpoch: 4,
        target: {
          principalId: '00000000-0000-4000-8000-000000000502',
          authnVersion: 1,
          authzVersion: 1,
          bindingVersion: 1,
          grantVersion: 1,
          policyVersion: 1,
        },
      })),
    };
    const handler = new FleetAuthHttpRoutes({
      broker: {} as unknown as GatewayFleetAuthBroker,
      canonicalOrigin: 'https://fleet.example.test',
      callbackPath: '/auth/discord/callback',
      lifecycleCeremonies: ceremonies as never,
      adminToken: ADMIN_TOKEN,
    });
    return { handler, ceremonies };
  }

  it.each([
    ['binding', 'binding/complete', {
      action: 'binding.activate',
      ceremonyId: '00000000-0000-4000-8000-000000000513',
      companionId: COMPANION_ID,
      targetPrincipalId: '00000000-0000-4000-8000-000000000502',
      contactId: 'contact-new',
      bindingId: '00000000-0000-4000-8000-000000000514',
      // Key mode: no OAuth proof, just the pending principal's own subject.
      providerSubjectId: '223456789012345678',
      reason: 'operator activates the pending account',
    }],
    ['role', 'role/complete', ceremonyBody.request],
  ])('reaches the %s completion through the operator door', async (_label, path, body) => {
    const { handler, ceremonies } = ceremonyHandler();
    const res = response();
    await handler.handle(
      jsonRequest({ request: body }, {
        'content-type': 'application/json',
        origin: 'https://fleet.example.test',
        authorization: `Bearer ${ADMIN_TOKEN}`,
      }),
      res,
      new URL(`https://fleet.example.test/v1/fleet-auth/lifecycle/${path}`),
    );
    expect(res.statusCode).toBe(200);
    expect(ceremonies.completeAsAdminTokenOperator).toHaveBeenCalledOnce();
    expect(ceremonies.complete).not.toHaveBeenCalled();
  });

  it.each([
    ['bearer', { authorization: `Bearer ${ADMIN_TOKEN}` }],
    ['HttpOnly cookie', { cookie: `psfn_token=${ADMIN_TOKEN}` }],
  ])('completes a ceremony with the %s and no SSO session or CSRF', async (_label, auth) => {
    const { handler, ceremonies } = ceremonyHandler();
    const res = response();
    await handler.handle(
      jsonRequest(ceremonyBody, {
        'content-type': 'application/json',
        origin: 'https://fleet.example.test',
        ...auth,
      }),
      res,
      new URL('https://fleet.example.test/v1/fleet-auth/lifecycle/role/complete'),
    );
    expect(res.statusCode).toBe(200);
    expect(ceremonies.complete).not.toHaveBeenCalled();
    expect(ceremonies.completeAsAdminTokenOperator).toHaveBeenCalledWith({
      requestOrigin: 'https://fleet.example.test',
      request: expect.objectContaining({ action: 'role.grant' }),
    });
  });

  it.each([
    ['anonymous', {}],
    ['wrong token', { authorization: 'Bearer not-the-admin-token' }],
  ])('keeps %s ceremony completion fail-closed', async (_label, auth) => {
    const { handler, ceremonies } = ceremonyHandler();
    const res = response();
    await handler.handle(
      jsonRequest(ceremonyBody, {
        'content-type': 'application/json',
        origin: 'https://fleet.example.test',
        ...auth,
      }),
      res,
      new URL('https://fleet.example.test/v1/fleet-auth/lifecycle/role/complete'),
    );
    expect(res.statusCode).toBe(401);
    expect(ceremonies.completeAsAdminTokenOperator).not.toHaveBeenCalled();
    expect(ceremonies.complete).not.toHaveBeenCalled();
  });
});

describe('ADMIN_TOKEN operator account door (psfn-framework-aol3m)', () => {
  const ADMIN_TOKEN = 'fleet-admin-token-for-account-tests';
  const body = {
    request: {
      action: 'principal.suspend',
      ceremonyId: '00000000-0000-4000-8000-000000000703',
      companionId: COMPANION_ID,
      principalId: '00000000-0000-4000-8000-000000000702',
    },
  };

  function accountHandler() {
    const complete = vi.fn(async () => ({
      action: 'principal.suspend' as const,
      companionId: COMPANION_ID,
      authorityGeneration: 5,
      globalAuthEpoch: 6,
      auditEventId: '00000000-0000-4000-8000-000000000705',
    }));
    const handler = new FleetAuthHttpRoutes({
      broker: {} as unknown as GatewayFleetAuthBroker,
      canonicalOrigin: 'https://fleet.example.test',
      callbackPath: '/auth/discord/callback',
      adminToken: ADMIN_TOKEN,
      operatorAccountAuthority: { complete } as never,
    });
    return { handler, complete };
  }

  it('performs an account action with the ADMIN_TOKEN alone', async () => {
    const { handler, complete } = accountHandler();
    const res = response();
    await handler.handle(
      jsonRequest(body, {
        'content-type': 'application/json',
        origin: 'https://fleet.example.test',
        authorization: `Bearer ${ADMIN_TOKEN}`,
      }),
      res,
      new URL('https://fleet.example.test/v1/fleet-auth/lifecycle/account/complete'),
    );
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ action: 'principal.suspend', globalAuthEpoch: 6 });
    expect(complete).toHaveBeenCalledWith({
      requestOrigin: 'https://fleet.example.test',
      request: body.request,
    });
  });

  it.each([
    ['anonymous', {}],
    ['an SSO session only', { cookie: `__Host-psfn_session=${'a'.repeat(43)}` }],
    ['a wrong token', { authorization: 'Bearer nope' }],
  ])('refuses %s', async (_label, auth) => {
    const { handler, complete } = accountHandler();
    const res = response();
    await handler.handle(
      jsonRequest(body, { 'content-type': 'application/json', origin: 'https://fleet.example.test', ...auth }),
      res,
      new URL('https://fleet.example.test/v1/fleet-auth/lifecycle/account/complete'),
    );
    expect(res.statusCode).toBe(401);
    expect(complete).not.toHaveBeenCalled();
  });
});

describe('key mode has no provider-link ceremony (key-or-SSO ruling)', () => {
  it('refuses an ADMIN_TOKEN provider link: it proves a Discord account and is SSO-only', async () => {
    const ceremonies = { complete: vi.fn(), completeAsAdminTokenOperator: vi.fn() };
    const handler = new FleetAuthHttpRoutes({
      broker: {} as unknown as GatewayFleetAuthBroker,
      canonicalOrigin: 'https://fleet.example.test',
      callbackPath: '/auth/discord/callback',
      lifecycleCeremonies: ceremonies as never,
      adminToken: 'fleet-admin-token-for-provider-tests',
    });
    const res = response();
    await handler.handle(
      jsonRequest({ request: {
        action: 'provider.add',
        ceremonyId: '00000000-0000-4000-8000-000000000516',
        companionId: COMPANION_ID,
        contactId: 'contact-member',
        newProvider: {
          provider: 'discord',
          subjectId: '323456789012345678',
          callbackTransactionId: '00000000-0000-4000-8000-000000000517',
          proofDigest: 'b'.repeat(64),
        },
        reason: 'not applicable in key mode',
      } }, {
        'content-type': 'application/json',
        origin: 'https://fleet.example.test',
        authorization: 'Bearer fleet-admin-token-for-provider-tests',
      }),
      res,
      new URL('https://fleet.example.test/v1/fleet-auth/lifecycle/provider/complete'),
    );
    expect(res.statusCode).toBe(400);
    expect(ceremonies.completeAsAdminTokenOperator).not.toHaveBeenCalled();
    expect(ceremonies.complete).not.toHaveBeenCalled();
  });
});

describe('Companion UI and roster with the ADMIN_TOKEN key alone (key-or-SSO ruling)', () => {
  const ADMIN_TOKEN = 'fleet-admin-token-for-companion-ui-tests';
  const roster = {
    schemaVersion: 1 as const,
    companions: [{
      companionId: COMPANION_ID,
      displayName: 'Flagship',
      websocketPath: `/companion-ui/companions/${COMPANION_ID}/ws`,
    }],
  };
  function keyHandler() {
    const resolveRoster = vi.fn(async () => { throw new Error('no SSO session'); });
    const resolveAdminTokenRoster = vi.fn(() => roster);
    const handler = new FleetAuthHttpRoutes({
      broker: { displayStateBinding: vi.fn(() => 'c'.repeat(64)) } as unknown as GatewayFleetAuthBroker,
      canonicalOrigin: 'https://fleet.example.test',
      callbackPath: '/auth/discord/callback',
      companionUi: { companionId: COMPANION_ID },
      rosterSource: { resolveRoster, resolveAdminTokenRoster },
      approvalsSource: { listPending: () => [], ownerOfConfirmation: () => undefined } as never,
      adminToken: ADMIN_TOKEN,
    });
    return { handler, resolveRoster, resolveAdminTokenRoster };
  }

  it('reports a signed-in administrator status with no Discord identity', async () => {
    const { handler } = keyHandler();
    const res = response();
    await handler.handle(
      request('GET', { cookie: `psfn_token=${ADMIN_TOKEN}` }),
      res,
      new URL('https://fleet.example.test/v1/fleet-auth/session/status'),
    );
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({
      schemaVersion: 1,
      state: 'signed_in',
      displayStateBinding: 'c'.repeat(64),
      guestMode: 'disabled',
      websocketPath: `/companion-ui/companions/${COMPANION_ID}/ws`,
      human: { provider: 'admin_token', label: 'Administrator', role: 'owner' },
    });
  });

  it('serves the whole-fleet roster and approvals to the key, never the SSO resolver', async () => {
    const { handler, resolveRoster, resolveAdminTokenRoster } = keyHandler();
    for (const path of ['companions', 'approvals']) {
      const res = response();
      await handler.handle(
        request('GET', { authorization: `Bearer ${ADMIN_TOKEN}` }),
        res,
        new URL(`https://fleet.example.test/v1/fleet-auth/${path}`),
      );
      expect(res.statusCode).toBe(200);
    }
    expect(resolveAdminTokenRoster).toHaveBeenCalledTimes(2);
    expect(resolveRoster).not.toHaveBeenCalled();
    const anonymous = response();
    await handler.handle(request('GET'), anonymous, new URL('https://fleet.example.test/v1/fleet-auth/companions'));
    expect(anonymous.statusCode).toBe(401);
  });
});
