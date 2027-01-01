import { stateOf, type Assets, type World } from '@cgic/psfn-embodiment/worlds';
import type { EmbodimentStage } from '@cgic/psfn-embodiment';
import { looksOf } from './editors/kept-looks.js';
import { modelOf } from './figure.js';
import { unlessAborted } from './one-at-a-time.js';

const isSame = (one: unknown, other: unknown): boolean => one === other || JSON.stringify(one) === JSON.stringify(other);

/** Puts a whole world on the stage. Whoever stood there stays until the new figure can move. `assets` is asked again for things that are added later. */
export async function showWorld(stage: EmbodimentStage, world: World, assets: () => Assets, files: () => World['files'], signal: AbortSignal): Promise<void> {
  const { snapshot: { seat, root: { p: [x, , z], q } }, scene } = world;
  await stage.load(await unlessAborted(signal, modelOf(world, assets())), signal);
  signal.throwIfAborted();
  await stage.setScene(scene, {
    start: { x, z, yaw: 2 * Math.atan2(q[1], q[3]) }, ...(seat !== undefined && { seat }),
    asset: path => readAsset(path, files(), assets()),
  });
  signal.throwIfAborted();
  // Somebody without a skeleton can only be looked at.
  if (stage.abilities) await stage.restore(stateOf(world), signal);
}

function readAsset(path: string, files: World['files'], assets: Assets): Promise<ArrayBuffer> {
  const file = files.find(one => one.ownerKind === 'scene' && one.path === path);
  const bytes = file && assets.get(file.sha256);
  return bytes ? Promise.resolve(bytes) : Promise.reject(new Error(`"${path}" is missing.`));
}

/** Shows only what is different, so that taking back a garment does not move her. */
export async function showChange(stage: EmbodimentStage, before: World, after: World): Promise<void> {
  const [from, to] = [stateOf(before), stateOf(after)];
  const [{ springs: swung }, { springs }] = [looksOf(before), looksOf(after)];
  if (!isSame(swung, springs)) stage.wardrobe?.tune(springs);
  if (!isSame(before.scene, after.scene)) await (await stage.editing()).room.show(after.scene);
  const { garments, shape, pose } = to;
  if (!isSame([from.garments, from.shape], [garments, shape])) await stage.wardrobe?.wear({ garments, shape });
  const placed = (state: typeof to): unknown => [state.root, state.posture, state.seat, state.props];
  if (!isSame(placed(from), placed(to))) await stage.restore(to);
  else if (!isSame(from.pose, pose)) stage.takePose(pose ?? null);
}
