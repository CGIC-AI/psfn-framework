import { Matrix4, PerspectiveCamera, Raycaster, Vector2, Vector3 } from 'three';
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

describe('photo framing', () => {
  const eyes = new Vector3(figure.x, figure.eyes, figure.z);
  const crown = new Vector3(figure.x, figure.crown, figure.z);
  it.each(['photo', 'scene'] as const)('starts %s at full length and holds the crop while turning', mode => {
    const view = new RoomView(figure, 0.45, mode);
    const { camera, photo } = view;
    expect(feet.clone().project(camera).y).toBeGreaterThan(-0.9);
    expect(crown.clone().project(camera).y).toBeLessThan(0.9);
    expect(tap(view, 0.6, -0.5)).toBe(false);
    const start = eyes.clone().project(camera);
    photo!.move(0.15, 0.1);
    view.turn(-1);
    view.advance(0.1, false);
    const end = eyes.clone().project(camera);
    expect(end.x - start.x).toBeCloseTo(0.3);
    expect(end.y - start.y).toBeCloseTo(-0.2);
    expect(camera.position.x).toBeGreaterThan(figure.x);
    view.resize(1.6);
    expect(eyes.clone().project(camera).distanceTo(end)).toBeLessThan(1e-5);
    view.turn(0);
    expect(camera.position.x).toBeCloseTo(figure.x);
    view.center();
    expect(eyes.clone().project(camera).distanceTo(start)).toBeLessThan(1e-5);
  });

  it('leaves room in the selfie, swaps sides and zooms around a pinch without drifting', () => {
    const { camera, photo } = new RoomView(figure, 0.48, 'selfie');
    const before = eyes.clone().project(camera);
    expect(before.x).toBeGreaterThan(0.35);
    expect(crown.clone().project(camera).y).toBeLessThan(0.95);
    expect(feet.clone().project(camera).y).toBeLessThan(-1);
    photo!.swapSides();
    const swapped = eyes.clone().project(camera);
    expect(swapped.x).toBeCloseTo(-before.x);
    const distance = photo!.distance;
    photo!.move(0, 0, 1.5, (1 + swapped.x) / 2, (1 - swapped.y) / 2);
    expect(photo!.distance).toBeCloseTo(distance / 1.5);
    const now = eyes.clone().project(camera);
    expect(now.x).toBeCloseTo(swapped.x);
    expect(now.y).toBeCloseTo(swapped.y);
  });

  it('keeps a scene anchored when the subject moves or turns', () => {
    const view = new RoomView(figure, 0.5, 'scene');
    const background = view.backdrop!.camera;
    const initial = eyes.clone().project(background);
    view.photo!.move(0.2, 0.25, 1.3);
    view.turn(1);
    expect(eyes.clone().project(background)).toEqual(initial);
    expect(eyes.clone().project(view.camera)).not.toEqual(initial);
    view.resize(1.8);
    expect(background.aspect).toBe(1.8);
    expect(background.position.x).toBe(figure.x);
  });

  it('tracks two fingers, continues dragging after one lifts and releases on exit', () => {
    const { camera, photo } = new RoomView(figure, 0.5, 'photo');
    const canvas = document.createElement('canvas');
    canvas.getBoundingClientRect = () => new DOMRect(15, 20, 400, 800);
    canvas.setPointerCapture = () => {};
    const session = new AbortController();
    photo!.bind(canvas, session.signal);
    const touch = (type: string, pointerId: number, clientX: number) =>
      canvas.dispatchEvent(new PointerEvent(type, { pointerId, clientX, clientY: 300 }));
    const before = photo!.distance;
    touch('pointerdown', 1, 165);
    touch('pointerdown', 2, 265);
    touch('pointermove', 1, 115);
    touch('pointermove', 2, 315);
    expect(photo!.distance).toBeCloseTo(before / 2);
    expect(eyes.clone().project(camera).x).toBeCloseTo(0);
    touch('pointerup', 1, 115);
    touch('pointermove', 2, 355);
    expect(eyes.clone().project(camera).x).toBeCloseTo(0.2);
    session.abort();
    touch('pointermove', 2, 395);
    expect(eyes.clone().project(camera).x).toBeCloseTo(0.2);
  });
});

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

describe('tracked floor', () => {
  const anchor = [0, -0.8, -2.2];
  const projected = new PerspectiveCamera(63, 0.5, 0.04, 50);
  // An off-centre principal point exposes accidentally rebuilding a generic projection.
  projected.projectionMatrix.elements[8] = -0.13;
  projected.projectionMatrix.elements[9] = 0.07;
  const sample = (x: number, floor = anchor, placement = 1) => ({
    id: 42, placement, floor, camera: new Matrix4().makeTranslation(x, 0.3, 0.2).toArray(),
    projection: projected.projectionMatrix.toArray(),
  });
  const projectWorld = (xyz: number[], x = 0) =>
    new Vector3().fromArray(xyz).sub(new Vector3(x, 0.3, 0.2)).applyMatrix4(projected.projectionMatrix);

  it.each(['live', 'photo'] as const)('keeps a life-size %s model on the measured plane as the camera moves', mode => {
    const view = new RoomView(figure, 0.5, mode, true);
    expect(view.frameId).toBeUndefined();
    expect(view.photo).toBeUndefined();
    view.track(sample(0));
    expect(view.frameId).toBe(42);
    const head = new Vector3(figure.x, figure.crown, figure.z);
    expect(head.project(view.camera).distanceTo(projectWorld([0, -0.8 + figure.crown - figure.floor, -2.2]))).toBeLessThan(1e-6);
    for (const x of [0, 0.3, -0.6]) {
      view.track(sample(x));
      view.advance(0.1, false);
      expect(feet.clone().project(view.camera).distanceTo(projectWorld(anchor, x))).toBeLessThan(1e-6);
    }
    view.turn(1);
    view.advance(0, true);
    expect(feet.clone().project(view.camera).distanceTo(projectWorld(anchor, -0.6))).toBeLessThan(1e-6);
    view.resize(1.4);
    expect(view.camera.projectionMatrix.toArray()).toEqual(sample(0).projection);
    expect(tap(view, 0.4, -0.7)).toBe(false);
    view.track(undefined);
    expect(view.frameId).toBeUndefined();
  });

  it('applies a new measured anchor once and keeps refinements from restarting a walk', () => {
    const view = new RoomView(figure, 0.5, 'live', true);
    view.track(sample(0));
    const hit = [0.8, -0.8, -2.2];
    view.track(sample(0, hit, 2));
    expect(feet.clone().project(view.camera).distanceTo(projectWorld(anchor))).toBeLessThan(1e-6);
    const refined = [0.83, -0.81, -2.25];
    let steps = 0;
    for (let i = 0; i < 120; i++) {
      view.track(sample(0, refined, 2));
      if (view.advance(1 / 60, false)) steps++;
    }
    expect(steps).toBeGreaterThan(20);
    expect(feet.clone().project(view.camera).distanceTo(projectWorld(refined))).toBeLessThan(1e-6);
    view.center();
    expect(view.frameId).toBeUndefined();
    view.track(sample(0, anchor, 3));
    expect(feet.clone().project(view.camera).distanceTo(projectWorld(anchor))).toBeLessThan(1e-6);
  });
});
