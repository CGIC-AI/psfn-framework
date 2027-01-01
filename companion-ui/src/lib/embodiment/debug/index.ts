import { BufferAttribute, BufferGeometry, DynamicDrawUsage, Group, LineBasicMaterial, LineSegments, Vector3 } from 'three';
import type { ObjectsSeen } from '../objects/index.js';
import type { PartOfHer } from '../reach/posing.js';

/** What there is to draw: the things and her shapes, if a room has any, and her hands, feet, hips and head, if she can be posed. */
export interface DebugSight { readonly things: ObjectsSeen | null; readonly parts: Iterable<PartOfHer> }

/** Where something shall be, where it is, the way between the two, and how far a look along a way got. */
const COLORS = { wanted: [1, 0.62, 0.1], actual: [0.2, 0.85, 1], missing: [1, 0.25, 0.4], sweep: [0.75, 0.75, 0.8], hit: [1, 1, 0.3] } as const;
type Color = keyof typeof COLORS;
/** Half of a cross, and the arrow away from what was met, in metres. */
const CROSS = { wanted: 0.03, actual: 0.018 } as const;
const AWAY = 0.06;
/** Closer than this it is there, in metres. */
const THERE = 0.002;
const AXES = [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)] as const;

/** Lines that are all new for every picture. The memory is kept and only grows. */
class Lines {
  readonly object: LineSegments<BufferGeometry, LineBasicMaterial>;
  private places = new Float32Array(0);
  private colors = new Float32Array(0);
  private count = 0;

  constructor(name: string) {
    this.object = new LineSegments(new BufferGeometry(), new LineBasicMaterial({ vertexColors: true, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
    this.object.name = name;
    this.object.frustumCulled = false;
    this.object.renderOrder = 1010;
  }

  begin(): void { this.count = 0; }

  line(from: Vector3, to: Vector3, color: Color): void {
    this.make(this.count + 2);
    for (const end of [from, to]) {
      end.toArray(this.places, this.count * 3);
      this.colors.set(COLORS[color], this.count * 3);
      this.count += 1;
    }
  }

  cross(at: Vector3, color: 'wanted' | 'actual'): void {
    for (const axis of AXES) this.line(at.clone().addScaledVector(axis, -CROSS[color]), at.clone().addScaledVector(axis, CROSS[color]), color);
  }

  /** Lines that somebody else has put together, with four numbers to a colour. */
  take(vertices: Float32Array, colors: Float32Array): void {
    const count = vertices.length / 3;
    this.make(this.count + count);
    this.places.set(vertices, this.count * 3);
    for (let at = 0; at < count; at += 1) for (let part = 0; part < 3; part += 1) this.colors[(this.count + at) * 3 + part] = colors[at * 4 + part]!;
    this.count += count;
  }

  end(): void {
    const { geometry } = this.object;
    geometry.setDrawRange(0, this.count);
    for (const name of ['position', 'color'] as const) if (geometry.hasAttribute(name)) geometry.getAttribute(name).needsUpdate = true;
  }

  dispose(): void { this.object.geometry.dispose(); this.object.material.dispose(); }

  private make(count: number): void {
    if (this.places.length >= count * 3) return;
    const size = Math.max(count, this.places.length / 3 * 2, 256) * 3;
    const grown = (old: Float32Array): Float32Array<ArrayBuffer> => { const next = new Float32Array(size); next.set(old); return next; };
    this.places = grown(this.places);
    this.colors = grown(this.colors);
    this.object.geometry.dispose();
    this.object.geometry.setAttribute('position', new BufferAttribute(this.places, 3).setUsage(DynamicDrawUsage));
    this.object.geometry.setAttribute('color', new BufferAttribute(this.colors, 3).setUsage(DynamicDrawUsage));
  }
}

/**
 * Draws what the engine works with over everything else, in the room: the shapes that the physics knows, how far the arms
 * looked ahead and what they met, and for every goal and every segment of an arm where it shall be and where it is. It
 * shows the last whole step, while she herself is drawn between two of them.
 */
export class DebugView {
  readonly group = new Group();
  private readonly shapes = new Lines('shapes');
  private readonly sweeps = new Lines('sweeps');
  private readonly goals = new Lines('goals');

  constructor() {
    this.group.name = 'debug';
    this.group.add(this.shapes.object, this.sweeps.object, this.goals.object);
  }

  update({ things, parts }: DebugSight): void {
    const { shapes, sweeps, goals } = this;
    for (const lines of [shapes, sweeps, goals]) lines.begin();
    if (things) {
      shapes.take(things.shapes.vertices, things.shapes.colors);
      for (const { from, to, normal } of things.sweeps) {
        sweeps.line(from, to, 'sweep');
        if (normal) sweeps.line(to, to.clone().addScaledVector(normal, AWAY), 'hit');
      }
      for (const { wanted, actual } of things.arms) {
        wanted.forEach((at, joint) => {
          const now = actual[joint]!;
          if (joint > 0) { goals.line(wanted[joint - 1]!, at, 'wanted'); goals.line(actual[joint - 1]!, now, 'actual'); }
          this.gap(at, now);
        });
      }
    }
    for (const { target, actual } of parts) {
      if (!target) continue;
      const [shall, is] = [new Vector3(...target.p), new Vector3(...actual.p)];
      goals.cross(shall, 'wanted');
      goals.cross(is, 'actual');
      this.gap(shall, is);
    }
    for (const lines of [shapes, sweeps, goals]) lines.end();
  }

  private gap(wanted: Vector3, actual: Vector3): void { if (wanted.distanceTo(actual) > THERE) this.goals.line(wanted, actual, 'missing'); }

  dispose(): void {
    this.group.removeFromParent();
    for (const lines of [this.shapes, this.sweeps, this.goals]) lines.dispose();
  }
}
