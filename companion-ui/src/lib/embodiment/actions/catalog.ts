import { asObject } from '../json.js';

/** She acts in steps of 1/60 s. Every duration becomes whole steps, rounded up. */
export const ticksFor = (milliseconds: number): number => Math.ceil(milliseconds * 60 / 1000);

/** What an action holds on to while it lasts. Two actions never share one. */
export const CLAIMS = ['base', 'gaze', 'face', 'voice', 'leftArm', 'rightArm'] as const;
export type Claim = typeof CLAIMS[number];

/** Left and right are hers, not those of whoever watches. */
export type Hand = 'left' | 'right';
export type GestureHand = Hand | 'both';
/** `caption` shows the line; `sound` is played by the host, which reports how far it is. */
export type SayMode = 'caption' | 'sound';

/** Metres in the space the stage stands in, y up. */
export interface Point { readonly x: number; readonly y: number; readonly z: number }
/** The person who watches. A target without coordinates. */
export const VIEWER = 'viewer';
/** `viewer`, the id of an advertised anchor, or a point. */
export type Target = string | Point;

interface Actions {
  lookAt: { readonly target: Target; readonly durationMs: number };
  express: { readonly name: string; /** 0 to 1. */ readonly weight: number; readonly durationMs: number };
  gesture: { readonly name: string; readonly hand: GestureHand };
  say: { readonly text: string; readonly mode: SayMode };
  reach: { readonly hand: Hand; readonly target: Target; readonly durationMs: number };
  /** Walks to an anchor of the kind `approach`, and turns the way it looks. */
  moveTo: { readonly target: string };
  /** On an anchor of the kind `seat`. She walks there first. */
  sit: { readonly target: string };
  stand: Readonly<Record<never, never>>;
  /** Takes a thing by an anchor of the kind `grip`. It stays in her hand afterwards. */
  pickUp: { readonly hand: Hand; readonly target: string };
  /** Puts what that hand holds on an anchor of the kind `surface`. */
  place: { readonly hand: Hand; readonly target: string };
}
export type ActionName = keyof Actions;
/** One request. The id is the caller's own and is used once in a session. */
export type Command = { [Name in ActionName]: { readonly id: string; readonly action: Name } & Actions[Name] }[ActionName];

export type RefusalReason = 'unsupported' | 'busy' | 'missingTarget' | 'audioUnavailable' | 'localStop';
export type FailureReason = 'unsupported' | 'missingTarget' | 'blocked' | 'unreachable' | 'timeout' | 'audioUnavailable' | 'streamError';
export type CancelReason = 'interrupted' | 'localStop' | 'disconnected';

/** One step in the life of a command. Nothing follows `rejected`, `succeeded`, `failed` or `cancelled`. */
export type ActionResult = { readonly id: string; readonly tick: number } & (
  | { readonly status: 'accepted' | 'running' | 'succeeded' }
  | { readonly status: 'rejected'; readonly reason: RefusalReason }
  | { readonly status: 'failed'; readonly reason: FailureReason }
  | { readonly status: 'cancelled'; readonly reason: CancelReason }
);

/** A place she can look at or reach for. */
export interface Anchor { readonly id: string; readonly kind: string }

/** What this figure can do here and now. An empty list means: not at all. */
export interface Abilities {
  readonly lookAt: readonly ('viewer' | 'anchor' | 'point')[];
  readonly expressions: readonly string[];
  readonly gestures: readonly { readonly name: string; readonly hands: readonly GestureHand[] }[];
  readonly say: readonly SayMode[];
  /** To an anchor or a point. */
  readonly reach: readonly Hand[];
  readonly moveTo: boolean;
  readonly sit: boolean;
  readonly stand: boolean;
  readonly pickUp: readonly Hand[];
  readonly place: readonly Hand[];
}

/*
 * The specification names limits for frames, ids and commands. Its schema files were not supplied, so the other bounds
 * in this file are ours, and so are the mode `sound` where the specification streams `pcm`, gestures of both hands,
 * and points as targets. All anchors that a room may have fit into one frame of 16 KiB together with everything that
 * changes, because their kinds are short words; names of expressions and gestures take what is left.
 */
export const LIMITS = { names: 48, anchors: 127, kind: 16, textPoints: 1000, holdMs: 60_000, metres: 100 } as const;
const WORD = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u;
export const isWord = (value: unknown): value is string => typeof value === 'string' && WORD.test(value);

const sorted = (names: Iterable<string>): string[] => [...new Set(names)].filter(isWord).sort().slice(0, LIMITS.names);

/** What may be promised of it: names that fit the protocol, in a fixed order, and no more than fit one frame. */
export function advertise(able: Abilities): Abilities {
  return {
    lookAt: able.lookAt,
    expressions: sorted(able.expressions),
    gestures: sorted(able.gestures.map(({ name }) => name))
      .map(name => ({ name, hands: able.gestures.find(gesture => gesture.name === name)!.hands })),
    say: able.say,
    reach: able.reach, moveTo: able.moveTo, sit: able.sit, stand: able.stand, pickUp: able.pickUp, place: able.place,
  };
}

/** All of a room. The person watching is always there as well and needs no entry. */
export const advertiseAnchors = (anchors: readonly Anchor[]): Anchor[] =>
  anchors.filter(({ id, kind }) => id !== VIEWER && isWord(id) && isWord(kind) && kind.length <= LIMITS.kind).slice(0, LIMITS.anchors).map(({ id, kind }) => ({ id, kind }));

