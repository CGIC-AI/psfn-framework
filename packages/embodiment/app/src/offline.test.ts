import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Offline } from './offline.js';

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

/** A worker that a browser is installing. */
function coming() {
  const worker = Object.assign(new EventTarget(), { state: 'installing' });
  return { worker: worker as unknown as ServiceWorker, become: (state: ServiceWorkerState): void => { worker.state = state; worker.dispatchEvent(new Event('statechange')); } };
}
const NOBODY = { installing: null, waiting: null, active: null, onupdatefound: null };
const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

it('is ready once every file is there, and tries again by itself after one was missing', async () => {
  const [first, second] = [coming(), coming()];
  const register = vi.fn().mockResolvedValueOnce({ ...NOBODY, installing: first.worker }).mockResolvedValueOnce({ ...NOBODY, installing: second.worker });
  const offline = new Offline(register);
  offline.begin();
  await settle();
  expect(offline.state).toBe('preparing');
  first.become('redundant');
  await settle();
  expect(offline.state).toBe('failed');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(register).toHaveBeenCalledTimes(2);
  second.become('installed');
  await settle();
  expect(offline.state).toBe('ready');
});

it('does not wait for its turn when the network is back', async () => {
  const register = vi.fn().mockRejectedValueOnce(new TypeError('offline')).mockResolvedValue({ ...NOBODY, active: coming().worker });
  const offline = new Offline(register);
  offline.begin();
  await settle();
  expect(offline.state).toBe('failed');
  dispatchEvent(new Event('online'));
  await settle();
  expect(offline.state).toBe('ready');
});

it('goes on with the version it has while a newer one waits or cannot be fetched', async () => {
  const [active, next, lost] = [coming(), coming(), coming()];
  next.become('installed');
  const waiting = new Offline(() => Promise.resolve({ ...NOBODY, waiting: next.worker, active: active.worker }));
  const failing = new Offline(() => Promise.resolve({ ...NOBODY, installing: lost.worker, active: active.worker }));
  waiting.begin();
  failing.begin();
  await settle();
  lost.become('redundant');
  await settle();
  expect([waiting.state, failing.state]).toEqual(['newer', 'ready']);
});

it('notices a newer version that the browser finds only after it has answered', async () => {
  const next = coming();
  const registration = { ...NOBODY, active: coming().worker, onupdatefound: null as (() => void) | null, installing: null as ServiceWorker | null, waiting: null as ServiceWorker | null };
  const offline = new Offline(() => Promise.resolve(registration));
  offline.begin();
  await settle();
  expect(offline.state).toBe('ready');
  registration.installing = next.worker;
  registration.onupdatefound!();
  Object.assign(registration, { installing: null, waiting: next.worker });
  next.become('installed');
  await settle();
  expect(offline.state).toBe('newer');
});
