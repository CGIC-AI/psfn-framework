import { Mesh, type Object3D } from 'three';
import { VRMExpression, VRMExpressionManager, VRMExpressionMorphTargetBind } from '@pixiv/three-vrm';
import { readName } from './names.js';

/** Shapes that make one expression together, and how far each goes. */
type Recipe = Readonly<Record<string, number>>;

const both = (shape: string, weight: number): Recipe => ({ [`${shape} left`]: weight, [`${shape} right`]: weight });
/**
 * For each expression the ways models are known to offer it, best first: a shape of its own by common names, then
 * a mixture of the 52 shapes of ARKit. A way counts when the model has at least its first shape.
 */
const RECIPES: Readonly<Record<string, readonly (string | Recipe)[]>> = {
  aa: ['vrcvaa', 'visemeaa', 'mtha', 'あ', { jawopen: 0.6 }, { mouthopen: 0.7 }],
  ih: ['vrcvih', 'visemei', 'visemeih', 'mthi', 'い', { ...both('mouthstretch', 0.5), jawopen: 0.15 }],
  ou: ['vrcvou', 'visemeu', 'visemeou', 'mthu', 'う', { mouthpucker: 0.8, jawopen: 0.15 }],
  ee: ['vrcve', 'visemee', 'mthe', 'え', { ...both('mouthsmile', 0.3), jawopen: 0.25 }],
  oh: ['vrcvoh', 'visemeo', 'visemeoh', 'mtho', 'お', { mouthfunnel: 0.7, jawopen: 0.3 }],
  blink: ['blink', 'vrcblink', 'eyeblink', 'eyeclose', 'eyesclosed', 'eyesclose', 'まばたき', both('eyeblink', 1), both('blink', 1), both('eyeclose', 1)],
  happy: ['alljoy', 'joy', 'happy', 'smile', '笑い', { ...both('mouthsmile', 0.8), ...both('eyesquint', 0.4), ...both('cheeksquint', 0.5) }, { mouthsmile: 0.8 }],
  angry: ['allangry', 'angry', 'anger', '怒り', { ...both('browdown', 1), ...both('mouthfrown', 0.35), ...both('eyesquint', 0.3) }],
  sad: ['allsorrow', 'sorrow', 'sad', '困る', { browinnerup: 0.9, ...both('mouthfrown', 0.7) }],
  relaxed: ['allfun', 'relaxed', 'fun', 'なごみ', { ...both('mouthsmile', 0.4), ...both('eyesquint', 0.5) }, { mouthsmile: 0.4 }],
  surprised: ['allsurprised', 'surprised', 'surprise', 'びっくり', { ...both('eyewide', 0.8), browinnerup: 0.6, ...both('browouterup', 0.6), jawopen: 0.2 }],
};

interface Shape { readonly mesh: Mesh; readonly index: number }

/** Gives the shapes of a face the names the stage knows; null when it finds none of them. */
export function findFace(root: Object3D): VRMExpressionManager | null {
  const shapes = new Map<string, Shape[]>();
  root.traverse((mesh) => {
    if (!(mesh instanceof Mesh)) return;
    for (const [name, index] of Object.entries(mesh.morphTargetDictionary ?? {})) {
      const { words, side } = readName(name.split('.Fcl_').at(-1)!);
      const key = words.join('') + (side ? ` ${side}` : '');
      shapes.set(key, [...shapes.get(key) ?? [], { mesh, index }]);
    }
  });
  const manager = new VRMExpressionManager();
  for (const [name, ways] of Object.entries(RECIPES)) {
    const way = ways.map(one => (typeof one === 'string' ? { [one]: 1 } : one)).find(one => shapes.has(Object.keys(one)[0]!));
    if (!way) continue;
    const expression = new VRMExpression(name);
    for (const [shape, weight] of Object.entries(way)) {
      for (const { mesh, index } of shapes.get(shape) ?? []) expression.addBind(new VRMExpressionMorphTargetBind({ primitives: [mesh], index, weight }));
    }
    root.add(expression);
    manager.registerExpression(expression);
  }
  return manager.expressions.length > 0 ? manager : null;
}
