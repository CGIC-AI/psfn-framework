const updateListeners = new Set<() => void>();
const APP_SCOPE = '/companion-ui/';
const LEGACY_CACHE_NAME = 'psfn-satellite-mobile-chat-app-v1';

declare const __PSFN_COMPANION_UI_SW_UPDATE_INTERVAL_MS__: number;

let registrationStarted = false;
let updateReady = false;

function announceUpdateReady(): void {
  if (updateReady) return;
  updateReady = true;
  for (const listener of updateListeners) listener();
}

export function getServiceWorkerUpdateReady(): boolean {
  return updateReady;
}

export function subscribeToServiceWorkerUpdates(listener: () => void): () => void {
  updateListeners.add(listener);
  return () => {
    updateListeners.delete(listener);
  };
}

async function retireLegacyRootRegistration(): Promise<void> {
  if (!await caches.has(LEGACY_CACHE_NAME)) return;
  const legacyScriptUrl = new URL('/sw.js', window.location.origin).href;
  const legacyScope = new URL('/', window.location.origin).href;
  const registrations = await navigator.serviceWorker.getRegistrations();
  const legacyRegistrations = registrations.filter((registration) => (
    registration.active?.scriptURL === legacyScriptUrl
    && registration.scope === legacyScope
  ));
  for (const registration of legacyRegistrations) {
    if (!await registration.unregister()) {
      throw new Error('Failed to retire the legacy root-scoped companion-ui service worker');
    }
  }
}

/**
 * Installs the worker once `settled` resolves. Opening the page may renew the session, and the files
 * the worker fetches meanwhile would be asked for with the one that has just ended.
 */
export function registerCompanionServiceWorker(settled: Promise<void>): void {
  if (registrationStarted || !('serviceWorker' in navigator)) return;
  registrationStarted = true;

  let hasController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hasController) announceUpdateReady();
    hasController = true;
  });

  let updateInFlight = false;
  const installOrUpdate = (): void => {
    if (updateInFlight || !navigator.onLine) return;
    updateInFlight = true;
    // Registers each time: the browser forgets a worker that could not install.
    void navigator.serviceWorker.register(`${APP_SCOPE}sw.js`, { scope: APP_SCOPE, updateViaCache: 'none' })
      .then(registration => registration.update())
      .catch((error: unknown) => {
        console.error('Failed to install or update the companion-ui service worker', error);
      })
      .finally(() => {
        updateInFlight = false;
      });
  };

  void settled.then(retireLegacyRootRegistration).then(() => {
    window.addEventListener('focus', installOrUpdate);
    window.addEventListener('online', installOrUpdate);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') installOrUpdate();
    });
    window.setInterval(installOrUpdate, __PSFN_COMPANION_UI_SW_UPDATE_INTERVAL_MS__);
    installOrUpdate();
  }).catch((error: unknown) => {
    console.error('Failed to register service worker', error);
  });
}
