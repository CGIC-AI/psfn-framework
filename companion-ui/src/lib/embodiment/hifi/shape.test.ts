import { BufferGeometry, SphereGeometry } from 'three';
import { describe, expect, it } from 'vitest';
import { curvature, eyeAxes, measureShape } from './shape.js';

const ball = (radius: number): SphereGeometry => new SphereGeometry(radius, 24, 16);
const numbers = (geometry: BufferGeometry, name: string): ArrayLike<number> => geometry.getAttribute(name).array;

describe('curvature', () => {
  it.each([0.01, 0.08])('is one divided by the radius on a ball of %d m, at its seam too', (radius) => {
    const geometry = ball(radius);
    const bend = curvature(numbers(geometry, 'position'), numbers(geometry, 'normal'), geometry.index!.array);
    for (const value of bend) expect(value * radius).toBeCloseTo(1, 1);
  });

  it('is nothing in a hollow', () => {
    const geometry = ball(0.05);
    const inwards = Float32Array.from(numbers(geometry, 'normal'), value => -value);
    expect(Math.max(...curvature(numbers(geometry, 'position'), inwards, geometry.index!.array))).toBe(0);
  });
});

describe('eyeAxes', () => {
  it('finds for each of two shells where it looks', () => {
    // Half a ball each: one opens to the side, one to the front.
    const shell = new SphereGeometry(0.012, 16, 12, 0, Math.PI);
    const position = Array.from(numbers(shell, 'position')), normal = Array.from(numbers(shell, 'normal')), index = Array.from(shell.index!.array);
    const count = position.length / 3;
    // The second one is turned by a quarter and stands beside the first.
    const turned = (values: number[], aside: number): number[] => values.map((_, at) => [values[at + 2]! + aside, values[at]!, -values[at - 2]!][at % 3]!);
    const axes = eyeAxes([...position, ...turned(position, 0.06)], [...normal, ...turned(normal, 0)], [...index, ...index.map(corner => corner + count)]);
    expect(axes[2]).toBeGreaterThan(0.99);
    expect(axes[count * 3]).toBeGreaterThan(0.99);
  });
});

describe('measureShape', () => {
  it('measures only what needs it, and only once', () => {
    const geometry = ball(0.1);
    measureShape(geometry, 'cloth');
    expect(geometry.hasAttribute('bend')).toBe(false);
    measureShape(geometry, 'skin');
    const first = geometry.getAttribute('bend');
    measureShape(geometry, 'skin');
    expect(geometry.getAttribute('bend')).toBe(first);
    const bare = new BufferGeometry().setAttribute('position', geometry.getAttribute('position'));
    measureShape(bare, 'eye');
    expect(bare.hasAttribute('gaze')).toBe(false);
  });
});
