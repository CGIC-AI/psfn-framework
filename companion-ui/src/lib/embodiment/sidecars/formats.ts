import { EMBODIMENT_EXPRESSIONS, EMBODIMENT_GESTURES, type CompanionTouchRegion, type EmbodimentExpression, type EmbodimentGesture } from '../protocol.js';
import type { Place, Transform } from '../world/scene.js';
import type { MotionInfo } from '../director.js';
import { closed, distinct, exactly, id, list, named, oneOf, path, span, transform, within, word, wrong, yesNo, type Read, type Span } from './read.js';

/**
 * What an author can say about an avatar beside the model itself, one small JSON file for each subject. Every format is
 * closed: a field that is not listed here makes the file invalid. Bones are named as VRM names them. Whether the names in
 * a file exist in the model is checked by `package.ts`.
 */
export const ROLES = ['skin', 'hair', 'cloth', 'metal', 'eye', 'teeth', 'fur'] as const;
export type MaterialRole = typeof ROLES[number];

/** A box in the room, as she stands at rest. */
export interface Box { readonly from: Place; readonly to: Place }
/** A part of the base layer that a garment may hide: all triangles of a material, or those that lie in one of the boxes. */
export interface CoverRegion { readonly id: string; readonly material: string; readonly within?: readonly Box[] | undefined }
/** A slider. 0 is the figure as it was made; `morph` is the name of the shape key in the model. */
export interface ShapeRange extends Span { readonly id: string; readonly morph: string }
/** A place that moves with a bone, for something to be fixed to. */
export interface Attachment { readonly id: string; readonly bone: string; readonly local: Transform }
export interface BodySidecar {
  readonly schema: 'psfn.sidecar.body/1';
  readonly materials: Readonly<Record<string, MaterialRole>>;
  readonly attachments: readonly Attachment[];
  /** Joints that VRM has no name for, such as ears and a tail. */
  readonly joints: readonly { readonly id: string; readonly node: string }[];
  readonly regions: readonly CoverRegion[];
  readonly shapes: readonly ShapeRange[];
}

/**
 * Chains that swing, who moves them, and how far a person may change them, as factors on what the file says. How cloth is
 * simulated stays in the model itself, as its `psfnPhysics` plan.
 */
export interface ChainSettings {
  readonly id: string;
  /** The first joint of each chain. */
  readonly roots: readonly string[];
  /** `cloth`: the simulation takes them over where the device can do that. */
  readonly owner: 'spring' | 'cloth';
  readonly stiffness: Span;
  readonly drag: Span;
  readonly gravity: Span;
}
export interface PhysicsSidecar { readonly schema: 'psfn.sidecar.physics/1'; readonly chains: readonly ChainSettings[] }

export const VOWELS = ['aa', 'ih', 'ou', 'ee', 'oh'] as const;
export type Vowel = typeof VOWELS[number];
export interface ExpressionsSidecar {
  readonly schema: 'psfn.sidecar.expressions/1';
  /** Which expression of the model shows a feeling. */
  readonly aliases: Readonly<Record<string, string>>;
  /** What a model without one of the vowels shows instead, as shares of its expressions. */
  readonly vowels: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** How much of a feeling stays on the lips while she speaks, 0 to 1. */
  readonly lipsWhileTalking: number;
}

export const SLOTS = ['outer', 'top', 'legs', 'feet', 'head', 'hands'] as const;
export type Slot = typeof SLOTS[number];
export interface GarmentEntry {
  readonly id: string;
  /** Where it is worn. Two garments cannot share a slot. */
  readonly slot: Slot;
  readonly path: string;
  /** The rigs it was made for. */
  readonly rigs: readonly string[];
  /** Regions of the body that it hides completely. */
  readonly covers: readonly string[];
  /** How far it follows each slider. Without `morph` the slider does not reach it. */
  readonly shapes: Readonly<Record<string, Span & { readonly morph?: string | undefined }>>;
  readonly materials: Readonly<Record<string, MaterialRole>>;
}
/** What she wears and how she is built. */
export interface Outfit { readonly garments: readonly string[]; readonly shape: Readonly<Record<string, number>> }
export interface OutfitsSidecar {
  readonly schema: 'psfn.sidecar.outfits/1';
  readonly garments: readonly GarmentEntry[];
  readonly presets: readonly (Outfit & { readonly id: string })[];
}

