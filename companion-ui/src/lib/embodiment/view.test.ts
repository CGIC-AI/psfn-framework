import { Vector3 } from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import type { Figure, StageShot } from './framing.js';
import { View } from './view.js';

const figure: Figure = { x: 0, z: 0, floor: 0, knees: 0.47, hips: 0.9, shoulders: 1.28, eyes: 1.45, crown: 1.65, halfWidth: 0.25 };
const canvas = document.createElement('canvas');
const views: View[] = [];

function viewOf(shot: StageShot): View {
  const view = new View(canvas);
  views.push(view);
  view.setShot(shot, { top: 0, bottom: 0 });
  view.show(figure);
  view.resize(1);
  return view;
}

/** Runs the camera for some seconds while her head is away from where it is when she stands. */
function watch(view: View, headMoved: Vector3, seconds = 3, hands: Vector3[] | null = null): Vector3 {
  const before = view.camera.position.clone();
  for (let time = 0; time < seconds; time += 1 / 60) {
    view.advance(1 / 60, headMoved, hands);
    view.camera.updateMatrixWorld();
  }
  return view.camera.position.clone().sub(before);
}

afterEach(() => { for (const view of views.splice(0)) view.dispose(); });

describe('View', () => {
  it('keeps her head in a close shot when she bends down, and comes back up with her', () => {
    const view = viewOf('bust');

    const down = watch(view, new Vector3(0.1, -0.5, 0.2));
    expect(down.y).toBeCloseTo(-0.45, 1);
    expect(watch(view, new Vector3()).add(down).length()).toBeLessThan(0.01);
  });

  it('holds still while she only breathes and sways', () => {
    expect(watch(viewOf('bust'), new Vector3(0.02, -0.03, 0.01)).length()).toBeLessThan(0.001);
  });

  it('does not run after her while the whole figure is in the picture', () => {
    expect(watch(viewOf('full'), new Vector3(0.1, -0.5, 0.2)).length()).toBeLessThan(0.001);
  });

  it.each([
    ['beside her in a close shot', 'bust', new Vector3(-0.5, 1.5, 0.1)],
    ['above her in a close shot', 'bust', new Vector3(0.2, 1.95, 0)],
    ['above her in a full shot', 'full', new Vector3(0.2, 1.95, 0)],
  ] as const)('makes room for a hand she lifts %s, and closes in again', (_, shot, hand) => {
    const view = viewOf(shot);
    const reach = (): number => {
      const { x, y } = hand.clone().project(view.camera);
      return Math.max(Math.abs(x), Math.abs(y));
    };
    watch(view, new Vector3(), 0.1);
    expect(reach()).toBeGreaterThan(1);
    watch(view, new Vector3(), 0.2, [hand]);
    expect(reach()).toBeGreaterThan(1);
    watch(view, new Vector3(), 2, [hand]);
    expect(reach()).toBeLessThan(0.97);
    // Opening and closing once is calm; following every turn of the hand would not be.
    const { zoom } = view.camera;
    watch(view, new Vector3(), 1, []);
    expect(view.camera.zoom).toBeCloseTo(zoom, 1);
    expect(view.camera.zoom).toBeLessThanOrEqual(zoom);
    watch(view, new Vector3());
    expect(view.camera.zoom).toBeCloseTo(1, 2);
  });

  it('keeps its picture for a hand that is already in it', () => {
    const view = viewOf('bust');
    watch(view, new Vector3(), 1, [new Vector3(0.1, 1.4, 0.1)]);
    expect(view.camera.zoom).toBe(1);
    expect(view.advance(1 / 60, new Vector3(), null)).toBe(false);
  });

  it('glides from one shot to the next and knows which one the person sees', () => {
    const view = viewOf('face');
    expect(view.visible).toBe('face');
    const close = view.camera.position.z;
    view.setShot('knees', { top: 0, bottom: 0 });
    // What she is told holds for the picture that is about to be there.
    expect(view.visible).toBe('knees');
    watch(view, new Vector3(), 0.2);
    expect(view.camera.position.z).toBeGreaterThan(close);
    const halfway = view.camera.position.z;
    watch(view, new Vector3(), 2);
    expect(view.camera.position.z).toBeGreaterThan(halfway);

    for (let step = 0; step < 12; step += 1) canvas.dispatchEvent(new KeyboardEvent('keydown', { key: '-' }));
    watch(view, new Vector3());
    expect(view.visible).toBe('full');
    view.reset();
    watch(view, new Vector3());
    expect(view.visible).toBe('knees');
  });

  it('frames her head and shoulders during typing and restores the hand-adjusted orbit', () => {
    const view = viewOf('full');
    const portrait = 390 / 844;
    view.resize(portrait);
    view.setShot('full', { top: 0.09, bottom: 0.18 });
    for (const key of ['ArrowLeft', 'ArrowUp', '+', '+']) canvas.dispatchEvent(new KeyboardEvent('keydown', { key }));
    watch(view, new Vector3());
    const before = view.camera.position.clone();
    const angle = view.camera.quaternion.clone();
    for (const height of [500, 330, 382]) {
      view.resize(390 / height, 'above');
      view.setShot('full', { top: 0.2, bottom: 0.4 });
      watch(view, new Vector3());
      for (const y of [figure.crown, figure.shoulders]) {
        const point = new Vector3(0, y, 0).project(view.camera);
        expect(point.y).toBeGreaterThan(0);
        expect(point.y).toBeLessThan(1);
      }
    }
    view.resize(667 / 156, 'beside');
    watch(view, new Vector3());
    const head = new Vector3(0, figure.eyes, 0).project(view.camera);
    expect(head.x).toBeLessThan(-0.2);
    expect(head.x).toBeGreaterThan(-1);
    view.resize(portrait);
    watch(view, new Vector3());
    expect(before.distanceTo(view.camera.position)).toBeLessThan(0.001);
    expect(angle.angleTo(view.camera.quaternion)).toBeLessThan(0.001);
    expect(view.camera.view?.enabled).toBeFalsy();
  });

  it('stays with her while the person looks at her from another side', () => {
    const view = viewOf('bust');
    watch(view, new Vector3(0, -0.5, 0));
    const low = view.camera.position.y;
    canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    watch(view, new Vector3(0, -0.5, 0));

    expect(view.camera.position.x).toBeGreaterThan(0.2);
    expect(view.camera.position.y).toBeCloseTo(low, 2);
  });
});
