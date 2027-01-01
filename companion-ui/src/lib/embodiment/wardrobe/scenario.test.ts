import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SkinnedMesh, Vector3, type Material } from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { LocalController, StageActions, type Cue, type SpeechChunk } from '../actions/index.js';
import { seeded } from '../chance.js';
import { Companion } from '../companion.js';
import { loadModel } from '../load-model.js';
import { motionsOf } from '../sidecars/index.js';
import { opened, SAMPLE, sampleFiles, sealed } from '../sidecars/sample-fixture.js';
import { readSpokenLine } from '../speech/line.js';
import { SPEECH, StreamedSpeech } from '../speech/speech.js';
import type { SoundTimeline } from '../speech/timeline.js';
import type { EmbodimentStage } from '../stage.js';
import { Places, Wardrobe } from './index.js';

/* Actions, speech, face, hands and clothes together on a figure of the sample, from what a controller asks for to what is drawn. Only the picture itself and the loudspeaker are missing. */

const FRAME = 16;
const EYE = new Vector3(0, 1.45, 1.8);
/** What the device says passes between its clock and the ear, in seconds. */
const LAG = 0.06;
const read = (name: string): Uint8Array => readFileSync(join(import.meta.dirname, SAMPLE, name));

async function onStage(folder: '' | 'sparse/' = '') {
  const avatar = await opened(await sealed(sampleFiles(read, folder)));
  const model = await loadModel(avatar.model, new AbortController().signal);
  const vrm = model.vrm!;
  const places = new Places(vrm, avatar.sidecars, { dress: () => Promise.resolve(), changed: () => undefined });
  const companion = await Companion.from(model, vrm, { random: seeded(5), traits: avatar.sidecars, places });
  await companion.learn(motionsOf(avatar), new AbortController().signal);
  const wardrobe = new Wardrobe(vrm, avatar, { dress: () => Promise.resolve(), refit: swap => companion.refit(swap, {}) });
  const captions: (string | null)[] = [];
  const results: string[] = [];
  const tracks: { playing: boolean }[] = [];
  const now = (): number => performance.now() / 1000;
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
    look: () => undefined, go: () => false, halt: () => undefined, dropGesture: () => undefined,
    setMouth: (shape: Parameters<Companion['mouth']['cue']>[0]) => { companion.mouth.cue(shape); },
    setSpeech: (source: Parameters<Companion['mouth']['hear']>[0]) => { companion.mouth.hear(source); },
    reach: () => false,
  } as unknown as EmbodimentStage;
  const actions = new StageActions(stage, { caption: (text) => { captions.push(text); } });
  const speech = actions.speech = new StreamedSpeech(timeline);
  stage.setSpeech(speech.loudness);
  const session = actions.connect((result) => { results.push(`${result.id} ${result.status}`); });
  const value = (name: string): number => vrm.expressionManager!.getExpression(name)?.weight ?? 0;
  const run = (seconds: number, each: () => void = () => undefined): void => {
    for (let frame = 0; frame < Math.round(seconds * 1000 / FRAME); frame += 1) {
      vi.advanceTimersByTime(FRAME);
      if (!companion.refitting) companion.advance(FRAME / 1000, EYE, false);
      each();
    }
  };
  /** How far her mouth is open, by what is drawn. */
  const open = (): number => ['aa', 'ih', 'ou', 'ee', 'oh'].reduce((sum, name) => sum + value(name), 0);
  const wrist = (): Vector3 => vrm.humanoid.getRawBoneNode('leftHand')!.getWorldPosition(new Vector3());
  return { avatar, vrm, companion, wardrobe, actions, speech, session, captions, results, tracks, value, run, open, wrist, now };
}

const base64 = (samples: Int16Array): string => btoa(String.fromCharCode(...new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)));
/** A line as a controller streams it, in pieces of 100 ms. */
function* pieces(samples: Int16Array, cues: readonly Cue[]): Generator<SpeechChunk & { readonly offset: number }> {
  for (let offset = 0; offset < samples.length; offset += SPEECH.chunk) {
    const end = Math.min(samples.length, offset + SPEECH.chunk);
    yield { offset, pcm: base64(samples.slice(offset, end)), final: end === samples.length, cues: cues.filter(({ at }) => at >= offset && at < end) };
  }
}

const meshOf = (vrm: VRM, material: string): SkinnedMesh | undefined => {
  let found: SkinnedMesh | undefined;
  vrm.scene.traverse((object) => { if (object instanceof SkinnedMesh && (object.material as Material).name === material) found = object; });
  return found;
};
/** The end of the sleeve on her left, where it is drawn. */
function cuffOf(jacket: SkinnedMesh): () => Vector3 {
  const { position } = jacket.geometry.attributes;
  const across = Array.from({ length: position!.count }, (_, at) => position!.getX(at));
  const cuff = across.indexOf(Math.max(...across));
  return () => jacket.localToWorld(jacket.getVertexPosition(cuff, new Vector3()));
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['performance', 'Date', 'requestAnimationFrame', 'cancelAnimationFrame', 'setInterval', 'clearInterval'] }); });
afterEach(() => { vi.useRealTimers(); });

