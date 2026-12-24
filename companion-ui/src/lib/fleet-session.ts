import { isObjectRecord as isRecord } from '../../../src/shared/utils/types.js';
import { hasExactKeys } from './protocol/validation.js';

const STATUS_PATH = '/v1/fleet-auth/session/status';
const CSRF_PATH = '/v1/fleet-auth/session/csrf';
const REFRESH_PATH = '/v1/fleet-auth/session/refresh';
const LOGOUT_PATH = '/v1/fleet-auth/logout';
/** Key-mode sign-out: the gateway clears the HttpOnly ADMIN_TOKEN cookie. */
const KEY_LOGOUT_PATH = '/fleet/logout';
const FLEET_SESSION_TRANSITION_LOCK_NAME = 'fleet-session-transition';
const FLEET_SESSION_TRANSITION_TIMEOUT_MS = 10_000;
const fleetSessionTransitionSignals = new WeakSet<AbortSignal>();
const ROLES = ['owner', 'admin', 'member', 'guest'] as const;
const WEBSOCKET_PATH = /^\/companion-ui\/companions\/[0-9a-f-]{36}\/ws$/u;
const CSRF_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const DISPLAY_STATE_BINDING_PATTERN = /^[0-9a-f]{64}$/u;

export type FleetSessionStatus = Readonly<{
  schemaVersion: 1;
  state: 'signed_out';
  guestMode: 'disabled' | 'explicit';
  websocketPath?: string;
}> | Readonly<{
  schemaVersion: 1;
  state: 'signed_in';
  /** Opaque local display ownership comparison; never sent as action authority. */
  displayStateBinding: string;
  guestMode: 'disabled' | 'explicit';
  websocketPath: string;
  human: Readonly<{
    /** `admin_token`: the deployment ADMIN_TOKEN key, no SSO (key-or-SSO ruling). */
    provider: 'discord' | 'admin_token';
    label: string;
    role: typeof ROLES[number];
  }>;
}>;

export class FleetSessionProtocolError extends Error {
  constructor(message = 'Fleet session response was malformed') {
    super(message);
    this.name = 'FleetSessionProtocolError';
  }
}

/**
 * Validates the one canonical Companion UI stream path
 * (`/companion-ui/companions/<uuid>/ws`). Exported so the roster client
 * (`fleet-roster.ts`) applies the SAME rule: the active companion is expressed
 * only by which of these paths the app opens — never by a client-side identity
 * field. The path is not tied to the signed-in companion, so the app may open
 * any authorized companion's stream from the roster.
 */
export function validWebsocketPath(value: unknown): value is string {
  return typeof value === 'string' && WEBSOCKET_PATH.test(value) && !value.includes('?');
}

export function parseFleetSessionStatus(value: unknown): FleetSessionStatus {
  if (!isRecord(value) || value.schemaVersion !== 1
    || (value.guestMode !== 'disabled' && value.guestMode !== 'explicit')) {
    throw new FleetSessionProtocolError();
  }
  if (value.state === 'signed_out') {
    const explicit = value.guestMode === 'explicit';
    if (!hasExactKeys(value, explicit
      ? ['schemaVersion', 'state', 'guestMode', 'websocketPath']
      : ['schemaVersion', 'state', 'guestMode'])
      || (explicit && !validWebsocketPath(value.websocketPath))) {
      throw new FleetSessionProtocolError();
    }
    return Object.freeze({
      schemaVersion: 1,
      state: 'signed_out',
      guestMode: value.guestMode,
      ...(explicit ? { websocketPath: String(value.websocketPath) } : {}),
    });
  }
  if (value.state !== 'signed_in'
    || !hasExactKeys(value, ['schemaVersion', 'state', 'guestMode', 'websocketPath', 'human', 'displayStateBinding'])
    || typeof value.displayStateBinding !== 'string'
    || !DISPLAY_STATE_BINDING_PATTERN.test(value.displayStateBinding)
    || !validWebsocketPath(value.websocketPath)
    || !isRecord(value.human)
    || !hasExactKeys(value.human, ['provider', 'label', 'role'])
    || (value.human.provider !== 'discord' && value.human.provider !== 'admin_token')
    || typeof value.human.label !== 'string'
    || value.human.label.length < 1 || value.human.label.length > 80
    || typeof value.human.role !== 'string'
    || !ROLES.includes(value.human.role as typeof ROLES[number])) {
    throw new FleetSessionProtocolError();
  }
  return Object.freeze({
    schemaVersion: 1,
    state: 'signed_in',
    displayStateBinding: value.displayStateBinding,
    guestMode: value.guestMode,
    websocketPath: value.websocketPath,
    human: Object.freeze({
      provider: value.human.provider,
      label: value.human.label,
      role: value.human.role as typeof ROLES[number],
    }),
  });
}

type FetchLike = typeof fetch;

