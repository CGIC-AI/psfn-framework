import { Ray, Vector3 } from 'three';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SpatialControl } from '../editing/types.js';
import { DENSITY, inside, lastLines, layOut, shorten, TEXT, WIDE } from './panel-layout.js';
import { Panel } from './panel.js';

const control = (id: string): SpatialControl => ({ id, label: id, press: () => undefined });
const many = (count: number): SpatialControl[] => Array.from({ length: count }, (_, at) => control(`page${at}`));
const ALWAYS = ['@recenter', '@pause', '@exit'].map(control);

describe('the panel', () => {
  beforeEach(() => { vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null); });

  it.each([0, 1, 5, 12, 20])('gives every button of %i a place of its own that is large enough', (count) => {
    const { buttons, title, caption, high } = layOut(many(count), ALWAYS);
    expect(buttons).toHaveLength(count + 3);
    const boxes = [title, ...buttons.map(({ box }) => box), caption];
    for (const [at, box] of boxes.entries()) {
      expect(box.x).toBeGreaterThan(0);
      expect(box.x + box.wide).toBeLessThan(WIDE);
      expect(box.y + box.high).toBeLessThan(high);
      for (const other of boxes.slice(at + 1)) {
        expect(box.x + box.wide < other.x || other.x + other.wide < box.x || box.y + box.high < other.y || other.y + other.high < box.y).toBe(true);
      }
    }
    // As wide and high as a thumb, with letters of more than a degree at one metre.
    for (const { box } of buttons) expect(Math.min(box.wide, box.high) / DENSITY).toBeGreaterThan(0.05);
    expect(TEXT / DENSITY).toBeGreaterThan(Math.tan(Math.PI / 180));
  });

  it('finds what a ray points at, and nothing from behind', () => {
    const panel = new Panel('Room', 1);
    panel.show(many(3), ALWAYS, '');
    const eye = new Vector3(0, 1.6, 0);
    panel.placeBeside(eye, 0);
    panel.root.updateMatrixWorld(true);
    const { buttons, title, high } = layOut(many(3), ALWAYS);
    const at = (x: number, y: number): Vector3 => panel.root.localToWorld(new Vector3((x - WIDE / 2) / DENSITY, (high / 2 - y) / DENSITY, 0));
    const toward = (target: Vector3, from = eye): Ray => new Ray(from.clone(), target.clone().sub(from).normalize());
    for (const { control: { id }, box } of buttons) {
      const middle = at(box.x + box.wide / 2, box.y + box.high / 2);
      const hit = panel.hit(toward(middle))!;
      expect(hit.button?.control.id).toBe(id);
      expect(hit.title).toBe(false);
      expect(hit.distance).toBeCloseTo(middle.distanceTo(eye));
    }
    expect(panel.hit(toward(at(title.x + 10, title.y + 10)))).toMatchObject({ button: null, title: true });
    expect(panel.hit(toward(at(WIDE + 5, 200)))).toBeNull();
    const middle = at(WIDE / 2, high / 2);
    expect(panel.hit(toward(middle, middle.clone().multiplyScalar(2).sub(eye)))).toBeNull();
    // It stands to the right, turned to the person, and not crooked.
    expect(middle.x).toBeGreaterThan(0.3);
    expect(new Vector3(0, 0, 1).applyQuaternion(panel.root.quaternion).angleTo(eye.clone().sub(panel.root.position))).toBeLessThan(1e-6);
    expect(new Vector3(1, 0, 0).applyQuaternion(panel.root.quaternion).y).toBeCloseTo(0);
    panel.dispose();
  });

  it('shows the newest words of a caption, and cuts a label that is too long', () => {
    const measure = (piece: string): number => piece.length;
    expect(lastLines('one two three four five six', 9, 2, measure)).toEqual(['four five', 'six']);
    expect(lastLines('', 9, 2, measure)).toEqual([]);
    expect(shorten('Recenter', 20, measure)).toBe('Recenter');
    expect(shorten('A very long label', 9, measure)).toBe('A very l…');
    expect(inside({ x: 1, y: 1, wide: 2, high: 2 }, [2, 3.1])).toBe(false);
  });
});
