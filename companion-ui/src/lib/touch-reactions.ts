import type { TouchAnswer } from './avatar-interactions.js';
import type { Reaction } from './embodiment/director.js';
import type { TouchRegion } from './touch-interactions.js';

const HOLD_MS = 2_600;
const SHORT_MS = 1_400;
/** So long a touch has to go on before she melts. */
const MELTS_MS = 6_000;

export interface FeltTouch {
  readonly kind: TouchAnswer;
  /** Unknown for a touch that a button stands for. */
  readonly region?: TouchRegion;
  /** How long it has lasted by now. */
  readonly durationMs?: number;
  /** The same touch goes on, or has just ended. */
  readonly again?: boolean;
}

/** Her first answer to a touch, right where it happened. What it means to her comes back from the conversation. */
const ANSWERS: Readonly<Record<TouchAnswer, Reaction>> = {
  // Ears lie down flat under a hand.
  headpat: { expression: 'joy', intensity: 0.55, gaze: 'partner', ears: 'flat', tail: 'wag', holdMs: HOLD_MS },
  petting: { expression: 'love', intensity: 0.55, gaze: 'partner', ears: 'flat', tail: 'curl', holdMs: HOLD_MS },
  hug: { expression: 'love', intensity: 0.9, gaze: 'partner', pose: 'mood', tail: 'curl', holdMs: HOLD_MS },
  kiss: { expression: 'embarrassment', intensity: 0.85, gaze: 'partner', pose: 'mood', ears: 'back', tail: 'up', holdMs: HOLD_MS },
  hold: { expression: 'caring', intensity: 0.7, gaze: 'partner', tail: 'sway', holdMs: HOLD_MS },
  poke: { expression: 'surprise', intensity: 0.45, gaze: 'partner', ears: 'twitch', tail: 'swish', holdMs: SHORT_MS },
  glance: { expression: 'curiosity', intensity: 0.25, gaze: 'partner', holdMs: SHORT_MS },
};

/** What is different about a place. */
const PLACES: Readonly<Partial<Record<TouchAnswer, Readonly<Partial<Record<TouchRegion, Partial<Reaction>>>>>>> = {
  poke: {
    nose: { expression: 'amusement', intensity: 0.7 },
    ear: { expression: 'amusement', intensity: 0.4, tail: 'sway' },
    shoulder: { expression: 'curiosity', ears: 'up' },
    back: { expression: 'curiosity', ears: 'back' },
    belly: { expression: 'amusement', intensity: 0.8 },
    foot: { expression: 'amusement', intensity: 0.8 },
    tail: { intensity: 0.75, ears: 'back', tail: 'up' },
    chest: { intensity: 0.7, ears: 'back', tail: 'swish', blush: 'deep' },
    butt: { intensity: 0.8, ears: 'up', tail: 'up', blush: 'deep' },
  },
  petting: {
    nose: { expression: 'amusement', intensity: 0.5, tail: 'sway' },
    lips: { expression: 'embarrassment', intensity: 0.6 },
    chin: { expression: 'relief', intensity: 0.7 },
    shoulder: { expression: 'relief', intensity: 0.5 },
    back: { expression: 'relief', intensity: 0.7 },
    belly: { expression: 'joy', intensity: 0.7, tail: 'wag' },
    foot: { expression: 'amusement', intensity: 0.9, ears: 'back', tail: 'swish' },
  },
  hold: {
    cheek: { expression: 'love', intensity: 0.75, ears: 'flat', tail: 'curl' },
    forehead: { expression: 'relief', intensity: 0.6, ears: 'flat' },
  },
  kiss: {
    head: { expression: 'caring', intensity: 0.8, ears: 'flat', tail: 'curl' },
    forehead: { expression: 'caring', intensity: 0.9, ears: 'flat', tail: 'curl' },
    nose: { expression: 'amusement', intensity: 0.8, ears: 'twitch', tail: 'wag' },
    lips: { expression: 'love', intensity: 1, tail: 'curl', eyes: 'closed', blush: 'light' },
    ear: { ears: 'twitch', tail: 'curl' },
    hand: { intensity: 0.65, tail: 'sway' },
  },
};

/** She keeps the answer to a touch that goes on, and does not begin the movements anew that she makes once. */
export function touchReaction({ kind, region, durationMs = 0, again = false }: FeltTouch): Reaction {
  const reaction: Reaction = { ...ANSWERS[kind], ...region && PLACES[kind]?.[region] };
  const melts = durationMs >= MELTS_MS && (kind === 'petting' || kind === 'hold' || kind === 'kiss' || kind === 'headpat') && region !== 'foot';
  return {
    ...reaction,
    ...melts && { expression: 'love', intensity: Math.min(1, (reaction.intensity ?? 0.5) + 0.3), tail: 'curl', eyes: reaction.eyes ?? 'half' },
    ...again && { pose: undefined, ...reaction.ears === 'twitch' && { ears: 'flat' } },
  };
}
