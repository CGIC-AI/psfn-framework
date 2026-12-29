import { appInstallation } from './app-installation.js';

/** Four corners: outwards to fill the screen, inwards to come back. */
export const FULL_SCREEN_BUTTON = {
  enter: { name: 'Full screen', path: 'M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3' },
  leave: { name: 'Leave full screen', path: 'M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3' },
} as const;
export const HOME_SCREEN_HINT = 'To lose the browser’s bars too, tap Share, then Add to Home Screen.';

/** Kept once somebody has been told that on this device. */
const TOLD_KEY = 'companion-ui.home-screen-hint';
const QUIET_AFTER_MS = 4_000;
/** The bars of a phone's browser cover less of a page than this, its keyboard more. */
const KEYBOARD_PX = 120;

// The iOS keyboard pans the visual viewport without resizing the layout viewport.
export function fitKeyboard(target: HTMLElement, signal: AbortSignal): void {
  const visible = window.visualViewport;
  if (!visible) return;
  target.dataset.fitKeyboard = '';
  const fit = (): void => {
    const keyboard = !signal.aborted && visible.scale < 1.01 && document.documentElement.clientHeight - visible.height > KEYBOARD_PX;
    target.toggleAttribute('data-covered', keyboard);
    target.style.setProperty('--shown-top', keyboard ? `${visible.offsetTop}px` : '');
    target.style.setProperty('--shown-height', keyboard ? `${visible.height}px` : '');
  };
  for (const type of ['resize', 'scroll']) visible.addEventListener(type, fit, { signal });
  window.addEventListener('resize', fit, { signal });
  signal.addEventListener('abort', () => { delete target.dataset.fitKeyboard; fit(); });
  fit();
}

interface FullScreenState {
  readonly on: boolean;
  /** Tell how to lose the browser's bars, because the page itself cannot take them away. */
  readonly hint: boolean;
}

/** An older iPad has real full screen only under WebKit's own names. Safari on an iPhone has it only for videos. */
interface WebKitDocument extends Document {
  readonly webkitFullscreenEnabled?: boolean;
  readonly webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?(): void;
}
interface WebKitElement extends HTMLElement { webkitRequestFullscreen?(): void }

const page = (): WebKitDocument => document;
const canFill = (): boolean => page().fullscreenEnabled ?? page().webkitFullscreenEnabled ?? false;
const isFilled = (): boolean => Boolean(page().fullscreenElement ?? page().webkitFullscreenElement);

function giveScreenBack(): void {
  if (!isFilled()) return;
  if (page().exitFullscreen) page().exitFullscreen().catch(() => undefined);
  else page().webkitExitFullscreen?.();
}

/**
 * One view that fills the window, over the rest of the page, and the whole screen where the browser gives it.
 * Style sheets read `data-full-screen` on the view: `on`, or `quiet` while nobody does anything. It also has `data-keys`
 * while the last thing somebody used was a key, and `data-covered` while the keyboard of a phone lies over the page.
 */
