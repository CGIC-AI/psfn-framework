// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Vector3 } from 'three';
import { StageActions, type Cue } from '../../../../companion-ui/src/lib/embodiment/actions/index.js';
import { seeded } from '../../../../companion-ui/src/lib/embodiment/chance.js';
import { Companion } from '../../../../companion-ui/src/lib/embodiment/companion.js';
import { loadModel } from '../../../../companion-ui/src/lib/embodiment/load-model.js';
import { opened, sampleFiles, sealed } from '../../../../companion-ui/src/lib/embodiment/sidecars/sample-fixture.js';
import { SPEECH, StreamedSpeech } from '../../../../companion-ui/src/lib/embodiment/speech/speech.js';
import type { SoundTimeline } from '../../../../companion-ui/src/lib/embodiment/speech/timeline.js';
import type { EmbodimentStage } from '../../../../companion-ui/src/lib/embodiment/index.js';
import { RATES, SEED, soundness, Trace } from './trace.js';
import { read } from './workshop.js';

const EYE = new Vector3(0, 1.45, 1.8);
const VOWELS = ['aa', 'ih', 'ou', 'ee', 'oh'] as const;
/** So long a sample is on its way to the ear after the clock of the device has passed it, in seconds. */
const LAG = 0.06;
const CUES = 20;

beforeEach(() => { vi.useFakeTimers({ toFake: ['performance', 'Date', 'requestAnimationFrame', 'cancelAnimationFrame', 'setInterval', 'clearInterval'] }); });
afterEach(() => { vi.useRealTimers(); });

/** The sample figure with her actions and a loudspeaker that only keeps time. */
async function speaker(name: string, rate: number) {
  const avatar = await opened(await sealed(sampleFiles(read)));
  const model = await loadModel(avatar.model, new AbortController().signal);
  const vrm = model.vrm!;
  const companion = await Companion.from(model, vrm, { random: seeded(SEED), traits: avatar.sidecars });
  const now = (): number => performance.now() / 1000;
  const tracks: { playing: boolean }[] = [];
  const timeline: SoundTimeline = {
    get now() { return now(); }, get heard() { return now() - LAG; }, running: true,
    open() {
      const track = { playing: false };
      tracks.push(track);
      return { play: () => { track.playing = true; }, stop: () => { track.playing = false; } };
    },
  };
  const stage = {
    objects: null, touches: [], room: null, going: 'none', seat: null, arms: null, posture: 'standing', sees: true,
    abilities: { gestures: [], poses: true, travels: false, calm: false, paused: false },
    get gesture() { return companion.gesture; }, get steps() { return companion.steps; }, get held() { return companion.posing!.held; },
    act: (action: Parameters<Companion['act']>[0]) => companion.act(action),
    look: () => undefined, go: () => false, halt: () => undefined, dropGesture: () => undefined, reach: () => false,
    setMouth: (shape: Parameters<Companion['mouth']['cue']>[0]) => { companion.mouth.cue(shape); },
    setSpeech: (source: Parameters<Companion['mouth']['hear']>[0]) => { companion.mouth.hear(source); },
  } as unknown as EmbodimentStage;
  const actions = new StageActions(stage, { caption: () => undefined });
  const speech = actions.speech = new StreamedSpeech(timeline);
  stage.setSpeech(speech.loudness);
  const results: string[] = [];
  const session = actions.connect(({ id, status }) => { results.push(`${id} ${status}`); });
  const trace = new Trace('G03', name, rate, vrm, companion, (seconds) => {
    vi.advanceTimersByTime(seconds * 1000);
    companion.advance(seconds, EYE, false);
  });
  const value = (vowel: string): number => vrm.expressionManager!.getExpression(vowel)?.weight ?? 0;
  const open = (): number => VOWELS.reduce((sum, vowel) => sum + value(vowel), 0);
  return { vrm, actions, speech, session, results, tracks, trace, value, open, now };
}

