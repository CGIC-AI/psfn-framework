import type { IncomingMessage } from 'node:http';

export const FLEET_AUTH_SESSION_COOKIE_NAME = '__Host-psfn_session';
const OPAQUE_SESSION_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

export type FleetSessionCookie =
  | { state: 'absent' }
  | { state: 'valid'; token: string }
  | { state: 'invalid' };

/**
 * The session of a browser speaking for itself. Browsers send every cookie of
 * the host in one Cookie header, so the session is found by pair and the others
 * are ignored; a duplicated or malformed session cookie, or a second Cookie
 * header, fails closed.
 */
export function resolveFleetSessionCookie(
  request: Pick<IncomingMessage, 'headers' | 'rawHeaders'>,
): FleetSessionCookie {
  const headerCount = request.rawHeaders
    .filter((name, index) => index % 2 === 0 && name.toLowerCase() === 'cookie').length;
  if (headerCount > 1) return { state: 'invalid' };
  const values = (request.headers.cookie ?? '').split(';').flatMap(pair => {
    const separator = pair.indexOf('=');
    return separator > 0 && pair.slice(0, separator).trim() === FLEET_AUTH_SESSION_COOKIE_NAME
      ? [pair.slice(separator + 1).trim()]
      : [];
  });
  if (values.length === 0) return { state: 'absent' };
  const token = values[0]!;
  return values.length === 1 && OPAQUE_SESSION_PATTERN.test(token)
    ? { state: 'valid', token }
    : { state: 'invalid' };
}
