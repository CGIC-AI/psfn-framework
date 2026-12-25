import { Float32BufferAttribute, type BufferAttribute, type BufferGeometry, type InterleavedBufferAttribute, type Mesh } from 'three';
import { VRMExpression, VRMExpressionMorphTargetBind, type VRM } from '@pixiv/three-vrm';
import type { EmbodimentExpression } from '../../../../src/shared/contracts/embodiment-action.js';
import { approach, clamp, smoothstep } from './ease.js';
import type { Mouth } from './mouth.js';

const VISEMES = ['aa', 'ih', 'ou', 'ee', 'oh'] as const;

/** Every feeling on a model that only knows the five VRM presets. */
const PRESETS: Readonly<Record<EmbodimentExpression, readonly [preset: string, share: number] | null>> = {
  neutral: null, admiration: ['happy', 0.6], amusement: ['happy', 1], anger: ['angry', 1], annoyance: ['angry', 0.5],
  approval: ['happy', 0.5], caring: ['relaxed', 0.8], confusion: ['surprised', 0.35], curiosity: ['surprised', 0.3],
  desire: ['relaxed', 0.7], disappointment: ['sad', 0.6], disapproval: ['angry', 0.4], disgust: ['angry', 0.6],
  embarrassment: ['relaxed', 0.5], excitement: ['happy', 1], fear: ['surprised', 0.8], gratitude: ['happy', 0.7],
  grief: ['sad', 1], joy: ['happy', 0.9], love: ['happy', 0.7], nervousness: ['sad', 0.35], optimism: ['happy', 0.5],
  pride: ['happy', 0.5], realization: ['surprised', 0.6], relief: ['relaxed', 1], remorse: ['sad', 0.7],
  sadness: ['sad', 0.9], surprise: ['surprised', 1],
};

type Shape = BufferAttribute | InterleavedBufferAttribute;

interface Feature {
  readonly face: VRMExpression;
  /** The part of the feeling that moves the lips; it makes room for speech. */
  readonly lips: VRMExpression;
  /** How far the feeling closes the eyes by itself, 0 to 1. */
  readonly closes: number;
  weight: number;
  lipWeight: number;
}

/**
 * Lets a feeling, speech and the eyelids share one face.
 *
 * Most models bake a feeling into one shape for the whole face, so a smile and a spoken vowel would
 * both pull at the lips. Each such shape is split here into lips and the rest, and only the lips give
 * way while she talks.
 */
export class FaceRig {
  private readonly features = new Map<string, Feature>();
  private readonly lipAreas = new Map<BufferGeometry, Float32Array>();
  private readonly split = new Map<BufferGeometry, Map<number, number | null>>();
  private readonly blinks: readonly string[];

  constructor(private readonly vrm: VRM) {
    const manager = vrm.expressionManager;
    this.blinks = manager?.getExpression('blink') ? ['blink'] : ['blinkLeft', 'blinkRight'];
    for (const mood of Object.keys(PRESETS) as EmbodimentExpression[]) {
      const [name] = this.nameOf(mood) ?? [];
      const face = name === undefined || this.features.has(name) ? null : manager?.getExpression(name);
      if (!face) continue;
      const closes = this.closure(face);
      const lips = new VRMExpression(`${face.expressionName} (lips)`);
      this.moveLips(face, lips);
      // The stage decides how lips and feelings share the mouth, not a switch in the file.
      face.overrideMouth = 'none';
      manager?.registerExpression(lips);
      this.features.set(face.expressionName, { face, lips, closes, weight: 0, lipWeight: 0 });
    }
  }

  apply(moods: ReadonlyMap<EmbodimentExpression, number>, mouth: Mouth, lids: number, dt?: number): void {
    const manager = this.vrm.expressionManager;
    if (!manager) return;
    for (const feature of this.features.values()) feature.weight = 0;
    for (const [mood, weight] of moods) {
      const [name, share] = this.nameOf(mood) ?? ['', 0];
      const feature = this.features.get(name);
      if (feature) feature.weight += weight * share;
    }
    // A smile stays a hint of a smile between two words instead of snapping back.
    const room = 1 - 0.4 * mouth.talking - 0.45 * mouth.open;
    let closed = 0;
    for (const feature of this.features.values()) {
      const { face, lips, closes, weight } = feature;
      face.weight = Math.min(1, weight);
      // A smile reaches the lips a beat after the eyes. Only the expression
      // trails behind. A spoken vowel must still have room on this frame.
      feature.lipWeight = dt === undefined ? face.weight : approach(feature.lipWeight, face.weight, dt, 0.055);
      lips.weight = feature.lipWeight * room;
      closed += face.weight * closes;
    }
    for (const name of VISEMES) manager.setValue(name, mouth.shape[name]);
    for (const name of this.blinks) manager.setValue(name, lids * (1 - Math.min(1, closed)));
  }

