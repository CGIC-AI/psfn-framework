import { Raycaster, Vector2, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { phoneRotation, RoomView } from './room-view.js';

const figure = { x: 3, z: -1, floor: 0.2, knees: 0.6, hips: 1, shoulders: 1.5, eyes: 1.7, crown: 1.9, halfWidth: 0.25 };
const feet = new Vector3(figure.x, figure.floor, figure.z);

function tap(view: RoomView, x: number, y: number): boolean {
  const caster = new Raycaster();
  caster.setFromCamera(new Vector2(x, y), view.camera);
  return view.walkTo(caster.ray);
}

function orientation(alpha: number | null, beta: number | null = 90, gamma = 0, angle = 0) {
  return phoneRotation({ alpha, beta, gamma } as DeviceOrientationEvent, angle);
}

describe('live camera placement', () => {
  it('turns before stepping, walks to the tapped floor point and turns back to face the phone', () => {
    const view = new RoomView(figure, 0.5);
    const { camera } = view;
    const start = feet.clone().project(camera);
    const before = camera.quaternion.clone();
    expect(tap(view, 0.7, -0.7)).toBe(true);
    expect(view.advance(1 / 60, false)).toBeUndefined();
    expect(before.angleTo(camera.quaternion)).toBeGreaterThan(0);
    expect(start.distanceTo(feet.clone().project(camera))).toBeLessThan(1e-6);

    let progress = 0;
    for (let frame = 0; frame < 180; frame += 1) {
      const stride = view.advance(1 / 60, false);
      if (!stride) continue;
      expect(stride.steps).toBeGreaterThan(progress);
      expect(stride.weight).toBeGreaterThanOrEqual(0);
      expect(stride.weight).toBeLessThanOrEqual(1);
      progress = stride.steps;
    }
    expect(progress).toBeGreaterThan(1);
    expect(view.advance(1 / 60, false)).toBeUndefined();
    const arrived = feet.clone().project(camera);
    expect(arrived.x).toBeCloseTo(0.7);
    expect(arrived.y).toBeCloseTo(-0.7);
    expect(camera.position.x).toBeCloseTo(figure.x);
    expect(camera.position.z).toBeGreaterThan(figure.z);
  });

  it('retargets during a turn and places her immediately for reduced motion', () => {
    const view = new RoomView(figure, 0.5);
    expect(tap(view, 0.6, -0.5)).toBe(true);
    view.advance(0.1, false);
    expect(tap(view, -0.4, -0.8)).toBe(true);
    expect(view.advance(1 / 60, true)).toBeUndefined();
    const arrival = feet.clone().project(view.camera);
    expect(arrival.x).toBeCloseTo(-0.4);
    expect(arrival.y).toBeCloseTo(-0.8);
    expect(view.advance(0.1, false)).toBeUndefined();
    expect(tap(view, arrival.x, arrival.y)).toBe(false);
  });

  it('adds repeated turns in place, holds the pose, and faces the phone again at the same spot', () => {
    const view = new RoomView(figure, 0.5);
    expect(tap(view, -0.6, -0.75)).toBe(true);
    view.advance(0, true);
    const spot = feet.clone().project(view.camera);
    const facing = () => Math.atan2(figure.x - view.camera.position.x, view.camera.position.z - figure.z);
    for (let press = 0; press < 3; press += 1) {
      view.turn(1);
      view.advance(1 / 60, false);
    }
    expect(facing()).toBeGreaterThan(0);
    expect(facing()).toBeLessThan(Math.PI / 2);
    for (let i = 0; i < 20; i += 1) expect(view.advance(0.1, false)).toBeUndefined();
    expect(facing()).toBeCloseTo(Math.PI / 2);
    view.turn(-1);
    view.advance(0, true);
    expect(facing()).toBeCloseTo(Math.PI / 3);
    view.turn(0);
    for (let i = 0; i < 5; i += 1) view.advance(0.1, false);
    expect(facing()).toBeCloseTo(0);
    expect(feet.clone().project(view.camera).distanceTo(spot)).toBeLessThan(1e-6);
  });

  it('stops mid-walk when asked to turn without sliding on to the old destination', () => {
    const view = new RoomView(figure, 0.5);
    expect(tap(view, 0.7, -0.7)).toBe(true);
    view.advance(0.1, false);
    view.advance(0.1, false);
    expect(view.advance(0.1, false)).toBeDefined();
    const stop = feet.clone().project(view.camera);
    view.turn(-1);
    for (let i = 0; i < 20; i += 1) expect(view.advance(0.1, false)).toBeUndefined();
    expect(feet.clone().project(view.camera).distanceTo(stop)).toBeLessThan(1e-6);
  });

  it('rejects the sky and the distant horizon without changing the destination', () => {
    const view = new RoomView(figure, 0.5);
    expect(tap(view, 0.3, -0.6)).toBe(true);
    expect(tap(view, 0, 0.95)).toBe(false);
    expect(tap(view, 0, 0.45)).toBe(false);
    view.advance(0, true);
    expect(feet.clone().project(view.camera).x).toBeCloseTo(0.3);
  });

  it('calibrates to the initial heading, follows changes, and recenters after a walk or screen rotation', () => {
    const view = new RoomView(figure, 0.5);
    const before = view.camera.quaternion.clone();
    view.follow(orientation(350)!);
    view.advance(0, false);
    expect(before.angleTo(view.camera.quaternion)).toBeCloseTo(0);
    view.follow(orientation(10)!);
    view.advance(0, false);
    expect(before.angleTo(view.camera.quaternion)).toBeCloseTo(20 * Math.PI / 180);
    expect(tap(view, 0.5, -0.7)).toBe(true);
    view.advance(0, true);
    expect(feet.clone().project(view.camera).x).toBeCloseTo(0.5);
    view.center();
    view.follow(orientation(90)!);
    view.advance(0, false);
    expect(before.angleTo(view.camera.quaternion)).toBeCloseTo(0);
    expect(feet.clone().project(view.camera).x).toBeCloseTo(0);
    view.resize(2);
    expect(view.camera.aspect).toBe(2);
    expect(feet.clone().project(view.camera).y).toBeGreaterThan(-1);
    expect(feet.clone().setY(figure.crown).project(view.camera).y).toBeLessThan(1);
  });

  it('compensates for a landscape screen and ignores unusable sensor samples', () => {
    const upright = orientation(null)!;
    expect(upright.angleTo(orientation(90, 0, -90, 90)!)).toBeCloseTo(0);
    expect(orientation(0, null)).toBeNull();
    expect(orientation(NaN)).toBeNull();
  });
});
