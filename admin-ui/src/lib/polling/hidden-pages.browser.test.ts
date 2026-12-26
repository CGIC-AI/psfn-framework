// @vitest-environment jsdom

import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Dashboard from '../../routes/+page.svelte';
import Autonomy from '../../routes/autonomy/LazyPageContent.svelte';
import Accounting from '../components/accounting/AccountingCockpit.svelte';

// Vitest takes the server half of svelte, which can render a page but not run it.
vi.mock('svelte', () => vi.importActual('../../../node_modules/svelte/src/index-client.js'));
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/') } }));

beforeEach(() => { vi.useFakeTimers(); });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  { name: 'dashboard', page: Dashboard, intervalMs: 15_000 },
  { name: 'accounting', page: Accounting, intervalMs: 30_000 },
  { name: 'autonomy', page: Autonomy, intervalMs: 15_000 },
])('$name asks nothing in a hidden tab and once as soon as it is shown', async ({ page, intervalMs }) => {
  const request = vi.fn(async () => new Response('{}', { status: 503 }));
  vi.stubGlobal('fetch', request);
  const requestsWithin = async (ms: number): Promise<number> => {
    request.mockClear();
    await vi.advanceTimersByTimeAsync(ms);
    return request.mock.calls.length;
  };
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  const show = (visible: boolean): void => {
    hidden.mockReturnValue(!visible);
    document.dispatchEvent(new Event('visibilitychange'));
  };

  const mounted = mount(page, { target: document.body });
  expect(await requestsWithin(10 * intervalMs)).toBe(0);
  show(true);
  const oneRound = await requestsWithin(0);
  expect(oneRound).toBeGreaterThan(0);
  expect(await requestsWithin(intervalMs)).toBe(oneRound);

  show(false);
  expect(await requestsWithin(10 * intervalMs)).toBe(0);
  show(true);
  expect(await requestsWithin(0)).toBe(oneRound);

  await unmount(mounted);
  expect(await requestsWithin(intervalMs)).toBe(0);
});
