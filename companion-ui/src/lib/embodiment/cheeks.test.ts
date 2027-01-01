import { expect, it } from 'vitest';
import type { Mesh } from 'three';
import type { EmbodimentExpression } from '../../../../src/shared/contracts/embodiment-action.js';
import { BLUSHING, Flush, markCheeks } from './cheeks.js';
import { loadModel } from './load-model.js';
import { companionModel, FACE } from './model-fixture.js';

const NOTHING = { blush: null, eyes: null };
function after(seconds: number, moods: Partial<Record<EmbodimentExpression, number>>, wish: Parameters<Flush['advance']>[2] = NOTHING, flush = new Flush()): Flush {
  for (let time = 0; time < seconds; time += 1 / 60) flush.advance(1 / 60, new Map(Object.entries(moods) as [EmbodimentExpression, number][]), wish);
  return flush;
}

it('brings blood to her cheeks with some feelings, faster than it goes', () => {
  expect(after(3, { joy: 1 }).blush).toBe(0);
  const shy = after(1, { embarrassment: 1 });
  expect(shy.blush).toBeGreaterThan(0.8);
  expect(after(1, {}, NOTHING, shy).blush).toBeGreaterThan(0.4);
  expect(after(3, { love: 0.6 }).blush).toBeLessThan(0.3);
});

it('does what she wants, and never less than what she feels', () => {
  expect(after(4, {}, { blush: 'light', eyes: 'half' })).toMatchObject({ blush: expect.closeTo(0.5, 1), lids: expect.closeTo(0.5, 2), moving: false });
  expect(after(4, { embarrassment: 1 }, { blush: 'light', eyes: null }).blush).toBeGreaterThan(0.95);
  expect(after(1, {}, { blush: null, eyes: 'closed' }).lids).toBeGreaterThan(0.98);
  expect(after(1, { relief: 1, desire: 1 }).lids).toBeLessThanOrEqual(0.4);
});

it('marks the points on her cheeks, as much on the left as on the right, and nothing but her face', async () => {
  const { vrm } = await loadModel(companionModel(), new AbortController().signal);
  vrm!.scene.updateMatrixWorld(true);
  markCheeks(vrm!);
  const { geometry } = vrm!.scene.getObjectByName('face') as Mesh;
  const [low, cheeks, brows] = [FACE.mouth, FACE.lids, FACE.brows].map(row => row.map(vertex => geometry.attributes[BLUSHING]!.getX(vertex)));
  expect(cheeks![0]).toBeCloseTo(cheeks![1]!, 5);
  expect(cheeks![0]).toBeGreaterThan(Math.max(...low!, ...brows!) * 2);
  expect((vrm!.scene.getObjectByName('hand') as Mesh).geometry.attributes[BLUSHING]).toBeUndefined();
});
