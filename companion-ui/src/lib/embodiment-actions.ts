import { EMBODIMENT_EXPRESSIONS, type EmbodimentAction, type EmbodimentExpression } from './embodiment/actions.js';
import { DISCRETE_OVERRIDE_MIN, vadQuadrantBase } from './sprites/emotion-mapping.js';
import type { EmotionalBase } from './sprites/taxonomy.js';
import type { EmotionSnapshotStreamEntry, HubStreamState } from './stream/hub-stream.js';
import type { TouchStimulusKind } from './touch-interactions.js';

/** A feeling older than this has passed; opening her view must not act it out again. */
const FRESH_MS = 20_000;
const MOOD_HOLD_MS = 9_000;
const TOUCH_HOLD_MS = 2_600;

/** The coarse moods of a sprite, for a snapshot without one clear feeling. */
const FEELING: Readonly<Record<EmotionalBase, EmbodimentExpression>> = {
  neutral: 'neutral', content: 'optimism', happy: 'joy', excited: 'excitement', laughing: 'amusement',
  love: 'love', curious: 'curiosity', surprised: 'surprise', sad: 'sadness', tired: 'disappointment',
  anxious: 'nervousness', grumpy: 'annoyance', smug: 'pride', embarrassed: 'embarrassment',
  thinking: 'curiosity', asleep: 'relief',
};
const TOUCHED: Readonly<Record<TouchStimulusKind, { expression: EmbodimentExpression; intensity: number }>> = {
  headpat: { expression: 'joy', intensity: 0.55 },
  petting: { expression: 'love', intensity: 0.55 },
  hug: { expression: 'love', intensity: 0.9 },
  kiss: { expression: 'embarrassment', intensity: 0.85 },
};

const isExpression = (label: string): label is EmbodimentExpression => (EMBODIMENT_EXPRESSIONS as readonly string[]).includes(label);

function feelingOf({ discrete, vad }: EmotionSnapshotStreamEntry): Pick<EmbodimentAction, 'expression' | 'intensity'> {
  const clear = discrete
    .map(({ label, score }) => ({ label: label.trim().toLowerCase(), score }))
    .filter(({ score }) => score >= DISCRETE_OVERRIDE_MIN)
    .sort((a, b) => b.score - a.score)[0];
  if (clear && isExpression(clear.label)) return { expression: clear.label, intensity: Math.min(1, clear.score) };
  return {
    expression: FEELING[vadQuadrantBase(vad)],
    intensity: Math.min(1, Math.max(Math.abs(vad.valence), Math.abs(vad.arousal))),
  };
}

/**
 * What her body should act out next, or null.
 *
 * psfn-framework-h4fp.19: the gateway will send embodiment actions as events of their own, chosen by
 * her or derived from her mood. When the stream carries them, return the newest one here. Until then
 * her measured mood is the only source.
 */
export function embodimentAction({ emotion }: Pick<HubStreamState, 'emotion'>, now = Date.now()): EmbodimentAction | null {
  if (!emotion || !(now - Date.parse(emotion.receivedAt) < FRESH_MS)) return null;
  return {
    id: `mood:${emotion.receivedAt}:${emotion.sequence}`,
    provenance: 'automatic',
    ...feelingOf(emotion),
    holdMs: MOOD_HOLD_MS,
    timestamp: emotion.timestamp,
  };
}

/** Her first answer to a touch, right where it happened. What it means to her comes back from the conversation. */
export function touchAction(kind: TouchStimulusKind): EmbodimentAction {
  return {
    id: `touch:${crypto.randomUUID()}`,
    provenance: 'automatic',
    ...TOUCHED[kind],
    gaze: 'partner',
    holdMs: TOUCH_HOLD_MS,
    timestamp: new Date().toISOString(),
  };
}
