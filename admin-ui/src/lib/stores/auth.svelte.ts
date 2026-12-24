import {
  clearAdminTokenOperatorDoor,
  usesAdminTokenOperatorDoor,
  clearLegacyPersistentAdminToken,
  clearLegacyScriptReadableAdminTokenCookie,
} from './auth-storage';
import {
  activateCompanionScopeFromPath,
  currentCompanionGardenScope,
  getCompanionCacheScope,
  isFleetOverviewPath,
  onCompanionScopeChange,
  scopeGardenDataPath,
} from '$lib/fleet/companion-scope';
import { isAbortError, throwIfAborted } from '$lib/api/abort';
import { ApiError } from '$lib/api/errors';

clearLegacyPersistentAdminToken();

let token = $state<string>('');
let serverSessionAuthenticated = $state(false);
let authResolved = $state(typeof window === 'undefined');
let sessionProbePromise: Promise<boolean> | null = null;
let sessionProbeController: AbortController | null = null;
let sessionProbeScope: string | null = null;
// Transient probe failures (5xx, network) retry with bounded backoff; after
// the budget is spent only an online/visibility signal starts a fresh probe.
const SESSION_PROBE_RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
let sessionProbeRetryTimer: ReturnType<typeof setTimeout> | null = null;
let sessionProbeRetryScope: string | null = null;
let sessionProbeRetryAttempt = 0;
let sessionProbeRetryListenersAttached = false;
let sessionRefreshRunning = false;
let sessionRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let sessionRefreshPromise: Promise<void> | null = null;
let sessionRefreshController: AbortController | null = null;
let sessionRefreshGeneration = 0;
let sessionRefreshDueAtMs: number | null = null;
let sessionIdleExpiresAtMs: number | null = null;
/** How soon to look again after a conversation, on this page or another, has put a renewal off. */
const SESSION_BUSY_RECHECK_MS = 5_000;
let authenticated = $derived(!!token || serverSessionAuthenticated);

function isFleetSessionPath(): boolean {
  if (typeof window === 'undefined') return false;
  return currentCompanionGardenScope(window.location.pathname) !== null
    || isFleetOverviewPath(window.location.pathname);
}

function clearSessionRefreshTimer(): void {
  if (sessionRefreshTimer === null) return;
  clearTimeout(sessionRefreshTimer);
  sessionRefreshTimer = null;
}

function clearSessionRefreshSchedule(): void {
  clearSessionRefreshTimer();
  sessionRefreshDueAtMs = null;
  sessionIdleExpiresAtMs = null;
}

function cancelSessionRefreshRequest(): void {
  sessionRefreshGeneration += 1;
  sessionRefreshController?.abort();
  sessionRefreshController = null;
  sessionRefreshPromise = null;
}

function sessionRefreshDocumentHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden;
}

function scheduleSessionRefreshTimer(): void {
  clearSessionRefreshTimer();
  if (!sessionRefreshRunning
    || !serverSessionAuthenticated
    || token.length > 0
    || !isFleetSessionPath()
    || sessionRefreshDocumentHidden()
    || sessionRefreshDueAtMs === null) {
    return;
  }
  const delayMs = Math.max(0, sessionRefreshDueAtMs - Date.now());
  sessionRefreshTimer = setTimeout(() => {
    sessionRefreshTimer = null;
    void requestServerSessionRefresh();
  }, delayMs);
}

/** Resolves when no renewal is under way. */
export async function serverSessionSettled(): Promise<void> {
  await sessionRefreshPromise;
}

