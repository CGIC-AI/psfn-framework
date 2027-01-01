import { Vector3 } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import { Companion } from '../companion.js';
import { loadModel } from '../load-model.js';
import { modelBuffer } from '../model-fixture.js';
import { STUDIO } from '../world/studio.js';
import type { Scene } from '../world/scene.js';
import { Lap, Legs, Room, Travel } from '../world/index.js';
import type { RoomObjects } from './index.js';

/** Where the sample of `packages/embodiment` lies, as the tests here see it. */
export const SAMPLE = '../../../../../packages/embodiment/sample';
/** Gives back a file of the sample. Only a test can read one. */
export type ReadSample = (name: string) => Buffer;
const IDLES = ['breathing', 'hands-folded'];
const GESTURES = ['wave', 'shrug', 'celebrate'] as const;

/** The sample figure; `arms` shortens her arms to this share of their length. */
async function sampleFigure(read: ReadSample, arms: number): Promise<{ readonly vrm: VRM; readonly companion: Companion }> {
  const file = read('figure.vrm');
  const size = file.readUInt32LE(12);
  const json = JSON.parse(file.subarray(20, 20 + size).toString()) as {
    nodes: { translation?: number[] }[]; extensions: { VRMC_vrm: { humanoid: { humanBones: Record<string, { node: number }> } } };
    images?: unknown; textures?: unknown; materials?: object[];
  };
  // There is no canvas here to read a picture with, and no test needs one.
  delete json.images; delete json.textures;
  json.materials = json.materials?.map((_, at) => ({ name: `plain${at}` }));
  for (const side of ['left', 'right']) for (const bone of ['LowerArm', 'Hand']) {
    const { translation } = json.nodes[json.extensions.VRMC_vrm.humanoid.humanBones[`${side}${bone}`]!.node]!;
    translation?.forEach((one, at) => { translation[at] = one * arms; });
  }
  const model = await loadModel(modelBuffer(json, new Uint8Array(file.subarray(28 + size))), new AbortController().signal);
  const vrm = model.vrm!;
  let chance = 7;
  const companion = await Companion.from(model, vrm, { random: () => (chance = (chance * 16807) % 2147483647) / 2147483647 });
  return { vrm, companion };
}

/** A figure in front of the desk of a room with things in it, looking along +x, as the stage puts her there. */
export class Workshop {
  private constructor(readonly vrm: VRM, readonly companion: Companion, readonly room: Room, readonly objects: RoomObjects) {}

  static async open(read: ReadSample, { scene = STUDIO, arms = 1 }: { readonly scene?: Scene; readonly arms?: number } = {}): Promise<Workshop> {
    const { vrm, companion } = await sampleFigure(read, arms);
    const data = (id: string) => new Uint8Array(read(`motions/${id}.vrma`)).buffer;
    await companion.learn([
      ...IDLES.map(id => ({ id, kind: 'idle', loop: true, data: data(id) }) as const),
      ...GESTURES.map(id => ({ id, kind: 'gesture', gesture: id, loop: false, data: data(id) }) as const),
    ], new AbortController().signal);
    const [x, , z] = scene.objects.find(({ id }) => id === 'desk')!.world.p;
    const room = new Room(scene);
    companion.enter({ room, Lap, Legs, Travel }, { x: x - 0.58, z, yaw: Math.PI / 2 });
    await companion.takeUp();
    const shop = new Workshop(vrm, companion, room, companion.things!);
    shop.run(0.5);
    return shop;
  }

  /** `each` is called after every picture, 60 in a second. */
  run(seconds: number, each: () => void = () => undefined): void {
    for (let step = 0; step < Math.round(seconds * 60); step += 1) this.picture(1 / 60, each);
  }

  /** One picture after so many seconds. */
  picture(seconds: number, each: () => void = () => undefined): void {
    this.companion.advance(seconds, new Vector3(4, 1.4, 0), false);
    each();
  }

  /** Where a bone of hers is that a picture shows. */
  bone(name: VRMHumanBoneName): Vector3 {
    this.vrm.scene.updateMatrixWorld();
    return this.vrm.humanoid.getRawBoneNode(name)!.getWorldPosition(new Vector3());
  }
}