export interface ClipEntry extends Omit<MotionInfo, 'duration'> {
  readonly path: string;
  /** What it moves. Face and eyes always belong to the stage. */
  readonly mask: 'body';
  /** She stays where she stands; only her hips move as the clip says. */
  readonly root: 'inPlace';
}
export interface AnimationsSidecar { readonly schema: 'psfn.sidecar.animations/1'; readonly clips: readonly ClipEntry[] }

export interface BehaviorSidecar {
  readonly schema: 'psfn.sidecar.behavior/1';
  /** How often each idle clip gets its turn, compared with the others. */
  readonly idle: Readonly<Record<string, number>>;
  /** Share of the time in which she looks at the person. */
  readonly eyeContact: number;
  /** The gestures that suit her. */
  readonly gestures: readonly EmbodimentGesture[];
}

const TOUCHED = ['head', 'forehead', 'nose', 'cheek', 'lips', 'chin', 'ear', 'shoulder', 'arm', 'hand', 'back', 'belly', 'foot', 'tail', 'body'] as const satisfies readonly CompanionTouchRegion[];
export interface SensesSidecar {
  readonly schema: 'psfn.sidecar.senses/1';
  /** Where she sees and hears from. */
  readonly anchors: readonly (Attachment & { readonly sense: 'sight' | 'hearing' })[];
  /** Balls that count as a part of her when somebody touches them. */
  readonly regions: readonly (Attachment & { readonly touch: typeof TOUCHED[number]; readonly radius: number })[];
}

const place: Read<Place> = (value, at) => {
  const three = list(within(-10, 10), 3)(value, at);
  return three.length === 3 ? [three[0]!, three[1]!, three[2]!] : wrong(at, 'is no place of three numbers');
};
const box: Read<Box> = (value, at) => {
  const read = closed<Box>({ from: place, to: place })(value, at);
  return read.from.every((low, axis) => low < read.to[axis]!) ? read : wrong(at, 'is empty');
};
const roles = named(word, oneOf(ROLES));
const attached = { id, bone: id, local: transform };
const byId = <T extends { readonly id: string }>(read: Read<T>): Read<readonly T[]> => distinct(read, one => one.id);
const ids = distinct(id, one => one);
/** Sliders end here in both directions. Ranges around 0, because 0 is the figure as it was made. */
const SHAPE = span(-1, 1);
const around = (least: number, most: number, middle: number): Read<Span> => (value, at) => {
  const read = span(least, most)(value, at);
  return read.min <= middle && read.max >= middle ? read : wrong(at, `does not contain ${middle}`);
};
/** Springs become neither rigid nor endless at these. */
const FACTOR = around(0.25, 4, 1);

