import { describe, expect, it } from 'vitest';
import { resolveFleetSessionCookie } from './fleet-auth-cookie.js';

const SESSION = 's'.repeat(43);

function request(...cookieHeaders: string[]) {
  return {
    rawHeaders: ['Host', 'fleet.example.test', ...cookieHeaders.flatMap(value => ['Cookie', value])],
    // Node joins repeated Cookie headers.
    headers: cookieHeaders.length > 0 ? { cookie: cookieHeaders.join('; ') } : {},
  };
}

describe('resolveFleetSessionCookie', () => {
  it('finds the session among unrelated cookies', () => {
    expect(resolveFleetSessionCookie(request(
      `__Host-psfn_preauth=abc; __Host-psfn_session=${SESSION};psfn_token=zzz`,
    ))).toEqual({ state: 'valid', token: SESSION });
  });

  it('treats a request without the session cookie as absent (a guest decision stays with the caller)', () => {
    expect(resolveFleetSessionCookie(request('other=1; psfn_token=zzz'))).toEqual({ state: 'absent' });
    expect(resolveFleetSessionCookie(request())).toEqual({ state: 'absent' });
  });

  it.each([
    [[`__Host-psfn_session=${SESSION}x; other=1`]],
    [['__Host-psfn_session=bad value; other=1']],
    [[`__Host-psfn_session=${SESSION}; __Host-psfn_session=${SESSION}`]],
    [[`__Host-psfn_session=${SESSION}`, 'other=1']],
  ])('fails closed for the cookie headers %j', headers => {
    expect(resolveFleetSessionCookie(request(...headers))).toEqual({ state: 'invalid' });
  });
});