async function withFleetSessionLock<T>(
  mode: 'exclusive' | 'shared',
  operation: (transitionSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  const transitionSignal = AbortSignal.timeout(FLEET_SESSION_TRANSITION_TIMEOUT_MS);
  const run = async (): Promise<T> => {
    if (mode === 'exclusive') fleetSessionTransitionSignals.add(transitionSignal);
    try {
      return await operation(transitionSignal);
    } finally {
      if (mode === 'exclusive') fleetSessionTransitionSignals.delete(transitionSignal);
    }
  };
  if (typeof navigator === 'undefined') return await run();
  if (!navigator.locks) {
    throw new FleetSessionProtocolError('Browser session coordination is unavailable');
  }
  return await navigator.locks.request(
    FLEET_SESSION_TRANSITION_LOCK_NAME,
    { mode, signal: transitionSignal },
    run,
  );
}

export async function withFleetSessionRequestLock<T>(
  operation: (requestSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  return await withFleetSessionLock('shared', operation);
}

export async function withFleetSessionTransitionLock<T>(
  operation: (transitionSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  return await withFleetSessionLock('exclusive', operation);
}

/**
 * Opens a private file. Only the beginning of the answer needs the session, so a long download does
 * not hold up its renewal; `signal` ends the download as well.
 */
export async function openWithFleetSession(url: string, signal: AbortSignal): Promise<Response> {
  return await withFleetSessionRequestLock(async requestSignal => {
    const unanswered = new AbortController();
    const giveUp = () => { unanswered.abort(requestSignal.reason); };
    requestSignal.addEventListener('abort', giveUp);
    try {
      return await fetch(url, {
        credentials: 'include',
        redirect: 'error',
        signal: AbortSignal.any([signal, unanswered.signal]),
      });
    } finally {
      requestSignal.removeEventListener('abort', giveUp);
    }
  });
}

export class FleetSessionClient {
  private renewalDueAtMs = 0;
  /** A busy page may put renewal off until here, still well before the session expires. */
  private renewalDeadlineMs = 0;
  /** Set from the last status: an ADMIN_TOKEN key session has nothing to renew. */
  private keyMode = false;

  constructor(private readonly fetchImpl: FetchLike = (...args) => fetch(...args)) {}

  async readStatus(): Promise<FleetSessionStatus> {
    return await withFleetSessionRequestLock(async requestSignal => {
      const response = await this.fetchImpl(STATUS_PATH, {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
        signal: requestSignal,
        headers: { Accept: 'application/json' },
      });
      if (!response.ok || response.headers.get('cache-control')?.toLowerCase().includes('no-store') !== true) {
        throw new FleetSessionProtocolError('Fleet session status was unavailable');
      }
      const status = parseFleetSessionStatus(await response.json());
      this.keyMode = status.state === 'signed_in' && status.human.provider === 'admin_token';
      return status;
    });
  }

  async logout(): Promise<void> {
    if (this.keyMode) {
      const response = await this.fetchImpl(KEY_LOGOUT_PATH, {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
      });
      if (response.status !== 204) throw new FleetSessionProtocolError('Fleet logout was denied');
      this.keyMode = false;
      return;
    }
    await withFleetSessionTransitionLock(async transitionSignal => {
      const csrf = await this.readCsrf(transitionSignal);
      const response = await this.fetchImpl(LOGOUT_PATH, {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
        signal: transitionSignal,
        headers: {
          Accept: 'application/json',
          'X-PSFN-CSRF': csrf,
        },
      });
      if (response.status !== 204) throw new FleetSessionProtocolError('Fleet logout was denied');
    });
  }

  renewalDue(busy = false): boolean {
    return !this.keyMode && Date.now() >= (busy ? this.renewalDeadlineMs : this.renewalDueAtMs);
  }

  /**
   * True when it renewed. That replaces the session, and the gateway closes
   * the sockets the old one opened, so a `busy` page waits for a quiet moment.
   */
  async renewIfDue(busy = false): Promise<boolean> {
    if (!this.renewalDue(busy)) return false;
    return await withFleetSessionTransitionLock(async transitionSignal => {
      if (!this.renewalDue(busy)) return false;
      const now = Date.now();
      const csrf = await this.readCsrf(transitionSignal);
      const response = await this.fetchImpl(REFRESH_PATH, {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
        signal: transitionSignal,
        headers: {
          Accept: 'application/json',
          'X-PSFN-CSRF': csrf,
        },
      });
      const value: unknown = response.ok ? await response.json() : undefined;
      if (!isRecord(value)
        || !hasExactKeys(value, [
          'csrfToken',
          'principalStatus',
          'idleExpiresAt',
          'absoluteExpiresAt',
        ])
        || typeof value.csrfToken !== 'string'
        || !CSRF_TOKEN_PATTERN.test(value.csrfToken)
        || (value.principalStatus !== 'pending' && value.principalStatus !== 'active')
        || typeof value.idleExpiresAt !== 'string'
        || typeof value.absoluteExpiresAt !== 'string') {
        throw new FleetSessionProtocolError('Fleet session renewal was unavailable');
      }
      const idleExpiresAtMs = Date.parse(value.idleExpiresAt);
      const absoluteExpiresAtMs = Date.parse(value.absoluteExpiresAt);
      if (!Number.isFinite(idleExpiresAtMs)
        || !Number.isFinite(absoluteExpiresAtMs)
        || idleExpiresAtMs <= now
        || idleExpiresAtMs > absoluteExpiresAtMs) {
        throw new FleetSessionProtocolError('Fleet session renewal was malformed');
      }
      this.renewalDueAtMs = now + Math.floor((idleExpiresAtMs - now) / 2);
      this.renewalDeadlineMs = now + Math.floor((idleExpiresAtMs - now) * 3 / 4);
      return true;
    });
  }

  private async readCsrf(signal: AbortSignal): Promise<string> {
    const response = await this.fetchImpl(CSRF_PATH, {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
      signal,
      headers: { Accept: 'application/json' },
    });
    const value: unknown = response.ok ? await response.json() : undefined;
    if (!isRecord(value) || !hasExactKeys(value, ['csrfToken'])
      || typeof value.csrfToken !== 'string' || !CSRF_TOKEN_PATTERN.test(value.csrfToken)) {
      throw new FleetSessionProtocolError('Fleet session authorization was unavailable');
    }
    return value.csrfToken;
  }
}
