import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PerspectiveCamera, Raycaster, Vector2, Vector3 } from 'three';
import { Companion } from '../companion.js';
import { loadModel } from '../load-model.js';
import { humanoidModel } from '../model-fixture.js';
import { Handling } from './handling.js';
import type { Posing } from './posing.js';
import type { Effector } from './effectors.js';

const [WIDTH, HEIGHT] = [600, 800];
let canvas: HTMLCanvasElement;
let handling: Handling;
let posing: Posing;
let companion: Companion;
const camera = new PerspectiveCamera(26, WIDTH / HEIGHT, 0.05, 40);
camera.position.set(0, 1, 5);
camera.updateMatrixWorld();
const holding = vi.fn();

function run(seconds: number): void {
  for (let time = 0; time < seconds; time += 1 / 60) { handling.lead(); companion.advance(1 / 60, camera.position, false); handling.show(); }
}
/** Where a place is on the canvas. */
function seen(place: Vector3): [number, number] {
  const { x, y } = place.clone().project(camera);
  return [(x + 1) / 2 * WIDTH, (1 - y) / 2 * HEIGHT];
}
const at = (effector: Effector): [number, number] => seen(companion.handle(effector)!);
function send(type: string, [clientX, clientY]: readonly [number, number], { pointerId = 1, pointerType = 'mouse' } = {}): boolean {
  const event = new PointerEvent(type, { clientX, clientY, pointerId, pointerType, bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1 });
  const taken = type === 'pointerdown' && handling.touch(event);
  canvas.dispatchEvent(event);
  return taken;
}
const press = (key: string, shiftKey = false): boolean => canvas.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance'] });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  canvas = document.body.appendChild(document.createElement('canvas'));
  canvas.tabIndex = 0;
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, WIDTH, HEIGHT);
  Object.defineProperty(canvas, 'clientHeight', { value: HEIGHT });
  const model = await loadModel(humanoidModel('1'), new AbortController().signal);
  companion = await Companion.from(model, model.vrm!);
  posing = companion.posing!;
  holding.mockClear();
  handling = new Handling(canvas, {
    subject: () => ({ posing, handle: effector => companion.handle(effector), size: 1 }),
    camera: () => camera, changed: () => undefined, holding,
    cast({ clientX, clientY }) {
      const caster = new Raycaster();
      caster.setFromCamera(new Vector2(clientX / WIDTH * 2 - 1, 1 - clientY / HEIGHT * 2), camera);
      return caster.ray;
    },
  });
  handling.enabled = true;
  run(0.2);
});
afterEach(() => { handling.dispose(); canvas.remove(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('Handling', () => {
  it('leads a hand under the finger and lets go of it with the finger', () => {
    const [x, y] = at('leftHand');
    // A finger is not precise.
    expect(send('pointerdown', [x + 15, y + 12])).toBe(true);
    expect(holding).toHaveBeenLastCalledWith(true);
    const goal = [x + 45, y - 138] as const;
    send('pointermove', goal);
    run(0.5);
    const [nowX, nowY] = at('leftHand');
    expect(Math.hypot(nowX + 15 - goal[0], nowY + 12 - goal[1])).toBeLessThan(2);
    send('pointerup', goal);
    expect(holding).toHaveBeenLastCalledWith(false);
    run(0.3);
    expect(posing.active).toBe(false);
  });

  it('leaves everything beside the handles to her and to the camera, and does nothing once it is off', () => {
    expect(send('pointerdown', [20, 20])).toBe(false);
    expect(press('ArrowLeft')).toBe(true);
    handling.enabled = false;
    expect(send('pointerdown', at('leftHand'))).toBe(false);
    expect(press('Tab')).toBe(true);
    expect(handling.handles.group.visible).toBe(false);
  });

  it.each(['pointerup', 'Escape', 'pointercancel', 'lostpointercapture', 'blur'])('gives a pinned hand back to its pin on %s', (way) => {
    posing.pin('leftHand', true);
    run(0.1);
    const pinned = posing.place('leftHand');
    const [x, y] = at('leftHand');
    send('pointerdown', [x, y]);
    send('pointermove', [x + 20, y - 150]);
    run(0.4);
    expect(posing.place('leftHand').distanceTo(pinned)).toBeGreaterThan(0.1);
    if (way === 'Escape') press('Escape'); else if (way === 'blur') window.dispatchEvent(new Event('blur')); else send(way, [x + 20, y - 150]);
    run(0.6);
    expect(handling.holding).toBe(false);
    expect(posing.place('leftHand').distanceTo(pinned)).toBeLessThan(0.005);
  });

  it('pins with two taps or the key P, and frees the same way', () => {
    const tap = (): void => { send('pointerdown', at('rightHand')); send('pointerup', at('rightHand')); };
    tap();
    expect(posing.pinned('rightHand')).toBe(false);
    vi.advanceTimersByTime(150);
    tap();
    expect(posing.pinned('rightHand')).toBe(true);
    // Two slow taps are two single ones.
    vi.advanceTimersByTime(1000); tap(); vi.advanceTimersByTime(1000); tap();
    expect(posing.pinned('rightHand')).toBe(true);
    send('pointerdown', at('rightHand'));
    press('p');
    expect(posing.pinned('rightHand')).toBe(false);
  });

  it('pulls nearer with a second finger that moves away, and serves two handles at once', () => {
    const touch = { pointerType: 'touch' };
    const hand = at('leftHand');
    send('pointerdown', hand, touch);
    run(0.1);
    const { z } = posing.place('leftHand');
    expect(send('pointerdown', [500, 700], { ...touch, pointerId: 2 })).toBe(true);
    send('pointermove', [560, 790], { ...touch, pointerId: 2 });
    run(0.5);
    expect(posing.place('leftHand').z).toBeGreaterThan(z + 0.05);
    send('pointerup', [520, 730], { ...touch, pointerId: 2 });
    expect(send('pointerdown', at('rightHand'), { ...touch, pointerId: 3 })).toBe(true);
    run(0.1);
    expect(posing.held.map(({ effector }) => effector).sort()).toEqual(['leftHand', 'rightHand']);
    handling.stop();
    run(0.3);
    expect(posing.active).toBe(false);
  });

  it('goes through the handles with Tab, moves one with the arrows, and leaves the page its keys', () => {
    expect(press('Tab')).toBe(false);
    const before = posing.place('leftHand');
    press('ArrowUp', true);
    press('PageDown', true);
    run(0.5);
    expect(posing.place('leftHand').sub(before).distanceTo(new Vector3(0, 0.08, 0.08))).toBeLessThan(0.015);
    press('Escape');
    run(0.3);
    expect(posing.active).toBe(false);
    for (let handle = 1; handle < 6; handle += 1) expect(press('Tab')).toBe(false);
    expect(press('Tab')).toBe(true);
    expect(press('ArrowUp')).toBe(true);
  });
});
