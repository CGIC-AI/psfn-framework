import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Color, Vector3, type BufferGeometry, type LineSegments } from 'three';
import { expect, it } from 'vitest';
import { SAMPLE, Workshop } from '../objects/figure-fixture.js';
import { PERSON } from '../reach/posing.js';
import { DebugView } from './index.js';

interface Line { readonly from: Vector3; readonly to: Vector3; readonly color: string }
/** What is drawn under this name, line by line. */
function linesOf(view: DebugView, name: string): Line[] {
  const { geometry } = view.group.getObjectByName(name) as LineSegments<BufferGeometry>;
  const [places, colors] = [geometry.getAttribute('position'), geometry.getAttribute('color')];
  const at = (index: number): Vector3 => new Vector3().fromBufferAttribute(places, index);
  return Array.from({ length: (places ? geometry.drawRange.count : 0) / 2 }, (_, line) => ({ from: at(line * 2), to: at(line * 2 + 1), color: new Color().fromBufferAttribute(colors, line * 2).getHexString() }));
}

it('draws the shapes, what an arm met on its way, and what is missing to where it shall be', async () => {
  const shop = await Workshop.open(name => readFileSync(resolve(import.meta.dirname, SAMPLE, name)));
  const { objects, companion } = shop;
  const view = new DebugView();
  const look = (): void => { view.update({ things: objects.seen(), parts: companion.posing!.parts.values() }); };
  look();
  const empty = linesOf(view, 'goals').length;
  expect(linesOf(view, 'sweeps')).toEqual([]);
  // The desk is 76 cm high and reaches from 1.4 m to 2 m.
  const top = linesOf(view, 'shapes').filter(({ from, to }) => [from, to].every(({ x, y }) => Math.abs(y - 0.76) < 1e-3 && x > 1.39 && x < 2.01));
  expect(top.length).toBeGreaterThanOrEqual(4);
  const goal = new Vector3(1.5, 0.95, 0.15);
  const lead = (): void => { companion.posing!.reach('rightHand', goal, { owner: PERSON }); shop.run(1); look(); };
  lead();
  goal.y = 0.6;
  lead();
  // Away from the desk: up.
  expect(linesOf(view, 'sweeps').some(({ from, to }) => to.clone().sub(from).normalize().y > 0.99 && from.y > 0.75)).toBe(true);
  const gap = linesOf(view, 'goals').find(({ from, to }) => from.distanceTo(goal) < 1e-3 && to.distanceTo(shop.bone('rightHand')) < 1e-3);
  expect(gap?.from.distanceTo(gap.to)).toBeGreaterThan(0.15);

  // An arm that somebody pushes away while forces move it: both of its poses are there, and the way between them.
  goal.set(1.2, 1.1, 0.35);
  objects.yields('right', true);
  lead();
  const quiet = linesOf(view, 'goals').filter(({ color }) => color === gap!.color).length;
  const wrist = shop.bone('rightHand');
  for (let step = 0; step < 50; step += 1) {
    objects.operate([{ source: 'userRight', place: wrist.clone().add(new Vector3(0, 0.14 - step / 50 * 0.14, 0)), radius: 0.05 }]);
    shop.run(1 / 60);
  }
  look();
  const now = shop.bone('rightHand');
  expect(now.distanceTo(wrist)).toBeGreaterThan(0.02);
  expect(linesOf(view, 'goals').filter(({ color }) => color === gap!.color).length).toBeGreaterThan(quiet);
  expect(linesOf(view, 'goals').some(({ from, to, color }) => color === gap!.color && from.distanceTo(wrist) < 0.01 && to.distanceTo(now) < 0.01)).toBe(true);

  // Nothing of the last picture stays, and nothing is kept in mind when nobody looks.
  objects.operate([]);
  objects.sleep();
  expect(objects.room.sweeps).toBeNull();
  companion.posing!.reach('rightHand', null, { owner: PERSON });
  view.update({ things: null, parts: [] });
  for (const name of ['shapes', 'sweeps', 'goals']) expect(linesOf(view, name)).toEqual([]);
  expect(empty).toBeGreaterThan(0);
  view.dispose();
});
