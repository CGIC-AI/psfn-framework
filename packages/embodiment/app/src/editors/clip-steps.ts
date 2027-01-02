import { VIEWER } from '@cgic/psfn-embodiment/actions';
import { LONGEST_CLIP, parseClip, sampleClip, type Clip, type ClipKey, type World } from '@cgic/psfn-embodiment/worlds';
import { freeId } from './names.js';

/** Changes of a motion that is made of poses. Each gives back a whole one, or a reason in words why there is none. */
export type Changed = Clip | string;

/** So many steps are a second. */
export const SECOND = 60;
export const secondsOf = (tick: number): string => `${(tick / SECOND).toFixed(2)} s`;

const checked = (clip: Clip): Changed => parseClip(clip) ?? 'That would be no motion that can be played.';
const sorted = (clip: Clip, keys: readonly ClipKey[]): Changed => checked({ ...clip, keys: [...keys].sort((a, b) => a.tick - b.tick) });

/** How far a key can go: the first one stays at the beginning, and none passes another. */
export function reachOf({ keys, duration }: Clip, index: number): readonly [least: number, most: number] {
  return index === 0 ? [0, 0] : [keys[index - 1]!.tick + 1, (keys[index + 1]?.tick ?? duration + 1) - 1];
}

export function moveKey(clip: Clip, index: number, tick: number): Changed {
  const [least, most] = reachOf(clip, index);
  const to = Math.min(most, Math.max(least, Math.round(tick)));
  return checked({ ...clip, keys: clip.keys.map((key, at) => (at === index ? { ...key, tick: to } : key)) });
}

/** A new key with this pose, and the face she makes at that moment anyway. */
export function addKey(clip: Clip, poses: World['poses'], tick: number, pose: string): Changed {
  if (clip.keys.some(key => key.tick === tick)) return `There is a key at ${secondsOf(tick)} already. Move the mark to another moment first.`;
  const now = sampleClip(clip, poses, tick);
  const expressions = [...now?.expressions ?? []].filter(([, weight]) => weight > 0).map(([id, weight]) => ({ id, weight }));
  return sorted(clip, [...clip.keys, { tick, pose, ...(now?.focus && { focus: now.focus }), expressions }]);
}

/** The same key once more: at the mark, or if a key is there, soon after the first. */
export function copyKey(clip: Clip, index: number, mark: number): Changed {
  const key = clip.keys[index]!;
  const free = (tick: number): boolean => tick <= clip.duration && !clip.keys.some(one => one.tick === tick);
  let tick = mark;
  if (!free(mark)) {
    const end = clip.keys[index + 1]?.tick ?? clip.duration + 1;
    tick = Math.min(key.tick + SECOND / 2, Math.floor((key.tick + end) / 2));
    if (!free(tick)) return 'There is no room for another key after this one.';
  }
  return sorted(clip, [...clip.keys, { ...key, tick }]);
}

export const dropKey = (clip: Clip, index: number): Changed => (
  index === 0 ? 'A motion always begins with a key.' : checked({ ...clip, keys: clip.keys.filter((_, at) => at !== index) }));

/** `focus: undefined` leaves her eyes to her. */
export function changeKey(clip: Clip, index: number, change: Partial<Omit<ClipKey, 'tick'>>): Changed {
  return checked({ ...clip, keys: clip.keys.map((key, at) => {
    if (at !== index) return key;
    const { focus, ...next } = { ...key, ...change };
    return { ...next, ...(focus !== undefined && { focus }) };
  }) });
}

export function setLength(clip: Clip, seconds: number): Changed {
  const duration = Math.round(seconds * SECOND);
  const last = clip.keys.at(-1)!.tick;
  if (duration < last) return `The last key is at ${secondsOf(last)}. Move or delete it first.`;
  if (duration < 1 || duration > LONGEST_CLIP) return `A motion lasts up to ${LONGEST_CLIP / SECOND} seconds.`;
  return checked({ ...clip, duration });
}

export const putClip = (world: World, clip: Clip): World => ({ ...world, clips: world.clips.map(one => (one.id === clip.id ? clip : one)) });
export const addClip = (world: World, clip: Clip): World => ({ ...world, clips: [...world.clips, clip] });

export function renameClip(world: World, from: string, to: string): World {
  const { snapshot, clips } = world;
  const { activity } = snapshot;
  return {
    ...world, clips: clips.map(clip => (clip.id === from ? { ...clip, id: to } : clip)),
    snapshot: activity?.clip === from && !activity.of ? { ...snapshot, activity: { ...activity, clip: to } } : snapshot,
  };
}

/** If she does this by herself right now, she stops. */
export function removeClip(world: World, id: string): World {
  const { activity, ...snapshot } = world.snapshot;
  return { ...world, clips: world.clips.filter(clip => clip.id !== id), snapshot: { ...snapshot, ...(activity && (activity.of || activity.clip !== id) && { activity }) } };
}

/** A world is opened for the next time within a day, in milliseconds, with a motion. The engine takes no longer promise. */
const A_DAY = 24 * 60 * 60_000 - 1000;
/** The motion that she goes on with when the world is opened again, or null for none. */
export function openWith(world: World, clip: string | null, now: number): World {
  const { activity: _before, ...snapshot } = world.snapshot;
  return { ...world, snapshot: clip === null ? snapshot : { ...snapshot, activity: { clip, until: now + A_DAY } } };
}

export const freeClip = (world: World, name: string): string => freeId(name, id => world.clips.some(clip => clip.id === id));

/** What a motion from a file names that this world does not have. */
export function strangeTo({ poses, scene }: World, { keys }: Clip): { readonly poses: readonly string[]; readonly focus: readonly string[] } {
  const anchors = new Set([VIEWER, ...scene.objects.flatMap(object => object.anchors.map(({ id }) => id))]);
  const distinct = (ids: readonly (string | undefined)[], known: (id: string) => boolean): readonly string[] => (
    [...new Set(ids.filter((id): id is string => id !== undefined && !known(id)))]);
  return { poses: distinct(keys.map(({ pose }) => pose), id => poses.has(id)), focus: distinct(keys.map(({ focus }) => focus), id => anchors.has(id)) };
}

/** She looks where she likes wherever the clip wanted one of these. */
export const withoutFocus = (clip: Clip, lost: readonly string[]): Clip => (
  { ...clip, keys: clip.keys.map(({ focus, ...key }) => ({ ...key, ...(focus !== undefined && !lost.includes(focus) && { focus }) })) });