describe('smile, blink, speak, interrupt and speak again', () => {
  const peer = (name: string): Uint8Array => readFileSync(join(import.meta.dirname, '../../../../../packages/embodiment/peer', name));
  const line = readSpokenLine(JSON.parse(new TextDecoder().decode(peer('line.spoken.json'))), new Uint8Array(peer('line.spoken.wav')).buffer);

  it('goes on with a wrist pinned and her clothes changed in between, and nothing of it is left behind', async () => {
    const she = await onStage();
    const { vrm, companion, wardrobe, actions, speech, session, results, tracks, value, run, open, wrist } = she;
    run(0.5);
    const posing = companion.posing!;
    const where = wrist().add(new Vector3(0.06, 0.22, 0.14));
    posing.reach('leftHand', where, { owner: 'person' });
    run(1);
    posing.pin('leftHand', true);
    posing.reach('leftHand', null, { owner: 'person' });
    run(0.5);
    const pinned = wrist();
    expect(pinned.distanceTo(where)).toBeLessThan(0.02);
    const strays: number[] = [];
    const stays = (): void => { strays.push(wrist().distanceTo(pinned)); };

    // She smiles, and blinks meanwhile.
    session.submit({ id: 'joy', action: 'express', name: 'joy', weight: 1, durationMs: 30_000 });
    let lids = 0;
    run(6, () => { lids = Math.max(lids, value('blink')); stays(); });
    expect(value('happy')).toBeGreaterThan(0.8);
    expect(lids).toBeGreaterThan(0.3);

    const released = { asked: 0, done: 0 };
    const gaps: number[] = [];
    // How far the sleeve ends from her wrist while nobody holds it.
    const other = await onStage();
    await other.wardrobe.wear({ garments: ['jacket'], shape: { build: -1 } });
    other.run(1);
    const loose = cuffOf(meshOf(other.vrm, 'Jacket')!)().distanceTo(other.wrist());
    other.actions.dispose();
    for (let round = 0; round < 4; round += 1) {
      session.submit({ id: `one-${round}`, action: 'say', text: line.text, mode: 'sound' });
      run(0.05);
      const cued = round % 2 === 0;
      expect(speech.play(line.text, cued ? line : { samples: line.samples, cues: [] })).toBe(true);
      expect(speech.lips).toBe(cued ? 'cues' : 'loudness');
      let widest = 0;
      run(0.45, () => { widest = Math.max(widest, open()); stays(); });
      expect(widest).toBeGreaterThan(0.2);

      // The clothes change in the middle of the line.
      await wardrobe.wear({ garments: round % 2 === 0 ? ['jacket'] : [], shape: { build: round % 3 - 1 } });
      run(0.1, stays);
      const jacket = meshOf(vrm, 'Jacket');
      expect(jacket !== undefined).toBe(round % 2 === 0);
      if (jacket) {
        released.asked += 1;
        jacket.geometry.addEventListener('dispose', () => { released.done += 1; });
        gaps.push(cuffOf(jacket)().distanceTo(wrist()));
      }

      // Interrupted while her mouth is open: shut within 100 ms, and the sound is over.
      for (let wait = 0; wait < 90 && open() < 0.25; wait += 1) run(FRAME / 1000);
      expect(open()).toBeGreaterThan(0.25);
      expect(tracks.at(-1)!.playing).toBe(true);
      expect(session.cancel(`one-${round}`)).toBe(true);
      run(0.1, stays);
      expect(open()).toBeLessThan(0.01);
      expect(tracks.at(-1)!.playing).toBe(false);
      expect(results).toContain(`one-${round} cancelled`);

      // At once the next one, to its end. What belonged to the first has no place in it.
      session.submit({ id: `two-${round}`, action: 'say', text: line.text, mode: 'sound' });
      run(0.05, stays);
      speech.play(line.text, line);
      widest = 0;
      run(0.5, () => { widest = Math.max(widest, open()); stays(); });
      expect(widest).toBeGreaterThan(0.5);
      expect(tracks.filter(({ playing }) => playing)).toHaveLength(1);
      run(2.2, stays);
      expect(results).toContain(`two-${round} succeeded`);
      expect(open()).toBeLessThan(0.01);
      expect(value('happy')).toBeGreaterThan(0.8);
    }
    expect(Math.max(...strays), 'the pinned wrist, in metres').toBeLessThan(0.01);
    // The sleeve ends at her wrist, wherever that is held.
    for (const gap of gaps) expect(Math.abs(gap - loose)).toBeLessThan(0.02);
    expect(released).toEqual({ asked: 2, done: 2 });
    expect(results.filter(result => result.endsWith('failed') || result.endsWith('rejected'))).toEqual([]);
    actions.dispose();
  }, 60_000);

  it('says hello aloud with the recorded line, and with words to read while she is muted or nobody has recorded one', async () => {
    const { actions, speech, captions, tracks, run, open } = await onStage();
    const told: string[] = [];
    const greeting = { gesture: 'wave', expression: 'joy', line: 'Only to read.' };
    const controllers = [greeting, { ...greeting, spoken: line }].map(one => new LocalController(actions.scheduler, (text) => { told.push(text); }, one, undefined, () => actions.speech));
    const [silent, heard] = controllers as [LocalController, LocalController];
    run(0.3);
    heard.enter('Hello');
    let widest = 0;
    run(1, () => { widest = Math.max(widest, open()); });
    expect(captions).toEqual([line.text]);
    expect(speech.lips).toBe('cues');
    expect(widest).toBeGreaterThan(0.5);
    expect(tracks.map(({ playing }) => playing)).toEqual([true]);
    run(5);
    expect([captions.at(-1), speech.lips, open() < 0.01]).toEqual([null, null, true]);
    silent.enter('Hello');
    run(0.5);
    expect(captions.at(-1)).toBe('Only to read.');
    run(6);
    actions.speech = null;
    heard.enter('Hello');
    run(0.5);
    expect(captions.at(-1)).toBe('Only to read.');
    expect(tracks).toHaveLength(1);
    expect(told).toEqual([]);
    actions.dispose();
  }, 30_000);

  it('moves her lips with what is heard: twenty cues, 95 of 100 within 80 ms', async () => {
    const { actions, speech, session, value, run, now, results } = await onStage();
    const vowels = ['aa', 'ih', 'ou', 'ee', 'oh'] as const;
    // One every 230 to 390 ms, each shut again before the next.
    const onsets = Array.from({ length: 20 }, (_, index) => ({ at: 4800 + index * 7200 + index * 977 % 1900, vowel: vowels[index % 5]! }));
    const cues = onsets.flatMap(({ at, vowel }) => [{ at, vowel, weight: 0.8 }, { at: at + 2400, vowel, weight: 0.8 }, { at: at + 3600, vowel, weight: 0 }]);
    const samples = new Int16Array(7 * SPEECH.rate).fill(6000);
    run(0.3);
    session.submit({ id: 'line', action: 'say', text: 'Twenty.', mode: 'sound' });
    run(0.05);
    const stream = [...pieces(samples, cues)];
    const errors: number[] = [];
    let begun = NaN;
    const waiting = new Set(onsets);
    run(7.6, () => {
      // A controller that stays half a second ahead.
      while (stream.length > 0 && stream[0]!.offset / SPEECH.rate < (Number.isNaN(begun) ? 0 : now() - begun) + 0.5) speech.receive(stream.shift()!);
      const state = speech.state();
      if (state.phase === 'playing') begun = now() - state.sample / SPEECH.rate;
      // Half of the way up is where somebody would say that she says it now.
      for (const cue of waiting) if (!Number.isNaN(begun) && value(cue.vowel) > 0.4 && Math.abs(now() - begun - cue.at / SPEECH.rate) < 0.15) {
        errors.push(Math.abs(now() - begun - cue.at / SPEECH.rate) * 1000);
        waiting.delete(cue);
      }
    });
    expect(results).toContain('line succeeded');
    expect(errors).toHaveLength(20);
    expect(errors.sort((a, b) => a - b)[18]).toBeLessThanOrEqual(80);
    actions.dispose();
  }, 30_000);
});

it('shows the words of a figure that has no lips, also when they are heard', async () => {
  const { vrm, actions, speech, session, captions, results, run } = await onStage('sparse/');
  expect(vrm.expressionManager!.getExpression('aa')).toBeNull();
  session.submit({ id: 'read', action: 'say', text: 'Only to read.', mode: 'caption' });
  run(0.1);
  expect(captions).toEqual(['Only to read.']);
  run(2);
  expect(captions).toEqual(['Only to read.', null]);
  session.submit({ id: 'heard', action: 'say', text: 'Heard as well.', mode: 'sound' });
  run(0.1);
  speech.play('Heard as well.', { samples: new Int16Array(SPEECH.rate / 2).fill(6000), cues: [{ at: 0, vowel: 'aa', weight: 1 }] });
  expect(captions.at(-1)).toBe('Heard as well.');
  run(0.8);
  expect(captions.at(-1)).toBeNull();
  expect(results.filter(result => result.endsWith('succeeded'))).toEqual(['read succeeded', 'heard succeeded']);
  actions.dispose();
});
