import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFullScreen } from './full-screen.js';

type Installation = NonNullable<Parameters<typeof createFullScreen>[0]>;
type Device = Partial<ReturnType<Installation['getSnapshot']>>;

let view: HTMLElement;
let made: ReturnType<typeof createFullScreen>[] = [];

/** As on a page that has just been loaded. */
function open(device: Device = {}) {
  const fullScreen = createFullScreen({ getSnapshot: () => ({ state: 'manual', platform: 'other', detail: null, ...device }) });
  made.push(fullScreen);
  return fullScreen;
}

/** Real full screen as a browser offers it: under its own names, or on an older iPad under those of WebKit. */
function browserWithFullScreen(names: 'standard' | 'webkit' = 'standard', request: () => Promise<void> = async () => undefined) {
  const root = document.documentElement;
  const [enabled, element, take, give, change] = names === 'standard'
    ? ['fullscreenEnabled', 'fullscreenElement', 'requestFullscreen', 'exitFullscreen', 'fullscreenchange'] as const
    : ['webkitFullscreenEnabled', 'webkitFullscreenElement', 'webkitRequestFullscreen', 'webkitExitFullscreen', 'webkitfullscreenchange'] as const;
  let filled: Element | null = null;
  const set = (next: Element | null): void => {
    filled = next;
    root.dispatchEvent(new Event(change, { bubbles: true }));
  };
  const asked = vi.fn(async () => { await request(); set(root); });
  const given = vi.fn(async () => { set(null); });
  Object.defineProperty(document, enabled, { configurable: true, value: true });
  Object.defineProperty(document, element, { configurable: true, get: () => filled });
  Object.defineProperty(document, give, { configurable: true, value: given });
  Object.defineProperty(root, take, { configurable: true, value: asked });
  cleanups.push(() => {
    for (const name of [enabled, element, give]) Reflect.deleteProperty(document, name);
    Reflect.deleteProperty(root, take);
  });
  return { asked, given, filled: () => filled !== null, leaveByItself: () => { set(null); } };
}

const cleanups: (() => void)[] = [];
const shown = () => view.dataset.fullScreen;
const send = (target: EventTarget, type: string, init: EventInit = {}) => {
  const event = new Event(type, { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};
const key = (target: EventTarget, name: string) => {
  const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};
const control = (): HTMLButtonElement => view.querySelector('button')!;
const picture = (): HTMLElement => view.querySelector('canvas')!;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  document.head.innerHTML = '<meta name="viewport" content="width=device-width, initial-scale=1">';
  document.body.innerHTML = '<nav><a href="#">Elsewhere</a></nav><section><canvas></canvas><button>Talk</button><input></section>';
  view = document.querySelector('section')!;
});
afterEach(() => {
  for (const fullScreen of made) fullScreen.leave();
  made = [];
  for (const clean of cleanups.splice(0)) clean();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the full view', () => {
  it('fills the window, and the same button leads back', () => {
    const fullScreen = open();
    const seen: boolean[] = [];
    const stop = fullScreen.subscribe(({ on }) => { seen.push(on); });
    fullScreen.toggle(view);
    expect(shown()).toBe('on');
    expect(fullScreen.getSnapshot().on).toBe(true);
    fullScreen.toggle(view);
    expect(shown()).toBeUndefined();
    expect(seen).toEqual([false, true, false]);
    stop();
    fullScreen.toggle(view);
    expect(seen).toHaveLength(3);
  });

  it('is left with Escape, unless a menu or a text field in it wants the key for itself', () => {
    const fullScreen = open();
    fullScreen.toggle(view);
    const busy = (event: Event) => { event.preventDefault(); };
    control().addEventListener('keydown', busy);
    key(control(), 'Escape');
    expect(shown()).toBe('on');
    control().removeEventListener('keydown', busy);
    // Whatever else the page does with the key must not happen as well.
    expect(key(control(), 'Escape').defaultPrevented).toBe(true);
    expect(shown()).toBeUndefined();
    expect(key(control(), 'Escape').defaultPrevented).toBe(false);
  });

  it('does not hide what gets the focus', () => {
    const fullScreen = open();
    fullScreen.toggle(view);
    send(control(), 'focusin');
    expect(shown()).toBe('on');
    send(document.querySelector('nav a')!, 'focusin');
    expect(shown()).toBeUndefined();
  });

  it('reaches under the notch of a phone only for as long as it is open', () => {
    const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]')!;
    const fullScreen = open();
    fullScreen.toggle(view);
    expect(viewport.content).toBe('width=device-width, initial-scale=1, viewport-fit=cover');
    fullScreen.leave();
    expect(viewport.content).toBe('width=device-width, initial-scale=1');
  });

  it('takes what the keyboard of a phone leaves of the window', () => {
    vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(844);
    const visible = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
    vi.stubGlobal('visualViewport', visible);
    const fullScreen = open();
    fullScreen.toggle(view);
    const place = () => [view.style.getPropertyValue('--shown-top'), view.style.getPropertyValue('--shown-height'), 'covered' in view.dataset];
    const become = (next: Partial<typeof visible>) => { Object.assign(visible, next); send(visible, 'resize'); };
    expect(place()).toEqual(['', '', false]);
    become({ height: 508, offsetTop: 90 });
    expect(place()).toEqual(['90px', '508px', true]);
    // The bars of the browser come and go too, and somebody may look closer. The style sheet follows the first.
    become({ height: 790, offsetTop: 0 });
    expect(place()).toEqual(['', '', false]);
    become({ height: 422, scale: 2 });
    expect(place()).toEqual(['', '', false]);
    become({ height: 508, scale: 1 });
    fullScreen.leave();
    expect(place()).toEqual(['', '', false]);
  });
});

