import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const update = vi.fn(async () => undefined);
const register = vi.fn(async () => ({ update }));

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('__PSFN_COMPANION_UI_SW_UPDATE_INTERVAL_MS__', 3_600_000);
  vi.stubGlobal('caches', { has: async () => false });
  vi.stubGlobal('navigator', { onLine: true, serviceWorker: { controller: null, addEventListener: vi.fn(), register } });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  register.mockClear();
  update.mockClear();
});

it('installs once the page has its session, and again after an installation that failed', async () => {
  const { registerCompanionServiceWorker } = await import('./service-worker-updates.js');
  let settle: () => void = () => undefined;
  registerCompanionServiceWorker(new Promise<void>((resolve) => { settle = resolve; }));
  window.dispatchEvent(new Event('load'));
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  expect(register).not.toHaveBeenCalled();

  // The browser forgets a worker that did not install, and has nothing left to update.
  update.mockRejectedValueOnce(new TypeError('Not found'));
  settle();
  await vi.waitFor(() => { expect(console.error).toHaveBeenCalledOnce(); });
  expect(register).toHaveBeenCalledOnce();

  await new Promise((resolve) => { setTimeout(resolve); });
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => { expect(update).toHaveBeenCalledTimes(2); });
  expect(register).toHaveBeenCalledTimes(2);
});
