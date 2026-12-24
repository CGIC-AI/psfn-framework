/**
 * What a companion can be asked to do with her body.
 *
 * Placeholder for the shared contract (psfn-framework-h4fp.19): same names and values, replaced by
 * that file when the branches meet. Nothing else in this module spells the vocabulary out again.
 */
export const EMBODIMENT_EXPRESSIONS = [
  'neutral', 'admiration', 'amusement', 'anger', 'annoyance', 'approval', 'caring', 'confusion',
  'curiosity', 'desire', 'disappointment', 'disapproval', 'disgust', 'embarrassment', 'excitement',
  'fear', 'gratitude', 'grief', 'joy', 'love', 'nervousness', 'optimism', 'pride', 'realization',
  'relief', 'remorse', 'sadness', 'surprise',
] as const;
export const EMBODIMENT_GESTURES = [
  'wave', 'nod', 'head_shake', 'shrug', 'celebrate', 'reach', 'offer', 'thanks', 'laugh', 'startle',
] as const;

export type EmbodimentExpression = typeof EMBODIMENT_EXPRESSIONS[number];
export type EmbodimentGesture = typeof EMBODIMENT_GESTURES[number];
export type EmbodimentGaze = 'partner' | 'away' | 'down' | 'up' | 'wander';
export type EmbodimentPose = 'mood' | 'listening' | 'thinking' | 'idle';

export interface EmbodimentAction {
  readonly id: string;
  /** `chosen` by the companion herself, or `automatic` from her measured mood. */
  readonly provenance: 'chosen' | 'automatic';
  readonly expression: EmbodimentExpression;
  /** 0 to 1. */
  readonly intensity: number;
  readonly gesture?: EmbodimentGesture;
  readonly gaze?: EmbodimentGaze;
  readonly pose?: EmbodimentPose;
  /** 500 to 30000. */
  readonly holdMs: number;
  readonly timestamp: string;
}