describe('Live AR', () => {
  it('lets a placed avatar receive the first floor tap after the controls fade', () => {
    const fullScreen = open({ platform: 'ios' });
    const place = vi.fn();
    picture().addEventListener('pointerdown', place);
    view.dataset.floor = 'placed';
    fullScreen.forCamera(view, vi.fn());
    vi.advanceTimersByTime(4_000);
    expect(shown()).toBe('quiet');
    send(picture(), 'pointerdown');
    expect(shown()).toBe('on');
    expect(place).toHaveBeenCalledOnce();

    const menu = document.createElement('details');
    menu.className = 'room-menu';
    menu.open = true;
    view.append(menu);
    send(picture(), 'pointerdown');
    expect(menu.open).toBe(false);
    expect(place).toHaveBeenCalledOnce();
  });

  it('lets a drag start in one touch even when the photo controls have faded', () => {
    const fullScreen = open({ platform: 'ios' });
    const drag = vi.fn();
    picture().setAttribute('data-photo-frame', '');
    picture().addEventListener('pointerdown', drag);
    fullScreen.forCamera(view, vi.fn());
    vi.advanceTimersByTime(4_000);
    expect(shown()).toBe('quiet');
    send(picture(), 'pointerdown');
    expect(shown()).toBe('on');
    expect(drag).toHaveBeenCalledOnce();
  });

  it('fills the window only while the camera is open and does not request native full screen', () => {
    const browser = browserWithFullScreen();
    const fullScreen = open();
    const close = vi.fn();
    const restore = fullScreen.forCamera(view, close);
    expect(shown()).toBe('on');
    expect(browser.asked).not.toHaveBeenCalled();
    expect('liveRoom' in view.dataset).toBe(true);
    restore();
    expect(shown()).toBeUndefined();
    expect('liveRoom' in view.dataset).toBe(false);
    expect(close).not.toHaveBeenCalled();
  });

  it('leaves an existing full view intact and uses Escape on the camera first', () => {
    const fullScreen = open({ platform: 'ios' });
    const close = vi.fn();
    fullScreen.toggle(view);
    const restore = fullScreen.forCamera(view, close);
    key(picture(), 'Escape');
    expect(close).toHaveBeenCalledOnce();
    restore();
    expect(shown()).toBe('on');
    key(picture(), 'Escape');
    expect(shown()).toBeUndefined();
    expect(close).toHaveBeenCalledOnce();
  });

  it('keeps quiet through speech and photos, then consumes only the tap that wakes the controls', () => {
    const fullScreen = open({ platform: 'ios' });
    const walk = vi.fn();
    const close = vi.fn();
    picture().addEventListener('pointerdown', walk);
    control().className = 'room-shutter';
    fullScreen.forCamera(view, close);
    expect(fullScreen.getSnapshot().hint).toBe(false);
    vi.advanceTimersByTime(4_000);
    fullScreen.wake();
    send(control(), 'pointerdown');
    send(control(), 'focusin');
    expect(shown()).toBe('quiet');
    send(picture(), 'pointerdown');
    expect(shown()).toBe('on');
    expect(walk).not.toHaveBeenCalled();
    send(picture(), 'pointerdown');
    expect(walk).toHaveBeenCalledOnce();
    fullScreen.leave();
    expect(close).toHaveBeenCalledOnce();
  });
});

