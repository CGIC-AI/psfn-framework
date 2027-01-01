import { VIEWER } from '../actions/catalog.js';
import type { SavedPose } from '../reach/saved-pose.js';
import { within } from '../world/place.js';
import type { Scene, SceneAnchor, Transform } from '../world/scene.js';
import type { AvatarDocument } from './avatar.js';
import type { Clip } from './clip.js';
import type { Kind } from './read.js';
import type { Snapshot } from './snapshot.js';
import type { FileRef } from './transfer.js';

/** `mayShare`: somebody has said that this file may be passed on. Without that an archive only names it. */
export type WorldFile = FileRef & { readonly mayShare: boolean };

/** Everything that is saved together. Whoever changes it makes a new one. */
export interface World {
  readonly snapshot: Snapshot;
  readonly avatar: AvatarDocument;
  readonly scene: Scene;
  /** By id. */
  readonly poses: ReadonlyMap<string, SavedPose>;
  readonly clips: readonly Clip[];
  readonly files: readonly WorldFile[];
}

/** Somebody who names something else. `at` is the field, and for a key of a clip its step. */
export interface Reference { readonly by: Kind | 'snapshot' | 'file'; readonly id: string; readonly at: string; readonly to: string }

function anchorIn(scene: Scene, id: string): SceneAnchor | undefined {
  return scene.objects.flatMap(({ anchors }) => anchors).find(anchor => anchor.id === id);
}

/** Every reference that leads nowhere, or to something that cannot do what is asked of it. */
export function brokenReferences({ snapshot, avatar, scene, poses, clips, files }: World): readonly Reference[] {
  const broken: Reference[] = [];
  const check = (right: boolean, by: Reference['by'], id: string, at: string, to: string): void => { if (!right) broken.push({ by, id, at, to }); };
  const now = (right: boolean, at: string, to: string): void => { check(right, 'snapshot', 'snapshot', at, to); };
  now(snapshot.avatar === avatar.id, 'avatar', snapshot.avatar);
  now(snapshot.scene === scene.id, 'scene', snapshot.scene);
  if (snapshot.seat) now(anchorIn(scene, snapshot.seat)?.kind === 'seat', 'seat', snapshot.seat);
  if (snapshot.pose) now(poses.has(snapshot.pose), 'pose', snapshot.pose);
  for (const { id } of snapshot.props) now(scene.objects.some(object => object.id === id && object.mass > 0), 'props', id);
  // A motion of her package stands in its files, and is looked up there when she begins it.
  if (snapshot.activity && !snapshot.activity.of) now(clips.some(({ id }) => id === snapshot.activity!.clip), 'activity', snapshot.activity.clip);
  clips.forEach((clip, index) => {
    check(clips.findIndex(({ id }) => id === clip.id) === index, 'clip', clip.id, 'id', clip.id);
    for (const { tick, pose, focus } of clip.keys) {
      check(poses.has(pose), 'clip', clip.id, `${tick} pose`, pose);
      if (focus) check(focus === VIEWER || Boolean(anchorIn(scene, focus)), 'clip', clip.id, `${tick} focus`, focus);
    }
  });
  const has = (kind: FileRef['ownerKind'], path: string, sha256?: string): boolean =>
    files.some(file => file.ownerKind === kind && file.path === path && (sha256 === undefined || file.sha256 === sha256));
  for (const { path, sha256 } of avatar.files) check(has('avatar', path, sha256), 'avatar', avatar.id, 'files', path);
  for (const { id, asset } of scene.objects) if (asset) check(has('scene', asset), 'scene', id, 'asset', asset);
  for (const { ownerKind, ownerId, path } of files) check(ownerId === (ownerKind === 'avatar' ? avatar : scene).id, 'file', path, 'owner', ownerId);
  return broken;
}

/** Where her root belongs in this room: on the floor below her seat while she sits, or else where she was saved. */
export function rootOf({ root, seat }: Snapshot, scene: Scene): Transform {
  const object = scene.objects.find(({ anchors }) => anchors.some(({ id }) => id === seat));
  if (!seat || !object) return root;
  const { p: [x, , z], q } = within(object.world, anchorIn(scene, seat)!.local);
  return { p: [x, 0, z], q };
}
