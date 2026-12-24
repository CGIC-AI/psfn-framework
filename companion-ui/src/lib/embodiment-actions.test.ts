import { describe, expect, it } from 'vitest';
import { embodimentAction, touchAction } from './embodiment-actions.js';
import type { EmotionSnapshotStreamEntry } from './stream/hub-stream.js';

const NOW = Date.parse('2026-08-30T00:00:10.000Z');
const FLAT = { valence: 0, arousal: 0, dominance: 0 };
const snapshot = (more: Partial<EmotionSnapshotStreamEntry> = {}): EmotionSnapshotStreamEntry => ({
  trigger: 'post_turn', vad: FLAT, mood: FLAT, discrete: [], confidence: 1, sequence: 4,
  timestamp: '2026-08-30T00:00:09.000Z', receivedAt: '2026-08-30T00:00:09.500Z', ...more,
});
const act = (more?: Partial<EmotionSnapshotStreamEntry>) => embodimentAction({ emotion: snapshot(more) }, NOW);

describe('her measured mood as something to act out', () => {
  it('names the clearest feeling she knows, as strong as it is', () => {
    expect(act({ discrete: [{ label: 'joy', score: 0.45 }, { label: 'Gratitude', score: 0.8 }] })).toMatchObject({
      provenance: 'automatic', expression: 'gratitude', intensity: 0.8, timestamp: '2026-08-30T00:00:09.000Z',
    });
  });

  it.each([
    ['a word she has no face for', [{ label: 'pessimism', score: 0.9 }]],
    ['only faint feelings', [{ label: 'joy', score: 0.2 }]],
  ])('falls back to the direction of the mood with %s', (_, discrete) => {
    expect(act({ discrete, vad: { valence: 0.5, arousal: 0.7, dominance: 0 } })).toMatchObject({ expression: 'excitement', intensity: 0.7 });
    expect(act({ discrete, vad: { valence: -0.5, arousal: 0.1, dominance: 0 } })).toMatchObject({ expression: 'sadness', intensity: 0.5 });
  });

  it('is one action for one snapshot and another for the next', () => {
    expect(act()!.id).toBe(act()!.id);
    expect(act({ sequence: 5 })!.id).not.toBe(act()!.id);
  });

  it('does not bring back a feeling that has passed', () => {
    expect(embodimentAction({ emotion: null }, NOW)).toBeNull();
    expect(act({ receivedAt: '2026-08-29T23:59:00.000Z' })).toBeNull();
    expect(act({ receivedAt: 'not a time' })).toBeNull();
  });
});

it('answers every touch anew and looks at the person', () => {
  const first = touchAction('hug');
  expect(first).toMatchObject({ provenance: 'automatic', expression: 'love', gaze: 'partner' });
  expect(touchAction('hug').id).not.toBe(first.id);
});
