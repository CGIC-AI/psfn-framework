import type { TouchAnswer } from './avatar-interactions.js';
import type { Reaction } from './embodiment/director.js';

const HOLD_MS = 2_600;
const SHORT_MS = 1_400;

/** Her first answer to a touch, right where it happened. What it means to her comes back from the conversation. */
export const TOUCH_REACTIONS: Readonly<Record<TouchAnswer, Reaction>> = {
  // Ears lie down flat under a hand.
  headpat: { expression: 'joy', intensity: 0.55, gaze: 'partner', ears: 'flat', tail: 'wag', holdMs: HOLD_MS },
  petting: { expression: 'love', intensity: 0.55, gaze: 'partner', ears: 'flat', tail: 'curl', holdMs: HOLD_MS },
  hug: { expression: 'love', intensity: 0.9, gaze: 'partner', pose: 'mood', tail: 'curl', holdMs: HOLD_MS },
  kiss: { expression: 'embarrassment', intensity: 0.85, gaze: 'partner', pose: 'mood', ears: 'back', tail: 'up', holdMs: HOLD_MS },
  hold: { expression: 'caring', intensity: 0.7, gaze: 'partner', tail: 'sway', holdMs: HOLD_MS },
  poke: { expression: 'surprise', intensity: 0.45, gaze: 'partner', ears: 'twitch', tail: 'swish', holdMs: SHORT_MS },
  twitch: { expression: 'amusement', intensity: 0.35, gaze: 'partner', ears: 'twitch', holdMs: SHORT_MS },
  glance: { expression: 'curiosity', intensity: 0.25, gaze: 'partner', holdMs: SHORT_MS },
};

/** `again`: the same touch goes on. She keeps the answer, and does not begin the movements anew that she makes once. */
export function touchReaction(answer: TouchAnswer, again = false): Reaction {
  const reaction = TOUCH_REACTIONS[answer];
  return again ? { ...reaction, pose: undefined } : reaction;
}
