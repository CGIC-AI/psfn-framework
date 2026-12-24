import { describe, expect, it } from 'vitest';
import { TEXT_EMOTION_LABEL_VAD_MAP } from '../emotion/observer.js';
import { EmotionState, type EmotionStateSnapshot } from '../emotion/state.js';
import { validateEmotionTelemetry } from '../emotion/telemetry-validation.js';
import { AT_REST, expressionOfFeeling, type EmotionReading } from './felt-expression.js';

type Line = readonly [label: string, confidence: number];

const HOUR_SECONDS = 60 * 60;

/** Her emotional state after these lines, through the real state machine. */
function stateAfter(lines: readonly Line[], thenQuietSeconds = 0): EmotionStateSnapshot {
  const state = new EmotionState();
  for (const [label, confidence] of lines) {
    const vad = TEXT_EMOTION_LABEL_VAD_MAP[label];
    if (!vad) throw new Error(`no such label: ${label}`);
    state.update({ vad, discrete: { [label]: 1 }, confidence }, 20);
  }
  return state.update({}, thenQuietSeconds);
}

/** What the bus carries of that state: the real telemetry rules weigh it first. */
function reading(state: EmotionStateSnapshot): EmotionReading {
  return validateEmotionTelemetry(state, { source: 'classifier_inferred' }).snapshot;
}

/** Enough ordinary talk that a reading counts as trusted. */
const SMALL_TALK: readonly Line[] = Array.from({ length: 6 }, () => ['neutral', 0.9] as const);

function trusted(
  [valence, arousal, dominance]: readonly [number, number, number],
  discrete: Record<string, number> = {},
): EmotionReading {
  return { vad: { valence, arousal, dominance }, discrete, confidence: 0.8 };
}

const FACES = [
  ['anger', 'anger'],
  ['anticipation', 'curiosity'],
  ['confusion', 'confusion'],
  ['disgust', 'disgust'],
  ['fear', 'fear'],
  ['joy', 'joy'],
  ['love', 'love'],
  ['optimism', 'optimism'],
  ['pessimism', 'disappointment'],
  ['sadness', 'sadness'],
  ['surprise', 'surprise'],
  ['trust', 'approval'],
] as const;

