import { isProgram } from './own-window.js';

/** How far the app is with working without a network. */
export type OfflineState = 'unsupported' | 'preparing' | 'ready' | 'failed' | 'newer';

/** When it is tried again after a failure, in milliseconds. The last one counts for all that follow. */
const AGAIN = [10_000, 60_000, 600_000];

type Registration = Pick<ServiceWorkerRegistration, 'installing' | 'waiting' | 'active' | 'onupdatefound'>;
type Registrar = () => Promise<Registration>;

/** Ends when the worker has all of its files, and fails when the browser has given it up. */
function installed(worker: ServiceWorker): Promise<void> {
  return new Promise((done, failed) => {
    const look = (): void => {
      if (worker.state === 'activated' || worker.state === 'installed') done();
      else if (worker.state === 'redundant') failed(new Error('A file of the app could not be fetched.'));
      else return;
      worker.removeEventListener('statechange', look);
    };
    worker.addEventListener('statechange', look);
    look();
  });
}

/**
 * Sees to it that the app works without a network. A browser drops a worker that misses a single file and never begins
 * again by itself before the next visit, so this tries until it has worked, and says meanwhile how far it is.
 */
export class Offline {
  state: OfflineState = 'unsupported';
  private coming: ServiceWorker | null = null;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly register: Registrar | null) {}
  begin(): void {
    if (!this.register) return;
    addEventListener('online', () => { if (this.state === 'failed') void this.prepare(); });
    void this.prepare();
  }

  private async prepare(): Promise<void> {
    clearTimeout(this.timer);
    this.state = 'preparing';
    try {
      const found = await this.register!();
      // A browser looks for a newer version on its own, and often only after it has answered.
      found.onupdatefound = () => { if (found.installing !== this.coming) void this.follow(found); };
      await this.follow(found);
    } catch (error) { this.again(error, 'failed'); }
  }

  private async follow(found: Registration): Promise<void> {
    this.coming = found.installing ?? found.waiting;
    try {
      if (this.coming) await installed(this.coming);
      this.failures = 0;
      // The first version takes over at once, and a later one when no page needs the one before any more.
      this.state = found.waiting && found.active ? 'newer' : 'ready';
    } catch (error) {
      // The version from before goes on working.
      this.again(error, found.active ? 'ready' : 'failed');
    }
  }

  private again(error: unknown, state: OfflineState): void {
    console.warn('The app could not be made ready for the time without a network. It is tried again.', error);
    this.state = state;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.prepare(); }, AGAIN[Math.min(this.failures, AGAIN.length - 1)]);
    this.failures += 1;
  }
}

/** Only the built app has a worker. While it is being developed, old files would be in the way. */
export const offline = new Offline(!isProgram && import.meta.env.PROD && 'serviceWorker' in navigator ? () => navigator.serviceWorker.register('./service-worker.js', { updateViaCache: 'none' }) : null);
// The desktop program brings all of its files, and a worker would keep old ones after an update.
if (isProgram) offline.state = 'ready';