  /** The expression that shows a feeling on this model, and how strongly. */
  private nameOf(mood: EmbodimentExpression): readonly [string, number] | null {
    if (PRESETS[mood] === null) return null;
    return this.vrm.expressionManager?.getExpression(mood) ? [mood, 1] : PRESETS[mood];
  }

  private binds(expression: VRMExpression | null | undefined): VRMExpressionMorphTargetBind[] {
    return expression?.binds.filter(bind => bind instanceof VRMExpressionMorphTargetBind) ?? [];
  }

  /** Projection of a feeling onto the blink shape. */
  private closure(face: VRMExpression): number {
    let shared = 0;
    let whole = 0;
    for (const name of this.blinks) {
      for (const blink of this.binds(this.vrm.expressionManager?.getExpression(name))) {
        for (const mesh of blink.primitives) {
          const lid = mesh.geometry.morphAttributes.position?.[blink.index];
          if (!lid) continue;
          for (let index = 0; index < lid.count; index += 1) whole += lengthSquared(lid, index);
          for (const bind of this.binds(face)) {
            const shape = bind.primitives.includes(mesh) ? mesh.geometry.morphAttributes.position?.[bind.index] : undefined;
            for (let index = 0; shape && index < lid.count; index += 1) shared += bind.weight * dot(shape, lid, index);
          }
        }
      }
    }
    return whole === 0 ? 0 : clamp(shared / whole, 0, 1);
  }

  private moveLips(face: VRMExpression, lips: VRMExpression): void {
    const spoken = VISEMES.flatMap(name => this.binds(this.vrm.expressionManager?.getExpression(name)));
    for (const bind of this.binds(face)) {
      // A feeling that borrows a vowel's own shape moves nothing but the lips.
      if (spoken.some(({ index, primitives }) => index === bind.index && primitives[0] === bind.primitives[0])) {
        face.deleteBind(bind);
        lips.addBind(bind);
        continue;
      }
      for (const mesh of bind.primitives) {
        const index = this.splitShape(mesh, bind.index);
        if (index !== null) lips.addBind(new VRMExpressionMorphTargetBind({ primitives: [mesh], index, weight: bind.weight }));
      }
    }
  }

  /** Moves the lip part of a shape into a new one; returns its index, or null when the lips hardly move. */
  private splitShape(mesh: Mesh, index: number): number | null {
    const { geometry } = mesh;
    const done = this.split.get(geometry) ?? new Map<number, number | null>();
    this.split.set(geometry, done);
    const known = done.get(index);
    if (known !== undefined) return known;
    const shape = geometry.morphAttributes.position?.[index];
    const area = this.lipArea(mesh);
    let lips = 0;
    let whole = 0;
    for (let vertex = 0; shape && vertex < shape.count; vertex += 1) {
      const size = lengthSquared(shape, vertex);
      whole += size;
      lips += size * area[vertex]!;
    }
    if (lips <= whole * 0.12) { done.set(index, null); return null; }
    let added = 0;
    for (const shapes of Object.values(geometry.morphAttributes)) {
      const source = shapes[index];
      if (!source) continue;
      const kept = new Float32Array(source.count * 3);
      const moved = new Float32Array(source.count * 3);
      for (let vertex = 0; vertex < source.count; vertex += 1) {
        for (let axis = 0; axis < 3; axis += 1) {
          const value = source.getComponent(vertex, axis);
          moved[vertex * 3 + axis] = value * area[vertex]!;
          kept[vertex * 3 + axis] = value * (1 - area[vertex]!);
        }
      }
      shapes[index] = new Float32BufferAttribute(kept, 3);
      added = shapes.push(new Float32BufferAttribute(moved, 3)) - 1;
    }
    mesh.morphTargetInfluences?.push(0);
    done.set(index, added);
    return added;
  }

  /** How much each vertex belongs to the lips: as far as the spoken vowels move it. */
  private lipArea(mesh: Mesh): Float32Array {
    const known = this.lipAreas.get(mesh.geometry);
    if (known) return known;
    const area = new Float32Array(mesh.geometry.attributes.position?.count ?? 0);
    for (const name of VISEMES) {
      for (const bind of this.binds(this.vrm.expressionManager?.getExpression(name))) {
        const shape = bind.primitives.includes(mesh) ? mesh.geometry.morphAttributes.position?.[bind.index] : undefined;
        for (let index = 0; shape && index < area.length; index += 1) area[index] = Math.max(area[index]!, lengthSquared(shape, index));
      }
    }
    const widest = Math.sqrt(area.reduce((most, value) => Math.max(most, value), 0));
    area.forEach((value, index) => { area[index] = widest && smoothstep(Math.sqrt(value) / widest / 0.25); });
    this.lipAreas.set(mesh.geometry, area);
    return area;
  }
}

const dot = (a: Shape, b: Shape, index: number): number =>
  a.getX(index) * b.getX(index) + a.getY(index) * b.getY(index) + a.getZ(index) * b.getZ(index);
const lengthSquared = (shape: Shape, index: number): number => dot(shape, shape, index);
