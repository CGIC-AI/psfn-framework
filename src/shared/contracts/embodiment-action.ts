import { isCanonicalIsoTimestamp, isRecord, isRfc4122Uuid } from '../utils/types.js';

/**
 * What her body does (bead psfn-framework-h4fp.19): the one event every screen
 * that draws her follows. She chose it with her `embody` tool, or it follows
 * from how she feels.
 *
 * Everything in it is a word from the lists below, a number, or the short name
 * of a motion in her avatar. No sentence, no reason and no private state can
 * travel in it. The browser imports this file too, so it must stay free of
 * server modules.
 *
 * A screen may be older than the gateway, and it refuses a whole event with a
 * word it does not know. So a new word never goes into a field that exists:
 * whatever is new comes as a new optional field, which an old screen drops.
 */

export const EMBODIMENT_EXPRESSIONS = [
  'neutral',
  'admiration',
  'amusement',
  'anger',
  'annoyance',
  'approval',
  'caring',
  'confusion',
  'curiosity',
  'desire',
  'disappointment',
  'disapproval',
  'disgust',
  'embarrassment',
  'excitement',
  'fear',
  'gratitude',
  'grief',
  'joy',
  'love',
  'nervousness',
  'optimism',
  'pride',
  'realization',
  'relief',
  'remorse',
  'sadness',
  'surprise',
] as const;

export type EmbodimentExpression = typeof EMBODIMENT_EXPRESSIONS[number];

export const EMBODIMENT_GESTURES = [
  'wave',
  'nod',
  'head_shake',
  'shrug',
  'celebrate',
  'reach',
  'offer',
  'thanks',
  'laugh',
  'startle',
] as const;

export type EmbodimentGesture = typeof EMBODIMENT_GESTURES[number];

export const EMBODIMENT_GAZES = ['partner', 'away', 'down', 'up', 'wander'] as const;

export type EmbodimentGaze = typeof EMBODIMENT_GAZES[number];

/**
 * `mood` is the full-body posture of the expression. She takes it once, and only her face keeps the expression. The
 * others last as long as the hold.
 */
export const EMBODIMENT_POSES = ['mood', 'listening', 'thinking', 'idle'] as const;

export type EmbodimentPose = typeof EMBODIMENT_POSES[number];

/** What she does with her ears on top of what her feelings do with them. A twitch happens once. */
export const EMBODIMENT_EARS = ['up', 'back', 'flat', 'droop', 'twitch'] as const;

export type EmbodimentEars = typeof EMBODIMENT_EARS[number];

export const EMBODIMENT_TAILS = ['sway', 'swish', 'wag', 'curl', 'up', 'low', 'still'] as const;

export type EmbodimentTail = typeof EMBODIMENT_TAILS[number];

/** What she does with her eyelids. She goes on blinking over `half`, more slowly. */
export const EMBODIMENT_EYES = ['half', 'closed'] as const;

export type EmbodimentEyes = typeof EMBODIMENT_EYES[number];

/** Blood in her cheeks, at least as much as her feelings bring there. */
export const EMBODIMENT_BLUSHES = ['light', 'deep'] as const;

export type EmbodimentBlush = typeof EMBODIMENT_BLUSHES[number];

/** The picture behind her on the screen. It says nothing about where she or the person is. */
export const EMBODIMENT_BACKDROPS = ['apartment', 'studio'] as const;

export const EMBODIMENT_LIGHTS = ['day', 'sunset', 'evening', 'night'] as const;

export type EmbodimentLight = typeof EMBODIMENT_LIGHTS[number];

/** The name of a model or a motion in an avatar. */
export const AVATAR_LABEL = /^[a-z0-9][a-z0-9_-]{0,63}$/u;

/** `chosen`: she did it on purpose. `automatic`: it follows from her emotional state. */
const PROVENANCES = ['chosen', 'automatic'] as const;

/** Bounds of `holdMs`. */
export const EMBODIMENT_HOLD_MS = Object.freeze({ shortest: 500, longest: 30_000 });

/** Bounds of `keepMs`. */
export const EMBODIMENT_KEEP_MS = Object.freeze({ shortest: 30_001, longest: 3_600_000 });

/**
 * How a screen reads it:
 * - `automatic` sets her resting expression. It stays until the next event;
 *   `holdMs` ends only the pose.
 * - `chosen` lies on top of that for `holdMs`. Then her body returns to the
 *   resting expression, which is `neutral` before the first automatic event.
 * - `keepMs` is there when she holds it for longer than `holdMs` can say. It
 *   counts instead of `holdMs`, which is then at its longest for old screens.
 * - The newest event replaces the one before it. A gesture plays once. So does a
 *   `motion`, unless her avatar says that it loops: then it lasts with the hold.
 * - `backdrop` and `light` are not part of the hold. They stay until she or the
 *   person at the screen picks something else; the newest pick wins.
 * - A screen that connects again may get the same event again, by its `id`. What
 *   happens once does not happen again.
 */
