import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  EMBODIMENT_BACKDROPS,
  EMBODIMENT_EARS,
  EMBODIMENT_EXPRESSIONS,
  EMBODIMENT_GAZES,
  EMBODIMENT_GESTURES,
  EMBODIMENT_HOLD_MS,
  EMBODIMENT_KEEP_MS,
  EMBODIMENT_LIGHTS,
  EMBODIMENT_POSES,
  EMBODIMENT_TAILS,
  EMBODIMENT_EYES,
  EMBODIMENT_BLUSHES,
  parseEmbodimentAction,
} from './embodiment-action.js';

const ACTION = {
  id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  provenance: 'chosen',
  expression: 'joy',
  intensity: 0.7,
  gesture: 'wave',
  gaze: 'partner',
  pose: 'mood',
  holdMs: 6_000,
  timestamp: '2026-01-02T03:04:05.000Z',
};

/** Fields that came after the first release. A screen of that release drops them. */
const NEWER = {
  ears: 'up', tail: 'wag', eyes: 'half', blush: 'deep', motion: 'stretch-1', backdrop: 'apartment', light: 'sunset', keepMs: 600_000,
};

describe('embodiment.action contract', () => {
  it('fixes the vocabulary the browser and the core share', () => {
    expect(EMBODIMENT_EXPRESSIONS).toEqual([
      'neutral', 'admiration', 'amusement', 'anger', 'annoyance', 'approval', 'caring',
      'confusion', 'curiosity', 'desire', 'disappointment', 'disapproval', 'disgust',
      'embarrassment', 'excitement', 'fear', 'gratitude', 'grief', 'joy', 'love',
      'nervousness', 'optimism', 'pride', 'realization', 'relief', 'remorse', 'sadness',
      'surprise',
    ]);
    expect(EMBODIMENT_GESTURES).toEqual([
      'wave', 'nod', 'head_shake', 'shrug', 'celebrate', 'reach', 'offer', 'thanks', 'laugh', 'startle',
    ]);
    expect(EMBODIMENT_GAZES).toEqual(['partner', 'away', 'down', 'up', 'wander']);
    expect(EMBODIMENT_POSES).toEqual(['mood', 'listening', 'thinking', 'idle']);
    expect(EMBODIMENT_HOLD_MS).toEqual({ shortest: 500, longest: 30_000 });
    expect(EMBODIMENT_EARS).toEqual(['up', 'back', 'flat', 'droop', 'twitch']);
    expect(EMBODIMENT_TAILS).toEqual(['sway', 'swish', 'wag', 'curl', 'up', 'low', 'still']);
    expect(EMBODIMENT_EYES).toEqual(['half', 'closed']);
    expect(EMBODIMENT_BLUSHES).toEqual(['light', 'deep']);
    expect(EMBODIMENT_BACKDROPS).toEqual(['apartment', 'studio']);
    expect(EMBODIMENT_LIGHTS).toEqual(['day', 'sunset', 'evening', 'night']);
    expect(EMBODIMENT_KEEP_MS).toEqual({ shortest: 30_001, longest: 3_600_000 });
  });

  it('carries what came later in fields of its own', () => {
    expect(parseEmbodimentAction({ ...ACTION, ...NEWER })).toEqual({ ...ACTION, ...NEWER });
  });

  it('rebuilds the payload from the whitelist and drops everything else', () => {
    expect(parseEmbodimentAction({
      ...ACTION,
      reason: 'private words',
      channelId: 'private-room',
      vad: { valence: 1 },
    })).toEqual(ACTION);
  });

  it('leaves out what was not given and keeps two decimals of intensity', () => {
    const { gesture: _gesture, gaze: _gaze, pose: _pose, ...bare } = ACTION;
    const parsed = parseEmbodimentAction({ ...bare, intensity: 0.456789, gesture: undefined });
    expect(parsed).toEqual({ ...bare, intensity: 0.46 });
    expect(Object.keys(parsed)).toEqual([
      'id', 'provenance', 'expression', 'intensity', 'holdMs', 'timestamp',
    ]);
  });

  it.each([
    ['not an object', 'joy'],
    ['an id that is not a uuid', { ...ACTION, id: 'wave-1' }],
    ['an unknown provenance', { ...ACTION, provenance: 'operator' }],
    ['an unknown expression', { ...ACTION, expression: 'smug' }],
    ['a missing expression', { ...ACTION, expression: undefined }],
    ['an unknown gesture', { ...ACTION, gesture: 'dab' }],
    ['a null gesture', { ...ACTION, gesture: null }],
    ['an unknown gaze', { ...ACTION, gaze: 'camera' }],
    ['an unknown pose', { ...ACTION, pose: 'sitting' }],
    ['too much intensity', { ...ACTION, intensity: 1.01 }],
    ['negative intensity', { ...ACTION, intensity: -0.1 }],
    ['an intensity that is no number', { ...ACTION, intensity: Number.NaN }],
    ['too short a hold', { ...ACTION, holdMs: 499 }],
    ['too long a hold', { ...ACTION, holdMs: 30_001 }],
    ['a fractional hold', { ...ACTION, holdMs: 1_000.5 }],
    ['unknown ears', { ...ACTION, ears: 'sideways' }],
    ['an unknown tail', { ...ACTION, tail: 'gone' }],
    ['unknown eyes', { ...ACTION, eyes: 'open' }],
    ['an unknown blush', { ...ACTION, blush: 1 }],
    ['a motion that is a sentence', { ...ACTION, motion: 'private words' }],
    ['a motion that is a path', { ...ACTION, motion: '../manifest' }],
    ['an unknown backdrop', { ...ACTION, backdrop: 'picture' }],
    ['an unknown light', { ...ACTION, light: 'red' }],
    ['a long hold that fits the short field', { ...ACTION, keepMs: 30_000 }],
    ['a hold of more than an hour', { ...ACTION, keepMs: 3_600_001 }],
    ['a fractional long hold', { ...ACTION, keepMs: 40_000.5 }],
    // Date.parse accepts comments in brackets, which would carry free text.
    ['a timestamp with words in it', { ...ACTION, timestamp: '2 Jan 2026 03:04:05 (private words)' }],
  ])('refuses %s', (_label, value) => {
    expect(() => parseEmbodimentAction(value)).toThrow(/embodiment\.action/u);
  });

  it.each(['embodiment-action', 'embodiment-hold', 'avatar-manifest', 'companion-screen'])('lets the browser import %s: no server module in its import graph', (contract) => {
    const seen = new Set<string>();
    const outside: string[] = [];
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(file, 'utf8');
      for (const [, specifier] of source.matchAll(/^(?:import|export)\b[^;]*?from '([^']+)';/gmu)) {
        if (!specifier!.startsWith('.')) outside.push(specifier!);
        else visit(resolve(dirname(file), specifier!.replace(/\.js$/u, '.ts')));
      }
    };
    visit(fileURLToPath(new URL(`./${contract}.ts`, import.meta.url)));
    expect(outside).toEqual([]);
  });
});
