import { Vector3 } from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import type { Figure } from './framing.js';
import { View } from './view.js';

const figure: Figure = { x: 0, z: 0, floor: 0, hips: 0.9, eyes: 1.45, crown: 1.65, halfWidth: 0.25 };
const canvas = document.createElement('canvas');
const views: View[] = [];

function viewOf(kind: 'portrait' | 'full'): View {
  const view = new View(canvas);
  views.push(view);
  view.setView(kind, { top: 0, bottom: 0 });
  view.show(figure);
  view.resize(1);
  return view;
}

/** Runs the camera for some seconds while her head is away from where it is when she stands. */
function watch(view: View, headMoved: Vector3, seconds = 3): Vector3 {
  const before = view.camera.position.clone();
  for (let time = 0; time < seconds; time += 1 / 60) view.advance(1 / 60, headMoved);
  return view.camera.position.clone().sub(before);
}

afterEach(() => { for (const view of views.splice(0)) view.dispose(); });

describe('View', () => {
  it('keeps her head in a portrait when she bends down, and comes back up with her', () => {
    const view = viewOf('portrait');

    const down = watch(view, new Vector3(0.1, -0.5, 0.2));
    expect(down.y).toBeCloseTo(-0.45, 1);
    expect(watch(view, new Vector3()).add(down).length()).toBeLessThan(0.01);
  });

  it('holds still while she only breathes and sways', () => {
    expect(watch(viewOf('portrait'), new Vector3(0.02, -0.03, 0.01)).length()).toBeLessThan(0.001);
  });

  it('does not run after her while the whole figure is in the picture', () => {
    expect(watch(viewOf('full'), new Vector3(0.1, -0.5, 0.2)).length()).toBeLessThan(0.001);
  });

  it('stays with her while the person looks at her from another side', () => {
    const view = viewOf('portrait');
    watch(view, new Vector3(0, -0.5, 0));
    const low = view.camera.position.y;
    canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    watch(view, new Vector3(0, -0.5, 0));

    expect(view.camera.position.x).toBeGreaterThan(0.2);
    expect(view.camera.position.y).toBeCloseTo(low, 2);
  });
});
