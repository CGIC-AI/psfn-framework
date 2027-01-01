import { describe, expect, it } from 'vitest';
import { Ray, Vector3 } from 'three';
import { Drag } from './drag.js';

const EYE = new Vector3(0, 1, 3);
const through = (x: number, y: number, z: number): Ray => new Ray(EYE.clone(), new Vector3(x, y, z).sub(EYE).normalize());
const AHEAD = new Vector3(0, 0, -1);

describe('Drag', () => {
  it('moves nothing when it takes hold beside the middle', () => {
    const drag = new Drag(through(0.32, 1.19, 0.5), new Vector3(0.3, 1.2, 0.5), AHEAD);
    expect(drag.moved(through(0.32, 1.19, 0.5), new Vector3()).length()).toBeLessThan(1e-9);
  });

  it('follows the ray on a plane that stays where it was, also when the camera does not', () => {
    const drag = new Drag(through(0.3, 1.2, 0.5), new Vector3(0.3, 1.2, 0.5), AHEAD);
    expect(drag.moved(through(0.5, 1.5, 0.5), new Vector3()).distanceTo(new Vector3(0.2, 0.3, 0))).toBeLessThan(1e-9);
    const aside = new Vector3(1, 1, 3);
    const ray = new Ray(aside, new Vector3(0.5, 1.5, 0.5).sub(aside).normalize());
    expect(drag.moved(ray, new Vector3()).distanceTo(new Vector3(0.2, 0.3, 0))).toBeLessThan(1e-9);
  });

  it('goes deeper and comes closer, within reason', () => {
    const drag = new Drag(through(0, 1, 0.5), new Vector3(0, 1, 0.5), AHEAD);
    drag.deepen(1.2);
    expect(drag.moved(through(0, 1, 0.5), new Vector3()).distanceTo(new Vector3(0, 0, -0.5))).toBeLessThan(1e-9);
    drag.deepen(1e-9);
    expect(drag.moved(through(0, 1, 0.5), new Vector3()).z).toBeCloseTo(1.5, 9);
  });

  it('keeps its last place when the ray turns away', () => {
    const drag = new Drag(through(0, 1, 0.5), new Vector3(0, 1, 0.5), AHEAD);
    drag.moved(through(0.2, 1, 0.5), new Vector3());
    expect(drag.moved(new Ray(EYE.clone(), new Vector3(0, 0, 1)), new Vector3()).x).toBeCloseTo(0.2, 9);
  });
});
