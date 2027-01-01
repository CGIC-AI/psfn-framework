import { Quaternion, Ray, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { arc } from './stride.js';
import { Seat, Viewpoint } from './viewpoint.js';

const transform = (place: Vector3, turn = new Quaternion()): XRRigidTransform => ({ position: place, orientation: turn }) as unknown as XRRigidTransform;
const around = (angle: number): Quaternion => new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), angle);
const her = { at: new Vector3(1, 0.2, -0.5), yaw: 0.7 };
const anywhere = (): boolean => true;
/** Where the person looks in the room. */
const ahead = (view: Viewpoint, turn: Quaternion): Vector3 => new Vector3(0, 0, -1).applyQuaternion(turn).applyQuaternion(view.rig.quaternion);

describe('where the person stands', () => {
  it('begins in front of her, at true height, and looks at her, wherever the headset has its middle', () => {
    for (const angle of [0, 1, -2.4, Math.PI]) {
      const view = new Viewpoint(null);
      expect(view.follow(transform(new Vector3(0.7, 1.66, -1.1), around(angle)), her, anywhere)).toBe(true);
      expect(view.eye.x).toBeCloseTo(1 + Math.sin(0.7) * 1.6);
      expect(view.eye.y).toBeCloseTo(0.2 + 1.66);
      expect(view.eye.z).toBeCloseTo(-0.5 + Math.cos(0.7) * 1.6);
      const look = ahead(view, around(angle));
      expect(Math.atan2(-look.x, -look.z)).toBeCloseTo(0.7);
      // From then on the head moves only as the person moves it.
      expect(view.follow(transform(new Vector3(0.7, 1.5, -1.1), around(angle + 1)), her, anywhere)).toBe(false);
      expect(view.eye.y).toBeCloseTo(1.7);
    }
  });

  it('looks for a free spot, and keeps the floor level for somebody who looks at their feet', () => {
    const view = new Viewpoint(null);
    const down = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -Math.PI / 2);
    const straight = { at: new Vector3(), yaw: 0 };
    view.follow(transform(new Vector3(0, 1.6, 0), down), straight, (x, z) => z < 1.5 && x === 0);
    expect(view.eye.toArray().map(one => Math.round(one * 1e6) / 1e6)).toEqual([0, 1.6, 1.25]);
    expect(new Vector3(0, 1, 0).applyQuaternion(view.rig.quaternion).y).toBeCloseTo(1);
    expect(Math.cos(view.rig.rotation.y)).toBeCloseTo(1);
  });

  it('turns and travels around the eyes, not around the middle of the headset', () => {
    const view = new Viewpoint(null);
    const at = transform(new Vector3(1.4, 1.6, 0.3), around(0.4));
    view.follow(at, her, anywhere);
    const before = view.eye.clone();
    view.turn(Math.PI / 6);
    view.follow(at, her, anywhere);
    expect(view.eye.distanceTo(before)).toBeLessThan(1e-9);
    view.goTo(-2, 1);
    view.follow(at, her, anywhere);
    expect(view.eye.toArray()).toEqual([expect.closeTo(-2), expect.closeTo(before.y), expect.closeTo(1)]);
  });

  it('gives somebody who sits a floor of their own, and keeps it for the next time', () => {
    const seat = new Seat();
    const at = transform(new Vector3(0, 0.03, 0));
    const view = new Viewpoint(seat);
    view.follow(at, her, anywhere);
    expect(view.eye.y).toBeCloseTo(0.2 + 1.2);
    view.raise(1);
    view.follow(at, her, anywhere);
    expect(view.eye.y).toBeCloseTo(0.2 + 1.25);
    const again = new Viewpoint(seat);
    again.follow(at, her, anywhere);
    expect(again.eye.y).toBeCloseTo(0.2 + 1.25);
  });
});

it('throws an arc that ends on the floor, and none that leads into the sky', () => {
  const from = new Vector3(0, 1.2, 0);
  const { points, lands } = arc(new Ray(from, new Vector3(0, 0, -1)), 0.2);
  // Falls one metre: t = sqrt(2 / g), at 5.5 metres in a second.
  expect(lands!.y).toBeCloseTo(0.2);
  expect(lands!.z).toBeCloseTo(-5.5 * Math.sqrt(2 / 9.81), 1);
  expect(points.at(-1)).toBe(lands);
  expect(points[0]!.toArray()).toEqual(from.toArray());
  expect(arc(new Ray(from, new Vector3(0, 1, 0)), -30).lands).toBeNull();
});
