import type { Reaction } from './embodiment/director.js';
import type { TouchStimulusKind } from './touch-interactions.js';

const HOLD_MS = 2_600;

/** Her first answer to a touch, right where it happened. What it means to her comes back from the conversation. */
export const TOUCH_REACTIONS: Readonly<Record<TouchStimulusKind, Reaction>> = {
  // Ears lie down flat under a hand.
  headpat: { expression: 'joy', intensity: 0.55, gaze: 'partner', ears: 'flat', tail: 'wag', holdMs: HOLD_MS },
  petting: { expression: 'love', intensity: 0.55, gaze: 'partner', ears: 'flat', tail: 'curl', holdMs: HOLD_MS },
  hug: { expression: 'love', intensity: 0.9, gaze: 'partner', pose: 'mood', tail: 'curl', holdMs: HOLD_MS },
  kiss: { expression: 'embarrassment', intensity: 0.85, gaze: 'partner', pose: 'mood', ears: 'back', tail: 'up', holdMs: HOLD_MS },
};
