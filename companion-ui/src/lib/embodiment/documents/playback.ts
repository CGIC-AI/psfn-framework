import type { VRMHumanBoneName } from '@pixiv/three-vrm';
import { clamp } from '../ease.js';
import { POSED, type SavedPin, type SavedPose } from '../reach/saved-pose.js';
import type { Clip } from './clip.js';

/** One moment of a clip. */
export interface ClipMoment {
  readonly pose: SavedPose;
  /** An anchor or `viewer`; null leaves her gaze to her. */
  readonly focus: string | null;
  /** What is missing weighs nothing. */
  readonly expressions: ReadonlyMap<string, number>;
}

type Three = SavedPose['hips'];
type Four = NonNullable<SavedPin['turn']>;
const REST: Four = [0, 0, 0, 1];

const mix = (a: number, b: number, share: number): number => a + (b - a) * share;
const between = (a: Three, b: Three, share: number): Three => [mix(a[0], b[0], share), mix(a[1], b[1], share), mix(a[2], b[2], share)];
/** The shorter way round, at an even pace. */
function turned(a: Four, b: Four, share: number): Four {
  const along = a.reduce((sum, one, axis) => sum + one * b[axis]!, 0);
  const angle = Math.acos(Math.min(1, Math.abs(along)));
  // Almost the same: a straight line is as good, and does not divide by nothing.
  const [before, after] = angle < 1e-4 ? [1 - share, share] : [Math.sin((1 - share) * angle) / Math.sin(angle), Math.sin(share * angle) / Math.sin(angle)];
  const mixed = (axis: 0 | 1 | 2 | 3): number => before * a[axis] + (along < 0 ? -after : after) * b[axis];
  const four = [mixed(0), mixed(1), mixed(2), mixed(3)] as const;
  const length = Math.hypot(...four);
  return [four[0] / length, four[1] / length, four[2] / length, four[3] / length];
}

/** The same pose for a figure whose hips are `height` above the ground. A place in the room stays where it is. */
function sized(pose: SavedPose, height: number): SavedPose {
  const scale = height / pose.height;
  if (scale === 1) return pose;
  const longer = ([x, y, z]: Three): Three => [x * scale, y * scale, z * scale];
  return { ...pose, height, hips: longer(pose.hips), pins: pose.pins.map(pin => (pin.frame ? pin : { ...pin, at: longer(pin.at) })) };
}

/** `share` is below 1, so the pins are those of `a`. One that both of them have in the same frame moves along with everything else. */
function blend(a: SavedPose, b: SavedPose, share: number): SavedPose {
  const bones: Partial<Record<VRMHumanBoneName, Four>> = {};
  for (const name of POSED) {
    const [before, after] = [a.bones[name], b.bones[name]];
    if (before || after) bones[name] = turned(before ?? REST, after ?? REST, share);
  }
  const pins = a.pins.map((pin): SavedPin => {
    const next = b.pins.find(({ effector, frame }) => effector === pin.effector && frame === pin.frame);
    if (!next) return pin;
    return { ...pin, at: between(pin.at, next.at, share), ...(pin.turn && { turn: next.turn ? turned(pin.turn, next.turn, share) : pin.turn }) };
  });
  return { ...a, hips: between(a.hips, b.hips, share), bones, pins };
}

/**
 * The clip at this step, which may lie between two whole ones. It depends on nothing else, so scrubbing back and forth
 * shows the same as playing. Her limbs still have to be solved for it, and her hair to start from rest after a jump.
 * Null when a pose is missing.
 */
export function sampleClip({ duration, keys }: Clip, poses: ReadonlyMap<string, SavedPose>, tick: number): ClipMoment | null {
  const at = clamp(tick, 0, duration);
  const index = keys.filter(key => key.tick <= at).length - 1;
  const [key, next] = [keys[index], keys[index + 1]];
  const first = poses.get(keys[0]?.pose ?? '');
  const pose = poses.get(key?.pose ?? '');
  const other = poses.get(next?.pose ?? '');
  if (!key || !first || !pose || (next && !other)) return null;
  const share = next ? (at - key.tick) / (next.tick - key.tick) : 0;
  const weights = new Map(key.expressions.map(({ id, weight }) => [id, weight * (1 - share)]));
  if (share > 0) for (const { id, weight } of next!.expressions) weights.set(id, (weights.get(id) ?? 0) + weight * share);
  const here = sized(pose, first.height);
  return { pose: share > 0 ? blend(here, sized(other!, first.height), share) : here, focus: key.focus ?? null, expressions: weights };
}