/** Exactly these keys, no more and no fewer. */
export function hasKeys(value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

const isWithin = (value: unknown, low: number, high: number): boolean => typeof value === 'number' && value >= low && value <= high;
const isHold = (value: unknown): boolean => Number.isInteger(value) && isWithin(value, 1, LIMITS.holdMs);
const isHand = (value: unknown): boolean => value === 'left' || value === 'right';

function isTarget(value: unknown): boolean {
  if (typeof value === 'string') return isWord(value);
  const point = asObject(value);
  return point !== null && hasKeys(point, ['x', 'y', 'z']) && Object.values(point).every(at => isWithin(at, -LIMITS.metres, LIMITS.metres));
}

const FIELDS: { readonly [Name in ActionName]: Readonly<Record<keyof Actions[Name], (value: unknown) => boolean>> } = {
  lookAt: { target: isTarget, durationMs: isHold },
  express: { name: isWord, weight: value => isWithin(value, 0, 1), durationMs: isHold },
  gesture: { name: isWord, hand: value => isHand(value) || value === 'both' },
  say: {
    text: value => typeof value === 'string' && value.trim() !== '' && [...value].length <= LIMITS.textPoints,
    mode: value => value === 'caption' || value === 'sound',
  },
  reach: { hand: isHand, target: isTarget, durationMs: isHold },
  moveTo: { target: isWord },
  sit: { target: isWord },
  stand: {},
  pickUp: { hand: isHand, target: isWord },
  place: { hand: isHand, target: isWord },
};

export type ParsedCommand =
  | { readonly kind: 'command'; readonly command: Command }
  /** Well formed, but of an action this engine does not know. */
  | { readonly kind: 'unknown'; readonly id: string }
  | { readonly kind: 'malformed' };

/** Nothing is converted, completed or dropped: a command is right as it stands, or it is none. */
export function parseCommand(value: unknown): ParsedCommand {
  const body = asObject(value);
  if (!body || !isWord(body.id) || !isWord(body.action)) return { kind: 'malformed' };
  if (!Object.hasOwn(FIELDS, body.action)) return { kind: 'unknown', id: body.id };
  const fields = Object.entries<(value: unknown) => boolean>(FIELDS[body.action as ActionName]);
  const right = hasKeys(body, ['id', 'action', ...fields.map(([key]) => key)]) && fields.every(([key, fits]) => fits(body[key]));
  // A copy, so that nobody changes a command under way.
  return right ? { kind: 'command', command: structuredClone(body) as unknown as Command } : { kind: 'malformed' };
}

const ARMS: Readonly<Record<GestureHand, readonly Claim[]>> = { left: ['leftArm'], right: ['rightArm'], both: ['leftArm', 'rightArm'] };

export function claimsOf(command: Command): readonly Claim[] {
  switch (command.action) {
    case 'lookAt': return ['gaze'];
    case 'express': return ['face'];
    case 'say': return ['voice'];
    case 'gesture':
    case 'reach': return ARMS[command.hand];
    case 'moveTo': return ['base'];
    case 'sit':
    case 'stand': return ['base', ...ARMS.both];
    case 'pickUp':
    case 'place': return ['base', ...ARMS[command.hand]];
  }
}

/** Steps from being accepted until it has to be over. */
export function deadlineOf(command: Command): number {
  switch (command.action) {
    case 'lookAt':
    case 'express':
    case 'reach': return ticksFor(3000 + command.durationMs);
    case 'gesture': return ticksFor(10_000);
    case 'say': return ticksFor(65_000);
    case 'moveTo': return ticksFor(15_000);
    case 'sit': return ticksFor(20_000);
    // It takes her 3.5 s, and a body that is drawn too rarely falls behind this clock.
    case 'stand': return ticksFor(6000);
    case 'pickUp':
    case 'place': return ticksFor(5000);
  }
}

/** Actions that go only to anchors of one kind. */
const KINDS = { moveTo: 'approach', sit: 'seat', pickUp: 'grip', place: 'surface' } as const;

/** Whether the anchor that this command needs is there. True also for one that needs none. */
export function isTargetThere(command: Command, anchors: readonly Anchor[]): boolean {
  const there = (target: string, kind?: string): boolean => anchors.some(one => one.id === target && (kind === undefined || one.kind === kind));
  switch (command.action) {
    case 'lookAt': return typeof command.target === 'object' || command.target === VIEWER || there(command.target);
    // `viewer` has no place a hand could go to.
    case 'reach': return typeof command.target === 'object' || there(command.target);
    case 'moveTo':
    case 'sit':
    case 'pickUp':
    case 'place': return there(command.target, KINDS[command.action]);
    default: return true;
  }
}

/** Why this figure cannot do it at all; null when it can. */
export function refusalOf(command: Command, able: Abilities, anchors: readonly Anchor[]): RefusalReason | null {
  const allowed = ((): boolean => {
    switch (command.action) {
      case 'lookAt': return able.lookAt.includes(typeof command.target === 'object' ? 'point' : command.target === VIEWER ? 'viewer' : 'anchor');
      case 'express': return able.expressions.includes(command.name);
      case 'gesture': return able.gestures.some(({ name, hands }) => name === command.name && hands.includes(command.hand));
      case 'say': return able.say.includes(command.mode);
      case 'moveTo':
      case 'sit':
      case 'stand': return able[command.action];
      case 'reach':
      case 'pickUp':
      case 'place': return able[command.action].includes(command.hand);
    }
  })();
  if (!allowed) return command.action === 'say' && command.mode === 'sound' ? 'audioUnavailable' : 'unsupported';
  return isTargetThere(command, anchors) ? null : 'missingTarget';
}