const body = closed<BodySidecar>({
  schema: exactly('psfn.sidecar.body/1'), materials: roles,
  attachments: byId(closed<Attachment>(attached)),
  joints: byId(closed<BodySidecar['joints'][number]>({ id, node: word })),
  regions: byId(closed<CoverRegion>({ id, material: word, within: list(box, 16) }, ['within'])),
  shapes: byId((value, at) => {
    const shape = closed<ShapeRange>({ id, morph: word, min: within(-1, 0), max: within(0, 1) })(value, at);
    return shape.min < shape.max ? shape : wrong(at, 'has no range');
  }),
});
const physics = closed<PhysicsSidecar>({
  schema: exactly('psfn.sidecar.physics/1'),
  chains: byId(closed<ChainSettings>({
    id, roots: distinct(word, one => one), owner: oneOf(['spring', 'cloth'] as const), stiffness: FACTOR, drag: FACTOR, gravity: FACTOR,
  })),
});
const expressions = closed<ExpressionsSidecar>({
  schema: exactly('psfn.sidecar.expressions/1'), aliases: named(oneOf(EMBODIMENT_EXPRESSIONS), word),
  vowels: named(oneOf(VOWELS), named(word, within(0, 1))), lipsWhileTalking: within(0, 1),
});
const garment = closed<GarmentEntry>({
  id, slot: oneOf(SLOTS), path: path('.glb'), rigs: ids, covers: ids, materials: roles,
  shapes: named(id, (value, at) => {
    const { morph, ...range } = closed<GarmentEntry['shapes'][string]>({ min: within(-1, 0), max: within(0, 1), morph: word }, ['morph'])(value, at);
    return { ...SHAPE(range, at), ...(morph !== undefined && { morph }) };
  }),
});
const outfit = { garments: ids, shape: named(id, within(-1, 1)) };
const outfits = closed<OutfitsSidecar>({
  schema: exactly('psfn.sidecar.outfits/1'), garments: byId(garment),
  presets: byId(closed<OutfitsSidecar['presets'][number]>({ id, ...outfit })),
});
const clip: Read<ClipEntry> = (value, at) => {
  const read = closed<ClipEntry>({
    id, path: path('.vrma'), kind: oneOf(['idle', 'listening', 'thinking', 'talking', 'mood', 'gesture'] as const), loop: yesNo,
    expression: oneOf<EmbodimentExpression>(EMBODIMENT_EXPRESSIONS), gesture: oneOf<EmbodimentGesture>(EMBODIMENT_GESTURES),
    mask: exactly('body'), root: exactly('inPlace'),
  }, ['expression', 'gesture'])(value, at);
  if ((read.kind === 'mood') !== (read.expression !== undefined)) wrong(at, 'a mood, and nothing else, needs an "expression"');
  if ((read.kind === 'gesture') !== (read.gesture !== undefined)) wrong(at, 'a gesture, and nothing else, needs a "gesture"');
  return read;
};
const animations = closed<AnimationsSidecar>({ schema: exactly('psfn.sidecar.animations/1'), clips: byId(clip) });
const behavior = closed<BehaviorSidecar>({
  schema: exactly('psfn.sidecar.behavior/1'), idle: named(id, within(0, 1)), eyeContact: within(0, 1),
  gestures: distinct(oneOf<EmbodimentGesture>(EMBODIMENT_GESTURES), one => one),
});
const senses = closed<SensesSidecar>({
  schema: exactly('psfn.sidecar.senses/1'),
  anchors: byId(closed<SensesSidecar['anchors'][number]>({ ...attached, sense: oneOf(['sight', 'hearing'] as const) })),
  regions: byId(closed<SensesSidecar['regions'][number]>({ ...attached, touch: oneOf(TOUCHED), radius: within(0.005, 0.5) })),
});

/** One reader for each subject. They throw an `AvatarModelError` that names the place in the file. */
export const SIDECARS = { body, physics, expressions, outfits, animations, behavior, senses } as const;
export type SidecarRole = keyof typeof SIDECARS;
export type Sidecars = { readonly [Role in SidecarRole]: ReturnType<typeof SIDECARS[Role]> };

/** How a person has dressed and shaped her, kept outside of the package. */
export interface SavedLook extends Outfit {
  readonly schema: 'psfn.look/1';
  readonly rigId: string;
  /** Factors by chain. What is missing is 1. */
  readonly springs: Readonly<Record<string, SpringTuning>>;
}
export interface SpringTuning { readonly stiffness?: number | undefined; readonly drag?: number | undefined; readonly gravity?: number | undefined }
const factor = within(0.25, 4);
/** How each chain of hers swings, by its name. */
export const readSprings: Read<SavedLook['springs']> = named(id, closed<SpringTuning>({ stiffness: factor, drag: factor, gravity: factor }, ['stiffness', 'drag', 'gravity']));
export const readLook: Read<SavedLook> = closed<SavedLook>({ schema: exactly('psfn.look/1'), rigId: id, ...outfit, springs: readSprings });
