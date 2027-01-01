import { expect, it } from 'vitest';
import { Quaternion, Ray, Vector3 } from 'three';
import { Turning } from './pose-turning.js';

const EYE = new Vector3(0, 1, 3);
const CENTRE = new Vector3(0, 1, 0);
const through = (x: number, y: number, z: number): Ray => new Ray(EYE.clone(), new Vector3(x, y, z).sub(EYE).normalize());
const turned = (turning: Turning, ray: Ray): Vector3 => new Vector3(1, 0, 0).applyQuaternion(turning.turned(ray, new Quaternion()));

it('follows a ring round that faces the camera, from wherever it was taken', () => {
  const axis = new Vector3(0, 0, 1);
  const turning = new Turning(through(0.1, 1, 0), CENTRE, axis, new Vector3(0.1, 1, 0));
  expect(turning.turned(through(0.1, 1, 0), new Quaternion()).angleTo(new Quaternion())).toBeLessThan(1e-7);
  // Further out it is the same turn.
  expect(turned(turning, through(0, 1.3, 0)).distanceTo(new Vector3(0, 1, 0))).toBeLessThan(1e-9);
  expect(turned(turning, through(-0.2, 1, 0)).distanceTo(new Vector3(-1, 0, 0))).toBeLessThan(1e-9);
});

it('pulls a ring along that is seen from its edge: its near side goes with the finger', () => {
  const turning = new Turning(through(0, 1, 0.1), CENTRE, new Vector3(0, 1, 0), new Vector3(0, 1, 0.1));
  const near = new Vector3(0, 0, 1).applyQuaternion(turning.turned(through(0.05, 1, 0.1), new Quaternion()));
  expect(near.x).toBeCloseTo(Math.sin(0.5), 6);
  expect(near.z).toBeCloseTo(Math.cos(0.5), 6);
});

it('keeps its last turn when the ray misses', () => {
  const turning = new Turning(through(0.1, 1, 0), CENTRE, new Vector3(0, 0, 1), new Vector3(0.1, 1, 0));
  const before = turned(turning, through(0, 1.1, 0));
  expect(turned(turning, new Ray(EYE.clone(), new Vector3(0, 0, 1))).distanceTo(before)).toBeLessThan(1e-9);
});