export interface EmbodimentActionPayload {
  id: string;
  provenance: typeof PROVENANCES[number];
  expression: EmbodimentExpression;
  /** `[0, 1]`, two decimals. */
  intensity: number;
  gesture?: EmbodimentGesture;
  gaze?: EmbodimentGaze;
  pose?: EmbodimentPose;
  ears?: EmbodimentEars;
  tail?: EmbodimentTail;
  eyes?: EmbodimentEyes;
  blush?: EmbodimentBlush;
  /** The id of a motion in her avatar. A screen without it ignores it. */
  motion?: string;
  backdrop?: typeof EMBODIMENT_BACKDROPS[number];
  light?: EmbodimentLight;
  holdMs: number;
  keepMs?: number;
  /** ISO timestamp. */
  timestamp: string;
}

function word<const Word extends string>(value: unknown, field: string, words: readonly Word[]): Word {
  if (!words.includes(value as Word)) {
    throw new Error(`embodiment.action: ${field} must be one of ${words.join(', ')}`);
  }
  return value as Word;
}

function numberWithin(value: unknown, field: string, lowest: number, highest: number): number {
  if (typeof value !== 'number' || !(value >= lowest && value <= highest)) {
    throw new Error(`embodiment.action: ${field} must be a number from ${lowest} to ${highest}`);
  }
  return value;
}

function milliseconds(
  value: unknown, field: string, { shortest, longest }: Readonly<{ shortest: number; longest: number }>,
): number {
  const time = numberWithin(value, field, shortest, longest);
  if (!Number.isInteger(time)) throw new Error(`embodiment.action: ${field} must be whole milliseconds`);
  return time;
}

function motionId(value: unknown): string {
  if (typeof value !== 'string' || !AVATAR_LABEL.test(value)) {
    throw new Error('embodiment.action: motion must be the short name of a motion');
  }
  return value;
}

/**
 * The only way to make or accept an action: rebuilds it field by field and
 * drops whatever else the value carries. Throws on anything outside the
 * contract, so it holds at every process boundary it crosses.
 */
export function parseEmbodimentAction(value: unknown): EmbodimentActionPayload {
  if (!isRecord(value)) throw new Error('embodiment.action: payload must be an object');
  if (!isRfc4122Uuid(value.id)) throw new Error('embodiment.action: id must be a UUID');
  if (!isCanonicalIsoTimestamp(value.timestamp)) {
    throw new Error('embodiment.action: timestamp must be an ISO timestamp');
  }
  const holdMs = milliseconds(value.holdMs, 'holdMs', EMBODIMENT_HOLD_MS);
  return {
    id: value.id,
    provenance: word(value.provenance, 'provenance', PROVENANCES),
    expression: word(value.expression, 'expression', EMBODIMENT_EXPRESSIONS),
    intensity: Math.round(numberWithin(value.intensity, 'intensity', 0, 1) * 100) / 100,
    ...(value.gesture !== undefined
      ? { gesture: word(value.gesture, 'gesture', EMBODIMENT_GESTURES) }
      : {}),
    ...(value.gaze !== undefined ? { gaze: word(value.gaze, 'gaze', EMBODIMENT_GAZES) } : {}),
    ...(value.pose !== undefined ? { pose: word(value.pose, 'pose', EMBODIMENT_POSES) } : {}),
    ...(value.ears !== undefined ? { ears: word(value.ears, 'ears', EMBODIMENT_EARS) } : {}),
    ...(value.tail !== undefined ? { tail: word(value.tail, 'tail', EMBODIMENT_TAILS) } : {}),
    ...(value.eyes !== undefined ? { eyes: word(value.eyes, 'eyes', EMBODIMENT_EYES) } : {}),
    ...(value.blush !== undefined ? { blush: word(value.blush, 'blush', EMBODIMENT_BLUSHES) } : {}),
    ...(value.motion !== undefined ? { motion: motionId(value.motion) } : {}),
    ...(value.backdrop !== undefined
      ? { backdrop: word(value.backdrop, 'backdrop', EMBODIMENT_BACKDROPS) }
      : {}),
    ...(value.light !== undefined ? { light: word(value.light, 'light', EMBODIMENT_LIGHTS) } : {}),
    holdMs,
    ...(value.keepMs !== undefined
      ? { keepMs: milliseconds(value.keepMs, 'keepMs', EMBODIMENT_KEEP_MS) }
      : {}),
    timestamp: value.timestamp,
  };
}
