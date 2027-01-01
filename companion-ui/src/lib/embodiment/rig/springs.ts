import { Vector3, type Object3D } from 'three';
import { VRMSpringBoneJoint, VRMSpringBoneManager, type VRMSpringBoneJointSettings } from '@pixiv/three-vrm';
import { readName, nameOf } from './names.js';

/** What people call the bones of things that swing, and how those move: stiff things come back, heavy things hang. */
const KINDS: readonly (readonly [RegExp, Omit<VRMSpringBoneJointSettings, 'gravityDir'>])[] = [
  [/breast|bust|boob|oppai|mune|butt(?!on)|belly|tummy|jiggle|胸|乳|尻/iu, { stiffness: 2.2, dragForce: 0.35, gravityPower: 0, hitRadius: 0.03 }],
  [/hair|bang|fringe|ahoge|braid|pony|twin ?tail|髪/iu, { stiffness: 0.9, dragForce: 0.4, gravityPower: 0.15, hitRadius: 0.012 }],
  // Not the ear in a forearm.
  [/\btails?\b|\b(?:cat|dog|fox|wolf|bunny|rabbit|animal)?ears?\b|尻尾|しっぽ|耳/iu, { stiffness: 1.2, dragForce: 0.45, gravityPower: 0.05, hitRadius: 0.015 }],
  [/skirt|dress|\bcape|cloak|coat|\bhem|sleeve|ribbon|scarf|string|strap|earring|\bchain|(?:neck|\b)ties?\b|スカート|リボン/iu, { stiffness: 0.5, dragForce: 0.4, gravityPower: 0.4, hitRadius: 0.015 }],
];

/** Lets the chains swing that hang on the body but are no part of it, as far as their names tell what they are. */
export function findSprings(root: Object3D, human: ReadonlySet<Object3D>): VRMSpringBoneManager | null {
  const manager = new VRMSpringBoneManager();
  const carriesHuman = new Set<Object3D>();
  for (const bone of human) for (let at: Object3D | null = bone; at; at = at.parent) carriesHuman.add(at);
  const visit = (object: Object3D, settings: VRMSpringBoneJointSettings | null): void => {
    let own = settings;
    if (carriesHuman.has(object)) own = null;
    else if (!own && 'isBone' in object) {
      const kind = KINDS.find(([word]) => word.test(readName(nameOf(object)).words.join(' ')));
      own = kind ? { ...kind[1], gravityDir: new Vector3(0, -1, 0) } : null;
    }
    const bones = object.children.filter(child => 'isBone' in child);
    // The last bone only says where the one before it ends, unless it is the only one.
    if (own && (bones[0] || !settings)) manager.addJoint(new VRMSpringBoneJoint(object, bones[0] ?? null, own));
    for (const child of [...object.children]) visit(child, own);
  };
  visit(root, null);
  if (manager.joints.size === 0) return null;
  manager.setInitState();
  return manager;
}