export function createFullScreen(installation: Pick<typeof appInstallation, 'getSnapshot'> = appInstallation) {
  let state: FullScreenState = { on: false, hint: false };
  let view: HTMLElement | null = null;
  let closeCamera: (() => void) | undefined;
  let life = new AbortController();
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<(state: FullScreenState) => void>();

  function update(next: FullScreenState): void {
    state = next;
    for (const listener of listeners) listener(state);
  }

  /** Brings the controls back. They fade again when nothing happens for a while. */
  function wake(): void {
    if (!view) return;
    const target = view;
    const { dataset } = target;
    clearTimeout(quietTimer);
    if (dataset.fullScreen !== 'on') dataset.fullScreen = 'on';
    quietTimer = setTimeout(() => {
      if (closeCamera && !('keys' in dataset)) {
        const settings = target.querySelector<HTMLDetailsElement>('details.room-settings[open]');
        if (settings) settings.open = false;
      }
      dataset.fullScreen = 'quiet';
    }, QUIET_AFTER_MS);
  }

  async function fillScreen(): Promise<void> {
    const root: WebKitElement = document.documentElement;
    try {
      await (root.requestFullscreen ? root.requestFullscreen() : root.webkitRequestFullscreen?.());
    } catch {
      return; // Refused. The view fills the page already, and that will do.
    }
    if (!view) giveScreenBack();
  }

  function needsHint(): boolean {
    const { platform, state: installed } = installation.getSnapshot();
    if (canFill() || platform !== 'ios' || installed === 'installed') return false;
    try {
      if (localStorage.getItem(TOLD_KEY) !== null) return false;
      localStorage.setItem(TOLD_KEY, 'yes');
    } catch {
      // A browser that keeps nothing gets the hint each time.
    }
    return true;
  }

  function enter(target: HTMLElement, windowOnly = false): void {
    view = target;
    life = new AbortController();
    const { signal } = life;
    const first = { signal, capture: true };
    const root = document.documentElement;

    // What has faded lets a touch through to her. It is back before the browser makes a click of that touch,
    // and nobody has aimed at it.
    let waking = false;
    document.addEventListener('pointerdown', event => {
      const touched = event.target as Element;
      const menu = closeCamera && target.querySelector<HTMLDetailsElement>('details.room-menu[open]');
      const dismiss = menu && !menu.contains(touched);
      if (dismiss) menu.open = false;
      waking = (target.dataset.fullScreen === 'quiet' || Boolean(dismiss)) &&
        !touched.closest('a, button, input, select, textarea, summary');
      delete target.dataset.keys;
      if (!closeCamera || !touched.closest('.room-shutter')) wake();
      // A photo drag or a tap on the tracked scene works on the first touch.
      // Closing a menu never places her. The overlay still needs a wake tap.
      if (waking && closeCamera && (dismiss || !touched.matches('[data-photo-frame], [data-floor="placed"] canvas'))) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, first);
    for (const type of ['mousedown', 'click']) {
      document.addEventListener(type, (event) => {
        if (!waking) return;
        event.preventDefault();
        event.stopPropagation();
      }, first);
    }
    for (const type of ['pointermove', 'change']) document.addEventListener(type, wake, first);
    // Whoever reaches the page behind the view with the keyboard has to see it.
    document.addEventListener('focusin', ({ target: focused }) => {
      if (!target.contains(focused as Node)) leave();
      else if (!closeCamera || !(focused as Element).closest('.room-shutter')) wake();
    }, first);
    document.addEventListener('keydown', () => {
      waking = false;
      target.dataset.keys = '';
      wake();
    }, first);
    // After whatever in the view has a use for the key, and before the page around it.
    root.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      const menu = closeCamera && target.querySelector<HTMLDetailsElement>('details.room-menu[open]');
      if (menu) menu.open = false;
      else if (closeCamera) closeCamera();
      else leave();
    }, { signal });

    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    const content = meta?.content ?? '';
    if (meta && !content.includes('viewport-fit')) {
      meta.content = `${content}, viewport-fit=cover`;
      signal.addEventListener('abort', () => { meta.content = content; });
    }

    if (!target.hasAttribute('data-fit-keyboard')) fitKeyboard(target, signal);

    for (const type of ['fullscreenchange', 'webkitfullscreenchange']) {
      document.addEventListener(type, () => { if (!isFilled()) leave(); }, { signal });
    }
    wake();
    update({ on: true, hint: !windowOnly && needsHint() });
    if (!windowOnly && canFill()) void fillScreen();
  }

  function leave(): void {
    if (!view) return;
    clearTimeout(quietTimer);
    const stop = closeCamera;
    closeCamera = undefined;
    delete view.dataset.liveRoom;
    delete view.dataset.fullScreen;
    delete view.dataset.keys;
    view = null;
    life.abort();
    giveScreenBack();
    update({ on: false, hint: false });
    stop?.();
  }

  return {
    getSnapshot: () => state,
    /** Tells the listener at once and after every change, as a Svelte store does. */
    subscribe(listener: (state: FullScreenState) => void) {
      listeners.add(listener);
      listener(state);
      return () => { listeners.delete(listener); };
    },
    toggle(target: HTMLElement): void { if (view) leave(); else enter(target); },
    /** The camera fills the window without asking for native full screen. Restore the previous view on exit. */
    forCamera(target: HTMLElement, close: () => void): () => void {
      const alreadyFull = view === target;
      if (!alreadyFull) enter(target, true);
      target.dataset.liveRoom = '';
      closeCamera = close;
      wake();
      return () => {
        if (closeCamera !== close) return;
        closeCamera = undefined;
        delete target.dataset.liveRoom;
        if (alreadyFull) wake(); else leave();
      };
    },
    leave,
    // Subtitles stay readable without waking all the camera controls on each word.
    wake(): void { if (!closeCamera) wake(); },
    dismissHint(): void { update({ ...state, hint: false }); },
  };
}

export const fullScreen = createFullScreen();
