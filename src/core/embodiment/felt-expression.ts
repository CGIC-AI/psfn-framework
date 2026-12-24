import type { EmbodimentExpression } from '../../shared/contracts/embodiment-action.js';
import type { EmotionStateSnapshot, VADVector } from '../../shared/contracts/emotion-contracts.js';
import { TEXT_EMOTION_LABEL_VAD_MAP } from '../emotion/observer.js';
import { UNCERTAIN_WEIGHT } from '../emotion/telemetry-validation.js';

/** The part of an emotion snapshot that shows on her. */
export type EmotionReading = Pick<EmotionStateSnapshot, 'vad' | 'discrete' | 'confidence'>;

export interface FeltExpression {
  expression: EmbodimentExpression;
  /** `[0, 1]`. */
  intensity: number;
}

export const AT_REST: Readonly<FeltExpression> = Object.freeze({ expression: 'neutral', intensity: 0 });

/**
 * What each label of her emotional state looks like on her. `neutral` is absent
 * on purpose: it is the lack of a feeling, and labels add up over a
 * conversation, so a stretch of small talk would outweigh the line that moved her.
 */
const FACE_OF_LABEL = {
  anger: 'anger',
  anticipation: 'curiosity',
  confusion: 'confusion',
  disgust: 'disgust',
  fear: 'fear',
  joy: 'joy',
  love: 'love',
  optimism: 'optimism',
  pessimism: 'disappointment',
  sadness: 'sadness',
  surprise: 'surprise',
  trust: 'approval',
} as const satisfies Record<string, EmbodimentExpression>;

type FeelingLabel = keyof typeof FACE_OF_LABEL;

const FEELING_LABELS = Object.keys(FACE_OF_LABEL) as FeelingLabel[];

/**
 * What the numbers can tell apart without a clear label. Every emotional line
 * adds arousal, so after a few of them a finer face would be a guess.
 */
const BROAD_LABELS: readonly FeelingLabel[] = ['joy', 'surprise', 'sadness', 'anger'];

/** From this score on a label tells which feeling it is, unless another one follows closely. */
const CLEAR_LABEL_SCORE = 0.4;
const CLEAR_LABEL_LEAD = 0.15;
/** Between two faces that fit about as well, she keeps the one she has. */
const LOYALTY_TO_PRESENT_FACE = 1.1;
/** It takes more to leave rest than to stay out of it. */
const INTENSITY_TO_LEAVE_REST = 0.15;
const INTENSITY_TO_STAY_OUT = 0.08;

/** How far these numbers point the way of a feeling: 1 is exactly, 0 or less is not at all. */
function alignment(vad: VADVector, feeling: VADVector): number {
  const lengths = Math.hypot(vad.valence, vad.arousal, vad.dominance)
    * Math.hypot(feeling.valence, feeling.arousal, feeling.dominance);
  return lengths === 0
    ? 0
    : (vad.valence * feeling.valence
      + vad.arousal * feeling.arousal
      + vad.dominance * feeling.dominance) / lengths;
}

/**
 * The face her emotional state gives her. The labels say which feeling it is;
 * valence, arousal and dominance decide between close labels, or alone when no
 * label is clear, and say how strong it is.
 */
export function expressionOfFeeling(
  { vad, discrete, confidence }: EmotionReading,
  present: EmbodimentExpression,
): FeltExpression {
  // Only an uncertain reading can come in this low. Its certainty is not her
  // feeling: with the weight taken out again, her face seldom changes just
  // because a conversation crosses the certainty line of the telemetry rules.
  const weight = confidence <= UNCERTAIN_WEIGHT ? UNCERTAIN_WEIGHT : 1;
  // Dominance colours a feeling but is not one: alone it moves nothing.
  const strength = (Math.abs(vad.valence) + Math.abs(vad.arousal)) / 2 / weight;

  const scoreOf = (label: FeelingLabel): number => discrete[label] ?? 0;
  const highest = Math.max(...FEELING_LABELS.map(scoreOf));
  const candidates = highest < CLEAR_LABEL_SCORE
    ? FEELING_LABELS.filter(label => BROAD_LABELS.includes(label) || FACE_OF_LABEL[label] === present)
    : FEELING_LABELS.filter(label => scoreOf(label) > highest - CLEAR_LABEL_LEAD);

  let felt = AT_REST;
  let best = 0;
  for (const label of candidates) {
    const feeling = TEXT_EMOTION_LABEL_VAD_MAP[label];
    if (!feeling) throw new Error(`unsupported emotion label: ${label}`);
    const expression = FACE_OF_LABEL[label];
    const aligned = alignment(vad, feeling);
    const fit = expression === present ? aligned * LOYALTY_TO_PRESENT_FACE : aligned;
    if (fit > best) {
      best = fit;
      felt = { expression, intensity: aligned * strength };
    }
  }
  const needed = present === 'neutral' ? INTENSITY_TO_LEAVE_REST : INTENSITY_TO_STAY_OUT;
  return felt.intensity < needed ? AT_REST : felt;
}
