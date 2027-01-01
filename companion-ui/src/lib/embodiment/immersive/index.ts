import type { Immersive, Unsubscribe } from '../editing/types.js';
import type { ImmersiveHost } from './host.js';
import { Visit, type Comfort, type Offer } from './visit.js';
import { Seat } from './viewpoint.js';

export { HeadsetPace } from '../headset-pace.js';
export { createGrabbing } from './grabbing.js';
export { createArranging, createCarrying } from './things.js';
export type { Grabbing, ImmersiveHost, RoomThings } from './host.js';

export interface ImmersiveOptions {
  /** What stands at the top of the panel. */
  readonly title?: string;
  readonly comfort?: Comfort;
}

/** What a browser means when it says no. Everything else is told as it is. */
const REASONS: Readonly<Record<string, string>> = {
  NotAllowedError: 'The headset was not allowed to open the room. Press the button again and allow it.',
  SecurityError: 'The headset can only be opened from a press of a button, on a page that is allowed to use it.',
  NotSupportedError: 'No headset is ready. Connect it and try again.',
  InvalidStateError: 'Another room is already open in the headset. Close it and try again.',
};
const UNBOUND = 'The picture could not be connected to the headset. Try again.';
const CUT_SHORT = 'The headset was closed before the room was there.';
const STUCK = 'Use the headset itself to leave the room.';

const reasonOf = (error: unknown): string => (error instanceof DOMException && REASONS[error.name]) || 'The headset could not be opened. Check it and try again.';

/** A room around the person. Load this before the button is shown: a browser opens a headset only from the press itself. */
export function createImmersive(host: ImmersiveHost, { title = 'Room', comfort = 'fade' }: ImmersiveOptions = {}): Immersive & { dispose: () => Promise<void> } {
  const { renderer } = host;
  const seat = new Seat();
  const listeners = new Set<() => void>();
  let offer: Offer = { controls: [], caption: '' };
  /** From the press until the headset is free again. `active` is only the time in which the person is in the room. */
  let busy = false;
  let active = false;
  let away = false;
  /** Somebody left before the headset had answered. */
  let abandoned = false;
  let session: XRSession | null = null;
  let visit: Visit | null = null;
  /** Settled once the newest session is over and everything is as before. */
  let over: Promise<void> = Promise.resolve();
  let disposed = false;

  function report(now: boolean, covered = false): void {
    if (now === active && covered === away) return;
    active = now;
    away = covered;
    for (const listener of [...listeners]) listener();
  }

  /** Resolves when the headset is free again. Rejects when it does not let go. */
  async function leave(): Promise<void> {
    const mine = session;
    if (!mine) return;
    try { await mine.end(); } catch (error) {
      // It is already on its way out. Somebody pressed twice, or the headset was quicker.
      if (!(error instanceof DOMException && error.name === 'InvalidStateError')) throw new Error(STUCK, { cause: error });
    }
    await over;
  }

  /** Binds the canvas to a session. Everything in here is undone when the session ends, whoever ends it. */
  async function open(mine: XRSession): Promise<void> {
    let ended = false;
    mine.addEventListener('end', () => { ended = true; }, { once: true });
    const floor = await mine.requestReferenceSpace('local-floor').then(() => true, () => false);
    if (ended || abandoned) throw new Error(CUT_SHORT);
    const { xr } = renderer;
    let broken: { readonly error: unknown } | null = null;
    xr.enabled = true;
    xr.setReferenceSpaceType(floor ? 'local-floor' : 'local');
    const { scale, foveation } = host.detail();
    xr.setFramebufferScaleFactor(scale);
    host.presenting(true);
    const binding = xr.setSession(mine);
    const restored = new Promise<void>((resolve) => {
      // three.js has put its own listener before this one, so the canvas already has its size back.
      mine.addEventListener('end', () => {
        visit?.dispose();
        visit = null;
        xr.setAnimationLoop(null);
        // Without this three.js goes on with an empty loop of its own.
        renderer.setAnimationLoop(null);
        xr.enabled = false;
        // Somebody else may open a session next, such as the camera view.
        xr.setFramebufferScaleFactor(1);
        host.presenting(false);
        resolve();
      }, { once: true });
    });
    over = restored.then(async () => {
      await binding.catch(() => undefined);
      // A session that ended while three.js was still binding it is taken for a running one.
      xr.isPresenting = false;
      session = null;
      busy = false;
      report(false);
      if (broken) host.failed(broken.error);
    });
    await binding;
    if (ended || abandoned) throw new Error(CUT_SHORT);
    xr.setFoveation(foveation);
    const now = visit = new Visit(host, mine, { title, comfort, seat: floor ? null : seat, offer: () => offer, leave: () => { leave().catch(complain); }, covered: (on) => { if (active) report(true, on); } });
    xr.setAnimationLoop((time, frame) => {
      if (broken || visit !== now || mine.visibilityState === 'hidden') return;
      try { now.draw(time, frame); } catch (error) {
        broken = { error };
        // Not before three.js has asked for the next picture, which a session that is over would refuse.
        queueMicrotask(() => { leave().catch(complain); });
      }
    });
  }

  return {
    supported: async () => (await navigator.xr?.isSessionSupported('immersive-vr').catch(() => false)) ?? false,
    get active() { return active; },
    get away() { return away; },
    async enter() {
      const refusal = disposed ? CUT_SHORT : busy ? 'The headset is already being used for this room.' : host.refusal();
      if (refusal !== null) throw new Error(refusal);
      const system = navigator.xr;
      if (!system) throw new Error('This browser cannot open a room in a headset.');
      busy = true;
      abandoned = false;
      try {
        // Nothing may be waited for before this, or the press no longer counts.
        session = await system.requestSession('immersive-vr', { optionalFeatures: ['local-floor'] });
      } catch (error) {
        busy = false;
        throw new Error(reasonOf(error), { cause: error });
      }
      // Somebody may have left, or taken her away, while the headset was still asking.
      const late = abandoned ? CUT_SHORT : host.refusal();
      try {
        if (late !== null) throw new Error(late);
        await open(session);
      } catch (error) {
        const mine = session;
        await mine?.end().catch(() => undefined);
        await over;
        session = null;
        busy = false;
        throw error instanceof Error && [CUT_SHORT, late].includes(error.message) ? error : new Error(UNBOUND, { cause: error });
      }
      report(true, session?.visibilityState !== 'visible');
    },
    exit() { abandoned = true; return leave(); },
    recenter() { visit?.recenter(); },
    setPanel(panel) { offer = panel; },
    onChange(listener): Unsubscribe {
      // One of its own for each call, so that the same function can be given twice.
      const mine = (): void => { listener(); };
      listeners.add(mine);
      return () => { listeners.delete(mine); };
    },
    async dispose() {
      disposed = abandoned = true;
      listeners.clear();
      await leave();
    },
  };
}

function complain(error: unknown): void { console.error('The room in the headset could not be closed.', error); }
