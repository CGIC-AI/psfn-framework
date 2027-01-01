import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EMBODIMENT_HOLD_MS,
  parseEmbodimentAction,
  type EmbodimentActionPayload,
} from '../../shared/contracts/embodiment-action.js';
import { EventBus, type EventMap } from '../../shared/event-bus.js';
import { TEXT_EMOTION_LABEL_VAD_MAP } from '../emotion/observer.js';
import { CompanionBody } from './body.js';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

type Snapshot = EventMap['agent.emotion.snapshot'];

describe('CompanionBody', () => {
  let bus: EventBus;
  let body: CompanionBody;
  let shown: EmbodimentActionPayload[];

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-24T18:00:00.000Z') });
    bus = new EventBus();
    shown = [];
    bus.on('agent.embodiment.action', (action) => { shown.push(action); });
    body = new CompanionBody(bus);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A turn that leaves her with this feeling, at this share of its full strength. */
  async function feel(label: string, share: number, overrides: Partial<Snapshot> = {}): Promise<void> {
    const { valence, arousal, dominance } = TEXT_EMOTION_LABEL_VAD_MAP[label]!;
    await bus.emit('agent.emotion.snapshot', {
      trigger: 'post_turn',
      vad: { valence: valence * share, arousal: arousal * share, dominance: dominance * share },
      mood: { valence: 0, arousal: 0, dominance: 0 },
      discrete: { [label]: Math.min(1, share) },
      confidence: 0.8,
      channelId: 'dm:primary',
      timestamp: Date.now(),
      ...overrides,
    });
  }

  const faces = (): string[] => shown.map(({ provenance, expression }) => `${provenance} ${expression}`);

  describe('following how she feels', () => {
    it('shows a feeling as one valid automatic action', async () => {
      await feel('joy', 0.9);

      expect(shown).toHaveLength(1);
      expect(shown[0]).toEqual(parseEmbodimentAction(shown[0]));
      expect(shown[0]).toEqual({
        id: expect.any(String),
        provenance: 'automatic',
        expression: 'joy',
        intensity: 0.63,
        holdMs: 12 * SECOND,
        timestamp: '2026-12-24T18:00:00.000Z',
      });
    });

    it('moves her whole body only for a strong feeling', async () => {
      await feel('anger', 0.7);
      await vi.advanceTimersByTimeAsync(MINUTE);
      await feel('anger', 1.2);

      expect(shown.map(({ expression, pose }) => ({ expression, pose }))).toEqual([
        { expression: 'anger', pose: undefined },
        { expression: 'anger', pose: 'mood' },
      ]);
    });

    it('lets her whole body join in once when a feeling grows strong in small steps', async () => {
      for (const share of [1.1, 1.2, 1.1, 1.2]) {
        await feel('joy', share);
        await vi.advanceTimersByTimeAsync(MINUTE);
      }

      expect(shown.map(({ intensity, pose }) => ({ intensity, pose }))).toEqual([
        { intensity: 0.77, pose: undefined },
        { intensity: 0.84, pose: 'mood' },
      ]);
    });

    it('says nothing while nothing visible changes', async () => {
      for (const share of [0.8, 0.85, 0.8, 0.75, 0.7]) {
        await feel('joy', share);
        await vi.advanceTimersByTimeAsync(MINUTE);
      }

      expect(faces()).toEqual(['automatic joy']);
    });

    it('does not flicker on noisy readings', async () => {
      // Deterministic noise of about a tenth on every axis and label.
      let seed = 7;
      const noise = (): number => {
        seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
        return (seed / 2_147_483_648 - 0.5) * 0.2;
      };
      for (let turn = 0; turn < 300; turn += 1) {
        const certain = noise() > 0;
        // Between joy and love, with a certainty that crosses the trusted line
        // again and again. Below it the labels and three quarters are missing.
        const weight = certain ? 1 : 0.25;
        await bus.emit('agent.emotion.snapshot', {
          trigger: 'post_turn',
          vad: {
            valence: (0.8 + noise()) * weight,
            arousal: (0.55 + noise()) * weight,
            dominance: (0.15 + noise()) * weight,
          },
          mood: { valence: 0, arousal: 0, dominance: 0 },
          discrete: certain ? { joy: 0.7 + noise() / 2, love: 0.7 + noise() / 2 } : {},
          confidence: 0.6 * weight,
          channelId: 'dm:primary',
          timestamp: Date.now(),
        });
        await vi.advanceTimersByTimeAsync(20 * SECOND);
      }

      expect(shown).toHaveLength(1);
    });

    it('waits between two changes and then shows the latest feeling, not each one on the way', async () => {
      await feel('joy', 0.9);
      await vi.advanceTimersByTimeAsync(2 * SECOND);
      await feel('surprise', 1);
      await vi.advanceTimersByTimeAsync(2 * SECOND);
      await feel('sadness', 0.9);
      await vi.advanceTimersByTimeAsync(8 * SECOND - 1);
      expect(faces()).toEqual(['automatic joy']);

      await vi.advanceTimersByTimeAsync(1);
      expect(faces()).toEqual(['automatic joy', 'automatic sadness']);
    });

    it('returns to rest when the feeling has faded', async () => {
      await feel('joy', 0.9);
      await vi.advanceTimersByTimeAsync(MINUTE);
      await feel('joy', 0.02);

      expect(faces()).toEqual(['automatic joy', 'automatic neutral']);
      expect(shown[1]).toMatchObject({ intensity: 0 });
      expect(shown[1]).not.toHaveProperty('pose');
    });

    it('returns to rest when nobody has talked with her for a while', async () => {
      await feel('joy', 0.9);
      await vi.advanceTimersByTimeAsync(10 * MINUTE - 1);
      expect(faces()).toEqual(['automatic joy']);

      await vi.advanceTimersByTimeAsync(1);
      expect(faces()).toEqual(['automatic joy', 'automatic neutral']);
      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      expect(shown).toHaveLength(2);
    });

    it('states her resting face once after a start, even when it is neutral', async () => {
      // A screen may still show what the process before this one left there.
      await feel('neutral', 1);
      await vi.advanceTimersByTimeAsync(MINUTE);
      await feel('neutral', 1);

      expect(faces()).toEqual(['automatic neutral']);
    });

    it('ignores a turn without an emotional reading', async () => {
      await feel('joy', 0.9);
      await vi.advanceTimersByTimeAsync(MINUTE);
      await feel('neutral', 0, { discrete: {}, confidence: 0 });
      await vi.advanceTimersByTimeAsync(MINUTE);

      expect(faces()).toEqual(['automatic joy']);
    });

    it.each(['shard:research', 'subagent:task-1', 'internal:heartbeat'])(
      'ignores %s: that is work on her bus, not how she feels', async (channelId) => {
        await feel('anger', 1, { channelId });

        expect(shown).toEqual([]);
      },
    );

    it.each(['internal:free-time:evening', 'internal:reflection:daily-review'])(
      'follows her through her own time in %s', async (channelId) => {
        await feel('joy', 0.9, { channelId });

        expect(faces()).toEqual(['automatic joy']);
      },
    );
  });

  describe('moving because she wants to', () => {
    it('shows her choice at once, with defaults for what she left open', () => {
      expect(body.move({ expression: 'amusement', gesture: 'laugh', gaze: 'partner' }))
        .toEqual({ shown: shown[0], holds: true });
      expect(shown[0]).toEqual(parseEmbodimentAction(shown[0]));
      expect(shown[0]).toMatchObject({
        provenance: 'chosen',
        expression: 'amusement',
        intensity: 0.7,
        gesture: 'laugh',
        gaze: 'partner',
        holdMs: 6 * SECOND,
      });
      expect(shown[0]).not.toHaveProperty('pose');
    });

    it('keeps the face she has when she only moves', async () => {
      await feel('joy', 0.9);
      body.move({ gesture: 'wave' });
      expect(shown[1]).toMatchObject({ provenance: 'chosen', expression: 'joy', intensity: 0.63, gesture: 'wave' });

      body.move({ expression: 'pride', intensity: 0.4 });
      body.move({ gesture: 'nod' });
      expect(shown[3]).toMatchObject({ expression: 'pride', intensity: 0.4, gesture: 'nod' });

      await vi.advanceTimersByTimeAsync(6 * SECOND);
      body.move({ gaze: 'away' });
      expect(shown[4]).toMatchObject({ expression: 'joy', intensity: 0.63, gaze: 'away' });
    });

    it('keeps where she looks and how she stands when she adds something, until her hold ends', async () => {
      body.move({ gaze: 'away', pose: 'thinking', gesture: 'shrug', holdMs: 20 * SECOND });
      await vi.advanceTimersByTimeAsync(2 * SECOND);
      body.move({ gesture: 'nod' });
      expect(shown[1]).toMatchObject({ gaze: 'away', pose: 'thinking', gesture: 'nod' });

      body.move({ expression: 'pride', gaze: 'partner' });
      expect(shown[2]).toMatchObject({ expression: 'pride', gaze: 'partner', pose: 'thinking' });
      expect(shown[2]).not.toHaveProperty('gesture');

      await vi.advanceTimersByTimeAsync(18 * SECOND);
      body.move({ gesture: 'wave' });
      expect(shown[3]).not.toHaveProperty('gaze');
      expect(shown[3]).not.toHaveProperty('pose');
    });

    it('beats the automatic face for as long as she holds it, then lets go', async () => {
      await feel('joy', 0.9);
      await vi.advanceTimersByTimeAsync(MINUTE);
      body.move({ expression: 'anger', holdMs: 20 * SECOND });
      await vi.advanceTimersByTimeAsync(5 * SECOND);
      await feel('sadness', 0.9);
      await vi.advanceTimersByTimeAsync(15 * SECOND - 1);
      expect(faces()).toEqual(['automatic joy', 'chosen anger']);

      await vi.advanceTimersByTimeAsync(1);
      expect(faces()).toEqual(['automatic joy', 'chosen anger', 'automatic sadness']);
    });

    it('lets go without a word when she still feels as before', async () => {
      // Screens return to her resting face by themselves when a hold ends.
      await feel('joy', 0.9);
      await vi.advanceTimersByTimeAsync(MINUTE);
      body.move({ expression: 'anger' });
      await vi.advanceTimersByTimeAsync(5 * MINUTE);

      expect(faces()).toEqual(['automatic joy', 'chosen anger']);
    });

    it('holds the newest choice, also when it is the shorter one', async () => {
      body.move({ expression: 'anger', holdMs: EMBODIMENT_HOLD_MS.longest });
      body.move({ expression: 'relief', holdMs: SECOND });
      await feel('joy', 0.9);
      expect(faces()).toEqual(['chosen anger', 'chosen relief']);

      await vi.advanceTimersByTimeAsync(SECOND);
      expect(faces()).toEqual(['chosen anger', 'chosen relief', 'automatic joy']);
    });

    it('shows what she feels as soon as a hold ends, however short ago her face last changed', async () => {
      await feel('joy', 0.9);
      await vi.advanceTimersByTimeAsync(SECOND);
      body.move({ expression: 'anger', holdMs: 2 * SECOND });
      await feel('sadness', 0.9);
      await vi.advanceTimersByTimeAsync(2 * SECOND);

      expect(faces()).toEqual(['automatic joy', 'chosen anger', 'automatic sadness']);
    });
  });

  describe('holding something for longer', () => {
    const times = (): Array<[number, number | undefined]> => shown.map(({ holdMs, keepMs }) => [holdMs, keepMs]);

    it('says how long in a way that an older screen understands too', () => {
      body.move({ expression: 'joy', holdMs: 30 * SECOND });
      body.move({ expression: 'joy', holdMs: 30 * SECOND + 1 });
      body.move({ expression: 'joy', holdMs: 60 * MINUTE });

      expect(times()).toEqual([
        [30 * SECOND, undefined],
        [30 * SECOND, 30 * SECOND + 1],
        [30 * SECOND, 60 * MINUTE],
      ]);
      for (const action of shown) expect(action).toEqual(parseEmbodimentAction(action));
    });

    it('goes on for the time that is left when she adds something without saying how long', async () => {
      body.move({ expression: 'joy', intensity: 0.9, holdMs: 10 * MINUTE });
      await vi.advanceTimersByTimeAsync(4 * MINUTE);
      body.move({ gesture: 'wave' });
      await vi.advanceTimersByTimeAsync(5 * MINUTE + 40 * SECOND);
      body.move({ expression: 'pride' });
      await vi.advanceTimersByTimeAsync(18 * SECOND);
      // Two seconds are too short for a movement, so this one takes its usual time.
      body.move({ gesture: 'nod' });

      expect(shown.slice(1)).toMatchObject([
        { expression: 'joy', intensity: 0.9, gesture: 'wave', holdMs: 30 * SECOND, keepMs: 6 * MINUTE },
        { expression: 'pride', intensity: 0.7, holdMs: 20 * SECOND },
        { expression: 'pride', intensity: 0.7, gesture: 'nod', holdMs: 6 * SECOND },
      ]);
      expect(shown[2]).not.toHaveProperty('keepMs');
    });

    it('goes on for no longer than the whole of it when the clock was set back in the meantime', async () => {
      body.move({ expression: 'joy', holdMs: 5 * MINUTE });
      await vi.advanceTimersByTimeAsync(30 * SECOND);
      vi.setSystemTime(Date.now() - 60 * MINUTE);
      body.move({ gesture: 'wave' });
      expect(shown[1]).toMatchObject({ expression: 'joy', gesture: 'wave', keepMs: 5 * MINUTE });
    });

    it('does not let her feelings move her face before the end', async () => {
      await feel('joy', 0.9);
      body.move({ expression: 'pride', holdMs: 5 * MINUTE });
      await vi.advanceTimersByTimeAsync(3 * MINUTE);
      await feel('sadness', 0.9);
      await vi.advanceTimersByTimeAsync(2 * MINUTE - 1);
      expect(faces()).toEqual(['automatic joy', 'chosen pride']);

      await vi.advanceTimersByTimeAsync(1);
      expect(faces()).toEqual(['automatic joy', 'chosen pride', 'automatic sadness']);
    });

    it('keeps ears, tail and a motion that loops, and nothing that happens only once', async () => {
      body.move({ ears: 'back', tail: 'curl', motion: 'slow-dance', motionLoops: true, holdMs: MINUTE });
      body.move({ gesture: 'wave' });
      expect(shown[1]).toMatchObject({ ears: 'back', tail: 'curl', motion: 'slow-dance', gesture: 'wave' });

      body.move({ ears: 'twitch', motion: 'stretch' });
      expect(shown[2]).toMatchObject({ ears: 'twitch', tail: 'curl', motion: 'stretch' });

      body.move({ gaze: 'up' });
      expect(shown[3]).toMatchObject({ tail: 'curl', gaze: 'up' });
      for (const once of ['ears', 'motion', 'gesture']) expect(shown[3]).not.toHaveProperty(once);
    });

    it('keeps heavy eyes and a blush while she does something else', () => {
      body.move({ eyes: 'half', blush: 'deep', holdMs: MINUTE });
      body.move({ gesture: 'wave' });
      expect(shown[1]).toMatchObject({ eyes: 'half', blush: 'deep', gesture: 'wave' });
    });

    it('takes the posture of a mood once and keeps every other pose', () => {
      body.move({ expression: 'joy', pose: 'mood', holdMs: MINUTE });
      body.move({ gesture: 'wave' });
      expect(shown[0]).toMatchObject({ pose: 'mood' });
      expect(shown[1]).toMatchObject({ expression: 'joy', gesture: 'wave' });
      expect(shown[1]).not.toHaveProperty('pose');

      body.move({ pose: 'thinking' });
      body.move({ gesture: 'nod' });
      expect(shown[3]).toMatchObject({ pose: 'thinking', gesture: 'nod' });
    });

    it('ends a motion that loops when she picks a pose, which would not show under it', () => {
      body.move({ motion: 'slow-dance', motionLoops: true, tail: 'sway', holdMs: MINUTE });
      body.move({ pose: 'listening' });

      expect(shown[1]).toMatchObject({ pose: 'listening', tail: 'sway' });
      expect(shown[1]).not.toHaveProperty('motion');
    });

    it('changes what is behind her without a word about her face', async () => {
      await feel('joy', 0.9);
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(body.move({ light: 'night' })).toEqual({ shown: shown[1], holds: false });
      expect(shown[1]).toMatchObject({
        provenance: 'chosen', expression: 'joy', intensity: 0.63, light: 'night', holdMs: EMBODIMENT_HOLD_MS.shortest,
      });
      // Nothing keeps her face from following what she feels, and there is nothing to let go of.
      expect(body.release()).toBeNull();
      await feel('sadness', 0.9);
      expect(faces().at(-1)).toBe('automatic sadness');

      body.move({ expression: 'pride', tail: 'up', holdMs: 5 * MINUTE });
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(body.move({ backdrop: 'studio' })).toMatchObject({ holds: true });
      expect(shown.at(-1)).toMatchObject({ expression: 'pride', tail: 'up', backdrop: 'studio', keepMs: 4 * MINUTE });
      expect(shown.at(-1)).not.toHaveProperty('light');

      // It stays on the screen by itself, so later movements do not repeat it.
      body.move({ gesture: 'nod' });
      expect(shown.at(-1)).not.toHaveProperty('backdrop');
    });
  });

  describe('letting go', () => {
    it('returns to what she feels at once, also when her face has only just changed', async () => {
      await feel('joy', 0.9);
      body.move({ expression: 'pride', pose: 'thinking', tail: 'still', holdMs: 60 * MINUTE });
      await vi.advanceTimersByTimeAsync(SECOND);
      await feel('sadness', 0.9);

      expect(body.release()).toBe(shown[2]);
      expect(shown[2]).toEqual({
        id: expect.any(String),
        provenance: 'automatic',
        expression: 'sadness',
        intensity: 0.5,
        holdMs: 12 * SECOND,
        timestamp: '2026-12-24T18:00:01.000Z',
      });

      body.move({ gesture: 'wave' });
      expect(shown[3]).toMatchObject({ expression: 'sadness', holdMs: 6 * SECOND });
      expect(shown[3]).not.toHaveProperty('tail');
    });

    it('tells her screens also when she feels as before, or nothing in particular', async () => {
      await feel('joy', 1.2);
      body.move({ expression: 'anger', holdMs: MINUTE });
      expect(body.release()).toMatchObject({ provenance: 'automatic', expression: 'joy', pose: 'mood' });

      body.move({ expression: 'anger', holdMs: 60 * MINUTE });
      await vi.advanceTimersByTimeAsync(30 * MINUTE);
      expect(body.release()).toMatchObject({ provenance: 'automatic', expression: 'neutral', intensity: 0 });
    });

    it('has nothing to show when she holds nothing', async () => {
      expect(body.release()).toBeNull();
      body.move({ gesture: 'nod' });
      await vi.advanceTimersByTimeAsync(6 * SECOND);
      expect(body.release()).toBeNull();
      expect(faces()).toEqual(['chosen neutral']);
    });

    it('is always possible, also after she has moved too often', () => {
      for (let move = 0; move < 6; move += 1) body.move({ expression: 'joy', holdMs: MINUTE });
      expect(body.move({ expression: 'joy' })).toHaveProperty('waitMs');

      expect(body.release()).toMatchObject({ provenance: 'automatic' });
      expect(body.release()).toBeNull();
    });

    it('still waits before the next change by itself', async () => {
      await feel('joy', 0.9);
      body.move({ expression: 'pride', holdMs: MINUTE });
      body.release();
      await feel('sadness', 0.9);
      await vi.advanceTimersByTimeAsync(12 * SECOND - 1);
      expect(faces().at(-1)).toBe('automatic joy');

      await vi.advanceTimersByTimeAsync(1);
      expect(faces().at(-1)).toBe('automatic sadness');
    });
  });

  describe('moving too much', () => {
    it('refuses to flood her screens, says when she can move again, and still follows how she feels', async () => {
      for (let move = 0; move < 6; move += 1) {
        expect(body.move({ gesture: 'nod', holdMs: SECOND })).toHaveProperty('shown');
        await vi.advanceTimersByTimeAsync(SECOND);
      }
      expect(body.move({ gesture: 'nod' })).toEqual({ waitMs: 24 * SECOND });
      expect(shown).toHaveLength(6);

      await feel('joy', 0.9);
      expect(faces().at(-1)).toBe('automatic joy');

      await vi.advanceTimersByTimeAsync(24 * SECOND - 1);
      expect(body.move({ gesture: 'nod' })).toEqual({ waitMs: 1 });
      await vi.advanceTimersByTimeAsync(1);
      expect(body.move({ gesture: 'nod' })).toHaveProperty('shown');
    });

    it('refuses what the contract does not know', () => {
      expect(() => body.move({ expression: 'smug' as never })).toThrow('embodiment.action: expression');
      expect(() => body.move({ gesture: 'wave', holdMs: 60 * MINUTE + 1 })).toThrow('embodiment.action: keepMs');
      expect(shown).toEqual([]);
      // A refused choice does not count against her.
      for (let move = 0; move < 6; move += 1) expect(body.move({ gesture: 'nod' })).toHaveProperty('shown');
    });
  });
});
