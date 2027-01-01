import { SkinnedMesh, Vector3, type Object3D } from 'three';
import type { VRMHumanBoneName } from '@pixiv/three-vrm';
import { nameOf, readName, type ReadName, type Side } from './names.js';

export type Bones = Map<VRMHumanBoneName, Object3D>;

const HEAD = /^(?:head|頭)$/u;
const HAND = /^(?:hand|wrist|手首)$/u;
const FOOT = /^(?:foot|ankle|足首)$/u;
/** Bones that only spread the turn of their neighbour, or that nothing hangs on. */
const HELPER = /twist|roll|helper|share|correct|捩|\b(?:end|nub|tip)\b/u;
const FINGERS = [['Thumb', /thumb|親指/u], ['Index', /index|point|人指|人差/u], ['Middle', /mid|中指/u], ['Ring', /ring|薬指/u], ['Little', /little|pinky|pinkie|小指/u]] as const;
const PALM = /carpal|palm/u;
const sides = ['left', 'right'] as const satisfies readonly Side[];

/**
 * Finds the human skeleton in a model that does not describe it. Programs agree on little but on what they call a head,
 * a hand and a foot; what lies between them follows from how the bones hang together. Null when something is missing.
 */
export function findHuman(root: Object3D): Bones | null {
  const joints = new Set<Object3D>();
  root.traverse((object) => { if (object instanceof SkinnedMesh) for (const bone of object.skeleton.bones) joints.add(bone); });
  const read = new Map<Object3D, ReadName>();
  const nameFor = (bone: Object3D): ReadName => {
    const known = read.get(bone) ?? readName(nameOf(bone));
    read.set(bone, known);
    return known;
  };
  /** The first one from the top, as the loose ends of some rigs repeat a name. */
  const first = (word: RegExp, side: Side | null): Object3D | null => {
    const fitting = [...joints].filter((bone) => { const name = nameFor(bone); return name.side === side && word.test(name.words.join('')); });
    return fitting.sort((a, b) => lineOf(a).length - lineOf(b).length)[0] ?? null;
  };
  const head = first(HEAD, null);
  const ends = sides.map(side => ({ side, hand: first(HAND, side), foot: first(FOOT, side) }));
  if (!head || ends.some(({ hand, foot }) => !hand || !foot)) return null;
  const [left, right] = ends as { side: Side; hand: Object3D; foot: Object3D }[];
  const hips = shared(left!.foot, right!.foot);
  const trunk = shared(left!.hand, right!.hand);
  if (!hips || !trunk) return null;

  const found: Bones = new Map([['hips', hips], ['head', head]]);
  const between = (top: Object3D, end: Object3D): Object3D[] => {
    const line = lineOf(end);
    return line.slice(line.indexOf(top) + 1, -1).filter(bone => joints.has(bone) && !HELPER.test(nameFor(bone).words.join(' ')) && !continues(bone, nameFor));
  };
  const chest = shared(trunk, head);
  if (!chest || chest === head || !lineOf(chest).includes(hips)) return null;
  const neck = between(chest, head)[0];
  if (neck) found.set('neck', neck);
  const spine = chest === hips ? [] : [...between(hips, chest), chest];
  // The topmost one carries the arms; whatever lies between more than three of them just follows.
  const names = spine.length > 2 ? ['spine', 'chest', 'upperChest'] as const : ['spine', 'chest'] as const;
  names.forEach((name, at) => {
    const bone = at === names.length - 1 && spine.length > 1 ? spine.at(-1) : spine[at];
    if (bone) found.set(name, bone);
  });
  // A figure without a spine cannot stand up straight.
  if (!found.has('spine')) return null;

  for (const { side, hand, foot } of [left!, right!]) {
    const arm = between(chest, hand);
    const leg = between(hips, foot);
    const [upperArm, lowerArm] = arm.slice(-2);
    const [upperLeg, lowerLeg] = leg.slice(-2);
    if (!upperArm || !lowerArm || !upperLeg || !lowerLeg) return null;
    const shoulder = arm.at(-3);
    if (shoulder) found.set(`${side}Shoulder`, shoulder);
    found.set(`${side}UpperArm`, upperArm).set(`${side}LowerArm`, lowerArm).set(`${side}Hand`, hand);
    found.set(`${side}UpperLeg`, upperLeg).set(`${side}LowerLeg`, lowerLeg).set(`${side}Foot`, foot);
    const toes = below(foot).find(bone => /toe|ball|つま先/u.test(nameFor(bone).words.join('')) && !HELPER.test(nameFor(bone).words.join(' ')));
    if (toes) found.set(`${side}Toes`, toes);
    const eye = below(head).find((bone) => { const name = nameFor(bone); return name.side === side && /^(?:eye|eyeball|目)$/u.test(name.words.join('')); });
    if (eye) found.set(`${side}Eye`, eye);
    fingers(hand, side, nameFor, found);
  }
  return found;
}

function fingers(hand: Object3D, side: Side, nameFor: (bone: Object3D) => ReadName, found: Bones): void {
  const all = below(hand);
  FINGERS.forEach(([finger, word], at) => {
    const mine = all.filter((bone) => {
      const words = nameFor(bone).words.join(' ');
      // Some count their fingers instead: 0 is the thumb, 01 and 02 are its next joints.
      const counted = /finger\s*(\d)/iu.exec(nameOf(bone))?.[1];
      return !HELPER.test(words) && (finger === 'Thumb' || !PALM.test(words)) && (word.test(words) || (/^fingers?$/u.test(words) && counted === String(at)));
    });
    const line = mine.filter(bone => !mine.includes(bone.parent!)).slice(0, 1);
    while (line.length > 0 && line.length < 3) {
      const next = mine.find(bone => bone.parent === line.at(-1));
      if (!next) break;
      line.push(next);
    }
    const joints = finger === 'Thumb' ? ['Metacarpal', 'Proximal', 'Distal'] as const : ['Proximal', 'Intermediate', 'Distal'] as const;
    line.forEach((bone, joint) => { found.set(`${side}${finger}${joints[joint]!}` as VRMHumanBoneName, bone); });
  });
}

/** A limb in several pieces: `forearm.L` and then `forearm.L.001`. */
function continues(bone: Object3D, nameFor: (bone: Object3D) => ReadName): boolean {
  const [own, above] = [nameFor(bone), bone.parent && nameFor(bone.parent)];
  return own.side !== null && above?.side === own.side && own.words.length > 0 && own.words.join(' ') === above.words.join(' ');
}

/** From the top down to the bone itself. */
function lineOf(bone: Object3D): Object3D[] {
  const line: Object3D[] = [];
  for (let at: Object3D | null = bone; at; at = at.parent) line.unshift(at);
  return line;
}

function shared(a: Object3D, b: Object3D): Object3D | null {
  const other = new Set(lineOf(b));
  return lineOf(a).filter(bone => other.has(bone)).at(-1) ?? null;
}

function below(bone: Object3D): Object3D[] {
  const all: Object3D[] = [];
  bone.traverse((one) => { if (one !== bone) all.push(one); });
  return all;
}

export const placeOf = (bone: Object3D): Vector3 => bone.getWorldPosition(new Vector3());