describe('expressionOfFeeling', () => {
  it.each(FACES)('shows one line that reads as %s as %s', (label, expression) => {
    const felt = expressionOfFeeling(reading(stateAfter([...SMALL_TALK, [label, 0.9]])), 'neutral');

    expect(felt.expression).toBe(expression);
    expect(felt.intensity).toBeGreaterThan(0.3);
    expect(felt.intensity).toBeLessThan(0.8);
  });

  it('knows a face for every label the emotional state can hold, and rests on small talk', () => {
    expect([...FACES.map(([label]) => label), 'neutral'].sort())
      .toEqual(Object.keys(TEXT_EMOTION_LABEL_VAD_MAP).sort());
    expect(expressionOfFeeling(reading(stateAfter(SMALL_TALK)), 'joy')).toEqual(AT_REST);
  });

  it.each([
    ['one clear label', trusted([0.7, 0.6, 0.2], { joy: 0.8, love: 0.3 }), 'joy', 0.65],
    ['the clear label, though the numbers fit another better',
      trusted([0.7, 0.6, 0.2], { love: 0.8, joy: 0.3 }), 'love', 0.63],
    ['two close labels: the numbers decide',
      trusted([-0.7, 0.8, -0.6], { fear: 0.7, anger: 0.75 }), 'fear', 0.75],
    ['only weak labels: the numbers decide', trusted([-0.7, 0.3, -0.5], { joy: 0.2 }), 'sadness', 0.5],
    ['no label, warm', trusted([0.7, 0.5, 0.1]), 'joy', 0.6],
    ['no label, alert', trusted([0.1, 0.6, 0]), 'surprise', 0.35],
    ['no label, hostile', trusted([-0.6, 0.6, 0.5]), 'anger', 0.6],
    ['no label, beaten down', trusted([-0.6, 0.2, -0.6]), 'sadness', 0.4],
    ['a label nobody taught her', trusted([0.7, 0.5, 0.1], { serenity: 0.9 }), 'joy', 0.6],
    ['calm without a feeling behind it', trusted([0, -0.6, 0]), 'neutral', 0],
    ['only dominance', trusted([0, 0, 0.9]), 'neutral', 0],
    ['nothing', trusted([0, 0, 0]), 'neutral', 0],
  ] as const)('reads %s', (_case, state, expression, intensity) => {
    const felt = expressionOfFeeling(state, 'neutral');

    expect(felt.expression).toBe(expression);
    expect(Math.abs(felt.intensity - intensity)).toBeLessThan(0.03);
  });

  it.each(FACES)('keeps the face for %s when only the certainty of the reading changes', (label, expression) => {
    // The telemetry rules drop the labels and three quarters of the numbers
    // below their certainty line. A conversation can hover around that line.
    const state = stateAfter([...SMALL_TALK, [label, 0.9], [label, 0.9], [label, 0.9]]);
    const above = expressionOfFeeling(reading({ ...state, confidence: 0.61 }), 'neutral');
    const below = reading({ ...state, confidence: 0.59 });
    expect(below.discrete).toEqual({});

    expect(above.expression).toBe(expression);
    const felt = expressionOfFeeling(below, above.expression);
    expect(felt.expression).toBe(expression);
    expect(felt.intensity).toBeCloseTo(above.intensity, 2);
  });

  it('turns with the conversation when good news is followed by bad', () => {
    const goodNews: readonly Line[] = [...SMALL_TALK, ['joy', 0.9], ['joy', 0.9], ['joy', 0.9]];
    const badNews = (lines: number): readonly Line[] => [
      ...goodNews, ...Array.from({ length: lines }, () => ['sadness', 0.9] as const),
    ];

    expect(expressionOfFeeling(reading(stateAfter(goodNews)), 'neutral').expression).toBe('joy');
    expect(expressionOfFeeling(reading(stateAfter(badNews(1))), 'joy').expression).not.toBe('joy');
    expect(expressionOfFeeling(reading(stateAfter(badNews(2))), 'joy').expression).toBe('sadness');
    expect(expressionOfFeeling(reading(stateAfter(badNews(4))), 'sadness').expression).toBe('sadness');
  });

  it('warms up again when a quarrel is made up', () => {
    // Anger stays in her for an hour, so every one of these readings is an
    // uncertain one: numbers without labels.
    const quarrel: readonly Line[] = [...SMALL_TALK, ['anger', 0.8], ['anger', 0.9], ['sadness', 0.7]];
    const madeUp: readonly Line[] = [['trust', 0.8], ['love', 0.8], ['love', 0.9], ['joy', 0.8]];

    let present = expressionOfFeeling(reading(stateAfter(quarrel)), 'neutral');
    expect(present.expression).toBe('anger');
    for (let lines = 1; lines <= madeUp.length; lines += 1) {
      present = expressionOfFeeling(
        reading(stateAfter([...quarrel, ...madeUp.slice(0, lines)])), present.expression,
      );
    }
    expect(present.expression).toBe('joy');
  });

  it('fades with the feeling and ends at rest', () => {
    const lines: readonly Line[] = [...SMALL_TALK, ['joy', 0.9]];
    const now = expressionOfFeeling(reading(stateAfter(lines)), 'neutral');
    const later = expressionOfFeeling(reading(stateAfter(lines, HOUR_SECONDS / 2)), 'joy');
    const muchLater = expressionOfFeeling(reading(stateAfter(lines, 3 * HOUR_SECONDS)), 'joy');

    expect(later.expression).toBe('joy');
    expect(later.intensity).toBeLessThan(now.intensity);
    expect(muchLater).toEqual(AT_REST);
  });

  it('keeps the present face between two that fit about equally', () => {
    const between = trusted([0.85, 0.55, 0.15], { joy: 0.7, love: 0.7 });

    expect(expressionOfFeeling(between, 'joy').expression).toBe('joy');
    expect(expressionOfFeeling(between, 'love').expression).toBe('love');
  });

  it('needs more to leave rest than to stay out of it', () => {
    const faint = trusted([0.12, 0.1, 0.02]);

    expect(expressionOfFeeling(faint, 'neutral')).toEqual(AT_REST);
    expect(expressionOfFeeling(faint, 'joy').expression).toBe('joy');
  });

  it('never leaves the unit range', () => {
    const overwhelmed = stateAfter(Array.from({ length: 12 }, () => ['joy', 1] as const));
    const felt = expressionOfFeeling(reading(overwhelmed), 'joy');

    expect(felt.intensity).toBeGreaterThan(0.8);
    expect(felt.intensity).toBeLessThanOrEqual(1);
  });
});
