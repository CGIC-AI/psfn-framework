import { Quaternion, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { Hold } from './hold.js';
import type { Pose } from './host.js';

const turned = (axis: readonly [number, number, number], angle: number): Quaternion => new Quaternion().setFromAxisAngle(new Vector3(...axis).normalize(), angle);
const hand = (): Pose => ({ position: new Vector3(0.4, 1.1, 0.9), rotation: turned([1, 2, 0.5], 0.9) });
const wrist = (): Pose => ({ position: new Vector3(0.31, 1.02, 0.84), rotation: turned([0, 1, 1], -1.3) });
const close = (one: Pose, other: Pose): void => {
  expect(one.position.distanceTo(other.position)).toBeLessThan(1e-9);
  expect(one.rotation.angleTo(other.rotation)).toBeLessThan(1e-6);
};

describe('what a hand holds', () => {
  it('stays where it is when it is taken, however the hand is turned', () => {
    close(new Hold(hand(), wrist()).follow(hand()), wrist());
  });

  it('goes along with the hand and turns around it', () => {
    const now = hand();
    const hold = new Hold(hand(), wrist());
    now.position.x += 0.2;
    expect(hold.follow(now).position.x).toBeCloseTo(wrist().position.x + 0.2);
    const quarter = turned([0, 1, 0], Math.PI / 2);
    const spun: Pose = { position: hand().position, rotation: quarter.clone().multiply(hand().rotation) };
    const offset = wrist().position.sub(hand().position).applyQuaternion(quarter);
    close(hold.follow(spun), { position: offset.add(hand().position), rotation: quarter.clone().multiply(wrist().rotation) });
  });

  it('stays in the room when the person is put somewhere else', () => {
    const hold = new Hold(hand(), wrist());
    const elsewhere: Pose = { position: new Vector3(-3, 1, 2), rotation: turned([0, 1, 0], 2) };
    hold.rebase(elsewhere);
    close(hold.follow(elsewhere), wrist());
  });

  it('slides along the ray, and neither into the hand nor out of the room', () => {
    const aim: Pose = { position: new Vector3(), rotation: new Quaternion() };
    const hold = new Hold(aim, { position: new Vector3(0.1, 0, -1), rotation: new Quaternion() });
    hold.deepen(0.5);
    expect(hold.follow(aim).position.toArray()).toEqual([0.1, 0, -1.5]);
    hold.deepen(50);
    expect(hold.follow(aim).position.z).toBeCloseTo(-2.5);
    hold.deepen(-50);
    expect(hold.follow(aim).position.z).toBeCloseTo(-0.15);
  });
});
