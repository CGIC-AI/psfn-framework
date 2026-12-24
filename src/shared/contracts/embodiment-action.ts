import { isCanonicalIsoTimestamp, isRecord, isRfc4122Uuid } from '../utils/types.js';

/**
 * What her body does (bead psfn-framework-h4fp.19): the one event every screen
 * that draws her follows. She chose it with her `embody` tool, or it follows
 * from how she feels.
 *
 * Everything in it is a word from the lists below or a number. No sentence, no
 * reason and no private state can travel in it. The browser imports this file
 * too, so it must stay free of server modules.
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

/** `mood` is the full-body posture of the expression. */
export const EMBODIMENT_POSES = ['mood', 'listening', 'thinking', 'idle'] as const;

export type EmbodimentPose = typeof EMBODIMENT_POSES[number];

/** `chosen`: she did it on purpose. `automatic`: it follows from her emotional state. */
export const EMBODIMENT_PROVENANCES = ['chosen', 'automatic'] as const;

export type EmbodimentProvenance = typeof EMBODIMENT_PROVENANCES[number];

/** Bounds of `holdMs`. */
export const EMBODIMENT_HOLD_MS = Object.freeze({ shortest: 500, longest: 30_000 });

/**
 * How a screen reads it:
 * - `automatic` sets her resting expression. It stays until the next event;
 *   `holdMs` ends only the pose.
 * - `chosen` lies on top of that for `holdMs`. Then her body returns to the
 *   resting expression, which is `neutral` before the first automatic event.
 * - The newest event replaces the one before it. A gesture plays once.
 */
export interface EmbodimentActionPayload {
  id: string;
  provenance: EmbodimentProvenance;
  expression: EmbodimentExpression;
  /** `[0, 1]`, two decimals. */
  intensity: number;
  gesture?: EmbodimentGesture;
  gaze?: EmbodimentGaze;
  pose?: EmbodimentPose;
  holdMs: number;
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
  const holdMs = numberWithin(
    value.holdMs, 'holdMs', EMBODIMENT_HOLD_MS.shortest, EMBODIMENT_HOLD_MS.longest,
  );
  if (!Number.isInteger(holdMs)) throw new Error('embodiment.action: holdMs must be whole milliseconds');
  return {
    id: value.id,
    provenance: word(value.provenance, 'provenance', EMBODIMENT_PROVENANCES),
    expression: word(value.expression, 'expression', EMBODIMENT_EXPRESSIONS),
    intensity: Math.round(numberWithin(value.intensity, 'intensity', 0, 1) * 100) / 100,
    ...(value.gesture !== undefined
      ? { gesture: word(value.gesture, 'gesture', EMBODIMENT_GESTURES) }
      : {}),
    ...(value.gaze !== undefined ? { gaze: word(value.gaze, 'gaze', EMBODIMENT_GAZES) } : {}),
    ...(value.pose !== undefined ? { pose: word(value.pose, 'pose', EMBODIMENT_POSES) } : {}),
    holdMs,
    timestamp: value.timestamp,
  };
}
