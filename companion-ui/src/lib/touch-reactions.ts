import type { Reaction } from './embodiment/director.js';
import type { TouchStimulusKind } from './touch-interactions.js';

const HOLD_MS = 2_600;

/** Her first answer to a touch, right where it happened. What it means to her comes back from the conversation. */
export const TOUCH_REACTIONS: Readonly<Record<TouchStimulusKind, Reaction>> = {
  headpat: { expression: 'joy', intensity: 0.55, gaze: 'partner', holdMs: HOLD_MS },
  petting: { expression: 'love', intensity: 0.55, gaze: 'partner', holdMs: HOLD_MS },
  hug: { expression: 'love', intensity: 0.9, gaze: 'partner', pose: 'mood', holdMs: HOLD_MS },
  kiss: { expression: 'embarrassment', intensity: 0.85, gaze: 'partner', pose: 'mood', holdMs: HOLD_MS },
};