async function runServerSessionRefresh(
  generation: number,
  controller: AbortController,
): Promise<void> {
  let transitionRetryDelayMs: number | null = null;
  try {
    const {
      FLEET_SESSION_TRANSITION_TIMEOUT_MS,
      readFleetSessionState,
      refreshFleetSession,
      renewalDue,
      renewalTimes,
      withFleetSessionTransitionLock,
    } = await import('$lib/api/fleet-session');
    transitionRetryDelayMs = FLEET_SESSION_TRANSITION_TIMEOUT_MS;
    // Asked again with the lock in hand: this page may have waited for the renewal of another.
    const renew = async () => await renewalDue() ? await withFleetSessionTransitionLock(
      async transitionSignal => await renewalDue() ? await refreshFleetSession(transitionSignal) : null,
      controller.signal,
    ) : null;
    let refreshed: Awaited<ReturnType<typeof renew>>;
    try {
      refreshed = await renew();
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401) throw error;
      const state = await readFleetSessionState(controller.signal);
      if (state === 'signed_out') throw error;
      refreshed = await renew();
    }
    if (generation !== sessionRefreshGeneration
      || !sessionRefreshRunning
      || !serverSessionAuthenticated
      || token.length > 0) return;
    if (!refreshed) {
      // Another page has renewed, or somebody is talking.
      const times = renewalTimes();
      sessionIdleExpiresAtMs = times?.idleExpiresAtMs ?? null;
      sessionRefreshDueAtMs = Math.max(times?.dueAtMs ?? 0, Date.now() + SESSION_BUSY_RECHECK_MS);
      scheduleSessionRefreshTimer();
      return;
    }
    const now = Date.now();
    sessionIdleExpiresAtMs = refreshed.idleExpiresAtMs;
    if (now >= refreshed.absoluteExpiresAtMs || now >= refreshed.idleExpiresAtMs) {
      serverSessionAuthenticated = false;
      authResolved = true;
      clearSessionRefreshSchedule();
      return;
    }
    sessionRefreshDueAtMs = now + Math.floor((refreshed.idleExpiresAtMs - now) / 2);
    scheduleSessionRefreshTimer();
  } catch (error) {
    if (generation !== sessionRefreshGeneration || !sessionRefreshRunning) return;
    if (error instanceof ApiError && error.status === 401) {
      serverSessionAuthenticated = false;
      authResolved = true;
      clearSessionRefreshSchedule();
      if (typeof window !== 'undefined') window.location.href = '/fleet/login';
      return;
    }
    console.warn('Garden fleet session refresh failed; retaining the current session.', error);
    const now = Date.now();
    if (sessionIdleExpiresAtMs !== null) {
      if (now >= sessionIdleExpiresAtMs) {
        // A sibling tab may have rotated the shared cookie and extended its
        // idle window while this tab was hidden. A tab-local deadline is not
        // session authority: retain auth and reconcile on the next foreground
        // opportunity instead of manufacturing a logout.
        sessionRefreshDueAtMs = transitionRetryDelayMs === null
          ? null
          : now + transitionRetryDelayMs;
        scheduleSessionRefreshTimer();
        return;
      }
      sessionRefreshDueAtMs = now + Math.floor((sessionIdleExpiresAtMs - now) / 2);
    } else if (transitionRetryDelayMs !== null) {
      sessionRefreshDueAtMs = now + transitionRetryDelayMs;
    }
    scheduleSessionRefreshTimer();
  } finally {
    if (sessionRefreshController === controller) {
      sessionRefreshController = null;
      sessionRefreshPromise = null;
    }
  }
}

function requestServerSessionRefresh(): Promise<void> | null {
  // The ADMIN_TOKEN key has no SSO session to rotate (key-or-SSO ruling).
  if (!sessionRefreshRunning
    || !serverSessionAuthenticated
    || token.length > 0
    || usesAdminTokenOperatorDoor()
    || !isFleetSessionPath()
    || sessionRefreshDocumentHidden()) {
    return sessionRefreshPromise;
  }
  if (!sessionRefreshPromise) {
    const controller = new AbortController();
    sessionRefreshController = controller;
    sessionRefreshPromise = runServerSessionRefresh(sessionRefreshGeneration, controller);
  }
  return sessionRefreshPromise;
}

function handleSessionRefreshVisibilityChange(): void {
  if (!sessionRefreshRunning) return;
  if (sessionRefreshDocumentHidden()) {
    clearSessionRefreshTimer();
    return;
  }
  if (sessionRefreshDueAtMs === null || sessionRefreshDueAtMs <= Date.now()) {
    void requestServerSessionRefresh();
    return;
  }
  scheduleSessionRefreshTimer();
}

export function startServerSessionRefresh(): void {
  if (sessionRefreshRunning || typeof document === 'undefined') return;
  sessionRefreshRunning = true;
  document.addEventListener('visibilitychange', handleSessionRefreshVisibilityChange);
  void requestServerSessionRefresh();
}

export function stopServerSessionRefresh(): void {
  if (!sessionRefreshRunning) return;
  sessionRefreshRunning = false;
  document.removeEventListener('visibilitychange', handleSessionRefreshVisibilityChange);
  cancelSessionRefreshRequest();
  clearSessionRefreshSchedule();
}

function clearSessionProbeRetryTimer(): void {
  if (sessionProbeRetryTimer === null) return;
  clearTimeout(sessionProbeRetryTimer);
  sessionProbeRetryTimer = null;
}

function handleSessionProbeRetrySignal(): void {
  if (authResolved || sessionProbeRetryScope === null) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  if (sessionProbeRetryScope !== getCompanionCacheScope()) {
    cancelSessionProbeRetry();
    return;
  }
  clearSessionProbeRetryTimer();
  void ensureAuthResolved();
}

function attachSessionProbeRetryListeners(): void {
  if (sessionProbeRetryListenersAttached) return;
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', handleSessionProbeRetrySignal);
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', handleSessionProbeRetrySignal);
  }
  sessionProbeRetryListenersAttached = true;
}

function detachSessionProbeRetryListeners(): void {
  if (!sessionProbeRetryListenersAttached) return;
  if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('online', handleSessionProbeRetrySignal);
  }
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('visibilitychange', handleSessionProbeRetrySignal);
  }
  sessionProbeRetryListenersAttached = false;
}

function cancelSessionProbeRetry(): void {
  clearSessionProbeRetryTimer();
  detachSessionProbeRetryListeners();
  sessionProbeRetryScope = null;
  sessionProbeRetryAttempt = 0;
}

