import { asObject } from '../json.js';
import { isId, parseTransform, SCENE_LIMITS, type Scene, type Transform } from '../world/scene.js';
import { fields, isTime, list } from './read.js';

export const SNAPSHOT_SCHEMA = 'psfn.snapshot/1';
/** Only what she can keep up: nobody is saved in the middle of a step. */
const POSTURES = ['standing', 'seated'] as const;
const SNAPSHOT_LIMITS = { garments: 32, sliders: 64 } as const;

/** Where a thing that can be carried stands, when it is not where the room has it. */
export interface PropPlace { readonly id: string; readonly world: Transform }
/** What she does by herself, until the clock on the wall says so. */
export interface Activity { readonly clip: string; readonly until: number }

/**
 * How a world is right now. Movements, speeds, touches, words and connections are never part of it, and something she
 * still holds is meant where it last stood. Which revision it belongs to is written beside it, so that the same state
 * is the same file in every world.
 */
export interface Snapshot {
  readonly schema: typeof SNAPSHOT_SCHEMA;
  readonly avatar: string;
  readonly scene: string;
  /** Where she stands, and where she looks: +z of it. While she sits, the seat decides; see `rootOf`. */
  readonly root: Transform;
  readonly posture: typeof POSTURES[number];
  /** The anchor she sits on, exactly while she is seated. */
  readonly seat?: string;
  /** The saved pose that she holds instead of her own movements. */
  readonly pose?: string;
  /** What she wears over her base layer, and how her sliders stand. Their names are those of her package. */
  readonly garments: readonly string[];
  readonly shape: Readonly<Record<string, number>>;
  readonly props: readonly PropPlace[];
  readonly activity?: Activity;
}

function parseShape(value: unknown): Readonly<Record<string, number>> | null {
  const entries = Object.entries(asObject(value) ?? { '': null });
  const right = entries.length <= SNAPSHOT_LIMITS.sliders
    && entries.every(([id, at]) => isId(id) && typeof at === 'number' && Math.abs(at) <= 1);
  return right ? Object.fromEntries(entries) as Record<string, number> : null;
}
function parseProp(value: unknown): PropPlace | null {
  const prop = fields(value, ['id', 'world']);
  const world = parseTransform(prop?.world);
  return prop && isId(prop.id) && world ? { id: prop.id, world } : null;
}
function parseActivity(value: unknown): Activity | null {
  const activity = fields(value, ['clip', 'until']);
  return activity && isId(activity.clip) && isTime(activity.until) ? { clip: activity.clip, until: activity.until } : null;
}

export function parseSnapshot(value: unknown): Snapshot | null {
  const file = fields(value, ['schema', 'avatar', 'scene', 'root', 'posture', 'garments', 'shape', 'props'], ['seat', 'pose', 'activity']);
  if (!file || file.schema !== SNAPSHOT_SCHEMA || !isId(file.avatar) || !isId(file.scene)) return null;
  const { avatar, scene, seat, pose } = file;
  const root = parseTransform(file.root);
  const posture = POSTURES.find(one => one === file.posture);
  const garments = list(file.garments, SNAPSHOT_LIMITS.garments, one => (isId(one) ? one : null), one => one);
  const shape = parseShape(file.shape);
  const props = list(file.props, SCENE_LIMITS.objects, parseProp, one => one.id);
  if (!root || !posture || !garments || !shape || !props) return null;
  if ((seat !== undefined) !== (posture === 'seated') || (seat !== undefined && !isId(seat)) || (pose !== undefined && !isId(pose))) return null;
  const activity = file.activity === undefined ? undefined : parseActivity(file.activity);
  if (activity === null) return null;
  return {
    schema: SNAPSHOT_SCHEMA, avatar, scene, root, posture, ...(seat !== undefined && { seat }), ...(pose !== undefined && { pose }),
    garments, shape, props, ...(activity && { activity }),
  };
}

/** A world nobody has lived in yet. */
export const firstSnapshot = (avatar: string, scene: Scene): Snapshot => ({
  schema: SNAPSHOT_SCHEMA, avatar, scene: scene.id, root: scene.spawn, posture: 'standing', garments: [], shape: {}, props: [],
});

/** An activity planned for longer than this is a mistake, in milliseconds. */
const LONGEST_ACTIVITY = 24 * 60 * 60_000;
/** Clocks of two devices differ by this much without anybody having to hear of it. */
const DRIFT = 60_000;
/** A world that was left alone for longer than this has rather met a clock that is wrong. */
const LONGEST_ABSENCE = 366 * LONGEST_ACTIVITY;

export interface Resumed {
  readonly snapshot: Snapshot;
  /** What she did is over, and is gone from the snapshot. Save it, and nobody hears of it again. */
  readonly expired: boolean;
  /** The clock has gone back since the save, or too far ahead. */
  readonly clockWrong: boolean;
}

/** Comes back to a world that was saved at `savedAt`. Nothing is made up about the time in between. */
export function resume(snapshot: Snapshot, savedAt: number, now: number): Resumed {
  const away = now - savedAt;
  const clockWrong = away < -DRIFT || away > LONGEST_ABSENCE;
  const { activity, ...rest } = snapshot;
  const expired = activity !== undefined && savedAt + Math.min(LONGEST_ABSENCE, Math.max(0, away)) >= activity.until;
  return { snapshot: expired ? rest : snapshot, expired, clockWrong };
}