describe('the controls over her', () => {
  const WAKING: [string, (fullScreen: ReturnType<typeof open>) => void][] = [
    ['a touch', () => { send(picture(), 'pointerdown'); }],
    ['a key', () => { key(document.body, 'Shift'); }],
    ['a focus', () => { send(control(), 'focusin'); }],
    ['a choice from a list', () => { send(control(), 'change'); }],
    ['a new message', (fullScreen) => { fullScreen.wake(); }],
  ];

  it.each(WAKING)('fade when nobody does anything, and come back with %s', (_name, wake) => {
    const fullScreen = open();
    fullScreen.toggle(view);
    vi.advanceTimersByTime(3_000);
    wake(fullScreen);
    vi.advanceTimersByTime(3_000);
    expect(shown()).toBe('on');
    vi.advanceTimersByTime(1_000);
    expect(shown()).toBe('quiet');
    wake(fullScreen);
    expect(shown()).toBe('on');
    vi.advanceTimersByTime(4_000);
    expect(shown()).toBe('quiet');
  });

  it('do not come back when she speaks after somebody has left the view', () => {
    const fullScreen = open();
    fullScreen.wake();
    fullScreen.toggle(view);
    fullScreen.leave();
    fullScreen.wake();
    vi.advanceTimersByTime(4_000);
    expect(shown()).toBeUndefined();
  });

  it('are not pressed by the touch that brings them back', () => {
    const pressed = vi.fn();
    control().addEventListener('click', pressed);
    const fullScreen = open();
    fullScreen.toggle(view);
    // One touch, as a browser tells of it. The control is there again by the time of the click.
    const touch = (first: Element, then: Element) => { send(first, 'pointerdown'); send(then, 'mousedown'); send(then, 'click'); };
    vi.advanceTimersByTime(4_000);
    touch(picture(), control());
    expect(pressed).not.toHaveBeenCalled();
    touch(control(), control());
    expect(pressed).toHaveBeenCalledTimes(1);
    // The style sheet lets nobody touch what has faded, as the browser suite shows. So this one is in use and in sight.
    vi.advanceTimersByTime(4_000);
    touch(control(), control());
    expect(pressed).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(4_000);
    send(picture(), 'pointerdown');
    key(control(), 'Enter');
    send(control(), 'click');
    expect(pressed).toHaveBeenCalledTimes(3);
  });

  it('stay where somebody works with the keys, which is not wherever the focus was left by a touch', () => {
    const fullScreen = open();
    const atKeys = () => 'keys' in view.dataset;
    fullScreen.toggle(view);
    expect(atKeys()).toBe(false);
    key(control(), 'Tab');
    expect(atKeys()).toBe(true);
    send(control(), 'pointerdown');
    expect(atKeys()).toBe(false);
    key(control(), 'Tab');
    fullScreen.leave();
    expect(atKeys()).toBe(false);
  });
});