/** Schedule one coalesced re-probe for the scope whose probe failed transiently. */
function scheduleSessionProbeRetry(scope: string): void {
  if (sessionProbeRetryScope !== scope) {
    cancelSessionProbeRetry();
    sessionProbeRetryScope = scope;
  }
  attachSessionProbeRetryListeners();
  clearSessionProbeRetryTimer();
  const delayMs = SESSION_PROBE_RETRY_DELAYS_MS[sessionProbeRetryAttempt];
  if (delayMs === undefined) return;
  sessionProbeRetryAttempt += 1;
  sessionProbeRetryTimer = setTimeout(() => {
    sessionProbeRetryTimer = null;
    handleSessionProbeRetrySignal();
  }, delayMs);
}

function clearSessionProbe(abort: boolean): void {
  if (abort) sessionProbeController?.abort();
  sessionProbeController = null;
  sessionProbePromise = null;
  sessionProbeScope = null;
}

onCompanionScopeChange((_previousCompanionId, nextCompanionId) => {
  const nextScope = nextCompanionId ?? 'single-companion';
  if (sessionProbeScope !== nextScope) {
    clearSessionProbe(true);
  }
  cancelSessionProbeRetry();
  authResolved = token.length > 0;
  serverSessionAuthenticated = token.length > 0;
  cancelSessionRefreshRequest();
  clearSessionRefreshSchedule();
});

export function getToken(): string {
  return token;
}

export function isAuthenticated(): boolean {
  return authenticated;
}

export function isAuthResolved(): boolean {
  return authResolved;
}

async function probeServerSession(): Promise<boolean> {
  const companionScope = getCompanionCacheScope();
  const controller = new AbortController();
  sessionProbeController = controller;
  sessionProbeScope = companionScope;
  let transientFailure = false;
  try {
    if (typeof window !== 'undefined' && isFleetOverviewPath(window.location.pathname)) {
      const { readFleetSessionState } = await import('$lib/api/fleet-session');
      const state = await readFleetSessionState(controller.signal);
      throwIfAborted(controller.signal);
      if (companionScope !== getCompanionCacheScope()) return false;
      serverSessionAuthenticated = state === 'signed_in';
      authResolved = true;
      cancelSessionProbeRetry();
      if (serverSessionAuthenticated) void requestServerSessionRefresh();
      return authenticated;
    }
    const { withFleetSessionTransitionLock } = await import('$lib/api/fleet-session');
    const res = await withFleetSessionTransitionLock(async transitionSignal => (
      fetch(scopeGardenDataPath('/api/admin/dashboard'), {
        headers: { Accept: 'application/json' },
        credentials: 'include',
        signal: transitionSignal,
      })
    ), controller.signal);
    throwIfAborted(controller.signal);
    if (companionScope !== getCompanionCacheScope()) return false;
    if (res.ok) {
      serverSessionAuthenticated = true;
      authResolved = true;
      cancelSessionProbeRetry();
      void requestServerSessionRefresh();
    } else if (res.status === 401 || res.status === 403) {
      serverSessionAuthenticated = false;
      authResolved = true;
      cancelSessionProbeRetry();
    } else {
      transientFailure = true;
    }
  } catch (error) {
    if (!isAbortError(error, controller.signal)) {
      transientFailure = true;
      console.warn(
        'Garden admin session probe failed; authentication remains unresolved.',
        error,
      );
    }
  } finally {
    if (sessionProbeController === controller) {
      clearSessionProbe(false);
    }
  }
  // A canceled or scope-switched probe never schedules a retry: only a
  // transient failure for the still-current scope does.
  if (transientFailure && !authResolved && companionScope === getCompanionCacheScope()) {
    scheduleSessionProbeRetry(companionScope);
  }
  return authenticated;
}

export async function ensureAuthResolved(): Promise<boolean> {
  if (authResolved) return authenticated;
  if (token) {
    serverSessionAuthenticated = true;
    authResolved = true;
    return true;
  }
  if (!sessionProbePromise) {
    sessionProbePromise = probeServerSession();
  }
  return sessionProbePromise;
}

export async function activateSessionScopeFromPath(pathname: string): Promise<void> {
  await activateCompanionScopeFromPath(pathname);
  // A client-side Garden -> fleet navigation changes the companion cache
  // scope after the layout effect has already observed the route. Re-probe
  // only after that asynchronous clear so the fleet session and renewal
  // lifecycle cannot remain disabled until a full reload.
  if (isFleetOverviewPath(pathname)) await ensureAuthResolved();
}

export function setToken(t: string) {
  token = t;
  serverSessionAuthenticated = token.length > 0;
  authResolved = true;
  cancelSessionProbeRetry();
  cancelSessionRefreshRequest();
  clearSessionRefreshSchedule();
  clearLegacyPersistentAdminToken();
}

export function clearToken() {
  token = '';
  serverSessionAuthenticated = false;
  authResolved = true;
  stopServerSessionRefresh();
  clearSessionProbe(true);
  cancelSessionProbeRetry();
  clearLegacyPersistentAdminToken();
  clearLegacyScriptReadableAdminTokenCookie();
  clearAdminTokenOperatorDoor();
}