describe('G03', () => {
  it.each(RATES)('twenty cues are seen when they are heard, also across a late picture, at %i Hz', async (rate) => {
    const { vrm, actions, speech, session, results, trace, value, now } = await speaker('twenty cues', rate);
    trace.watch(soundness(vrm));
    const onsets = Array.from({ length: CUES }, (_, index) => ({ at: 4800 + index * 7200 + index * 977 % 1900, vowel: VOWELS[index % 5]! }));
    const cues: Cue[] = onsets.flatMap(({ at, vowel }) => [{ at, vowel, weight: 0.8 }, { at: at + 2400, vowel, weight: 0.8 }, { at: at + 3600, vowel, weight: 0 }]);
    trace.play(0.3);
    session.submit({ id: 'line', action: 'say', text: 'Twenty.', mode: 'sound' });
    trace.ask({ say: cues });
    trace.play(0.05);
    expect(speech.play('Twenty.', { samples: new Int16Array(7 * SPEECH.rate).fill(6000), cues })).toBe(true);
    const errors: number[] = [];
    const waiting = new Set(onsets);
    let begun = NaN;
    const see = (): void => {
      const state = speech.state();
      if (state.phase === 'playing') begun = now() - state.sample / SPEECH.rate;
      if (Number.isNaN(begun)) return;
      const heard = now() - begun;
      for (const cue of waiting) {
        const late = heard - cue.at / SPEECH.rate;
        // Half of the way up is where somebody would say that she says it now.
        if (late > -0.15 && value(cue.vowel) > 0.4) { errors.push(Math.abs(late) * 1000); waiting.delete(cue); }
        // Nobody has seen this one.
        else if (late > 0.3) { errors.push(late * 1000); waiting.delete(cue); }
      }
    };
    // One of the pictures on the way takes a quarter of a second. `lead` looks at what the picture before has shown.
    trace.play(7.6, { stall: true, lead: () => { see(); return undefined; } });
    expect(results).toContain('line succeeded');
    expect(errors).toHaveLength(CUES);
    const sorted = [...errors].sort((one, other) => one - other);
    trace.measure('onset from its cue, p50, ms', sorted[9]!, 80);
    trace.measure('onset from its cue, p95, ms', sorted[18]!, 80);
    trace.end();
    actions.dispose();
  });

  it.each(RATES)('a line is interrupted with an open mouth, and the next one is the only one heard, at %i Hz', async (rate) => {
    const { vrm, actions, speech, session, results, tracks, trace, open } = await speaker('interrupted', rate);
    const sound = soundness(vrm);
    const line = { samples: new Int16Array(2 * SPEECH.rate).fill(6000), cues: Array.from({ length: 38 }, (_, at): Cue => ({ at: at * 1200, vowel: 'aa', weight: 0.9 })) };
    trace.watch(sound);
    trace.play(0.3);
    for (const id of ['first', 'second', 'third']) {
      session.submit({ id, action: 'say', text: id, mode: 'sound' });
      trace.ask({ say: id });
      trace.play(0.05);
      expect(speech.play(id, line)).toBe(true);
      trace.play(0.6, { stall: true });
      expect(open()).toBeGreaterThan(0.5);
      expect(session.cancel(id)).toBe(true);
      trace.ask({ cancel: id });
      // The newest picture that may still show an open mouth.
      let shut = 0;
      for (let time = 0; time < 0.3; time += 1 / rate) { trace.play(1 / rate); if (open() > 0.01) shut = time + 1 / rate; }
      trace.measure('mouth open after the interruption, ms', shut * 1000, 100);
      trace.measure('sounds that go on after the interruption', tracks.filter(({ playing }) => playing).length, 0);
      expect(results).toContain(`${id} cancelled`);
    }
    session.submit({ id: 'last', action: 'say', text: 'last', mode: 'sound' });
    trace.ask({ say: 'last' });
    trace.play(0.05);
    speech.play('last', line);
    trace.watch({ ...sound, 'sounds at once': { most: 1, of: () => tracks.filter(({ playing }) => playing).length } });
    trace.play(3);
    expect(results.filter(result => result.startsWith('last'))).toEqual(['last accepted', 'last running', 'last succeeded']);
    trace.end();
    actions.dispose();
  });
});