describe('real full screen', () => {
  it.each(['standard', 'webkit'] as const)('is taken and given back where the browser has it (%s names)', async (names) => {
    const browser = browserWithFullScreen(names);
    const fullScreen = open();
    fullScreen.toggle(view);
    expect(shown()).toBe('on');
    await vi.advanceTimersByTimeAsync(0);
    expect(browser.filled()).toBe(true);
    expect(shown()).toBe('on');
    fullScreen.toggle(view);
    expect(browser.given).toHaveBeenCalledTimes(1);
    expect(browser.filled()).toBe(false);
    expect(shown()).toBeUndefined();
  });

  it.each(['standard', 'webkit'] as const)('takes the view along when the browser leaves it by itself (%s names)', async (names) => {
    const browser = browserWithFullScreen(names);
    const fullScreen = open();
    fullScreen.toggle(view);
    await vi.advanceTimersByTimeAsync(0);
    browser.leaveByItself();
    expect(shown()).toBeUndefined();
    expect(fullScreen.getSnapshot().on).toBe(false);
    expect(browser.given).not.toHaveBeenCalled();
  });

  it('may be refused, and the view in the page stays', async () => {
    const browser = browserWithFullScreen('standard', async () => { throw new TypeError('Permissions check failed'); });
    const fullScreen = open();
    fullScreen.toggle(view);
    await vi.advanceTimersByTimeAsync(0);
    expect(browser.asked).toHaveBeenCalledTimes(1);
    expect(shown()).toBe('on');
    fullScreen.toggle(view);
    expect(shown()).toBeUndefined();
  });

  it.each([[2, false], [3, true]])('follows the last of %i taps that came before the browser was ready', async (taps, stays) => {
    const waiting: (() => void)[] = [];
    const browser = browserWithFullScreen('standard', () => new Promise((resolve) => { waiting.push(resolve); }));
    const fullScreen = open();
    for (let tap = 0; tap < taps; tap += 1) fullScreen.toggle(view);
    for (const ready of waiting) ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(browser.filled()).toBe(stays);
    expect(shown()).toBe(stays ? 'on' : undefined);
  });

  it('is not asked for where the browser says that a page may not have it', () => {
    const browser = browserWithFullScreen();
    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: false });
    open().toggle(view);
    expect(browser.asked).not.toHaveBeenCalled();
    expect(shown()).toBe('on');
  });
});

describe('the way to lose the bars of an iPhone’s browser', () => {
  const iPhone: Device = { platform: 'ios' };
  const told = (device: Device) => {
    const fullScreen = open(device);
    fullScreen.toggle(view);
    const { hint } = fullScreen.getSnapshot();
    fullScreen.leave();
    return hint;
  };

  it('is told once, until somebody has read it', () => {
    const fullScreen = open(iPhone);
    fullScreen.toggle(view);
    vi.advanceTimersByTime(60_000);
    expect(fullScreen.getSnapshot()).toEqual({ on: true, hint: true });
    fullScreen.dismissHint();
    expect(fullScreen.getSnapshot()).toEqual({ on: true, hint: false });
    fullScreen.leave();
    expect(told(iPhone)).toBe(false);
  });

  it('goes with the view', () => {
    expect(told(iPhone)).toBe(true);
    expect(made[0]!.getSnapshot()).toEqual({ on: false, hint: false });
  });

  it('is not told in an installed app, on other devices, or where real full screen works', () => {
    expect(told({ ...iPhone, state: 'installed' })).toBe(false);
    expect(told({ platform: 'other' })).toBe(false);
    browserWithFullScreen('webkit');
    expect(told(iPhone)).toBe(false);
  });

  it('is told each time in a browser that keeps nothing', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('denied', 'SecurityError'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('denied', 'SecurityError'); });
    expect(told(iPhone)).toBe(true);
  });
});
