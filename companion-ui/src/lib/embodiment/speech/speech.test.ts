// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CueTrack, type Cue } from '../actions/cues.js';
import type { SpeechChunk } from '../actions/messages.js';
import { readSpokenLine } from './line.js';
import { SPEECH, StreamedSpeech } from './speech.js';
import type { SoundTimeline } from './timeline.js';

/** A device whose clock the test moves, 50 ms ahead of what is heard. It keeps what was played in each track. */
function device() {
  const clock = { now: 10, lag: 0.05, running: true };
  const tracks: { pieces: { at: number; length: number; first: number }[]; stopped: boolean }[] = [];
  const timeline: SoundTimeline = {
    get now() { return clock.now; },
    get heard() { return clock.now - clock.lag; },
    get running() { return clock.running; },
    open() {
      const track = { pieces: [] as { at: number; length: number; first: number }[], stopped: false };
      tracks.push(track);
      return {
        play(wave, at) { expect(track.stopped).toBe(false); track.pieces.push({ at, length: wave.length, first: wave[0]! }); },
        stop() { track.stopped = true; },
      };
    },
  };
  const speech = new StreamedSpeech(timeline);
  const cues = new CueTrack();
  speech.start('A line.', cues);
  return { clock, tracks, speech, cues, pass: (seconds: number) => { clock.now += seconds; return speech.state(); } };
}

const base64 = (samples: Int16Array): string => btoa(String.fromCharCode(...new Uint8Array(samples.buffer)));
const wave = (length: number, value = 8000): string => base64(new Int16Array(length).fill(value));
/** 100 ms, beginning at so many of them. */
const piece = (at: number, over: Partial<SpeechChunk> = {}): SpeechChunk => ({ offset: at * 2400, pcm: wave(2400), final: false, cues: [], ...over });
const cue = (at: number, weight = 1, vowel: Cue['vowel'] = 'aa'): Cue => ({ at, vowel, weight });
const BROKEN = { phase: 'failed', reason: 'streamError' };

describe('streamed speech', () => {
  it('begins after 200 ms of sound, without a break between the pieces, and ends when the last sample was heard', () => {
    const { clock, tracks, speech, pass } = device();
    speech.receive(piece(0));
    expect(pass(0.05)).toEqual({ phase: 'waiting' });
    expect(tracks[0]!.pieces).toEqual([]);
    speech.receive(piece(1));
    speech.receive(piece(2, { pcm: wave(1200), final: true }));
    const { pieces } = tracks[0]!;
    expect(pieces.map(({ length }) => length)).toEqual([2400, 2400, 1200]);
    expect(pieces[0]!.at - clock.now).toBeGreaterThan(0.01);
    expect(pieces[1]!.at - pieces[0]!.at).toBeCloseTo(0.1, 9);
    expect(pieces[2]!.at - pieces[1]!.at).toBeCloseTo(0.1, 9);
    expect(pieces[0]!.first).toBeCloseTo(8000 / 32_768);
    const begin = pieces[0]!.at;
    // Planned is not heard: the device is 50 ms behind.
    expect(pass(begin + 0.04 - clock.now)).toEqual({ phase: 'waiting' });
    expect(pass(begin + 0.15001 - clock.now)).toEqual({ phase: 'playing', sample: 2400 });
    expect(pass(begin + 0.295 - clock.now)).toMatchObject({ phase: 'playing' });
    expect(pass(0.01)).toEqual({ phase: 'ended' });
  });

  it('begins with less when that is all there is', () => {
    const { tracks, speech } = device();
    speech.receive(piece(0, { pcm: wave(100), final: true }));
    expect(tracks[0]!.pieces).toHaveLength(1);
  });

  it.each<[string, SpeechChunk]>([
    ['a gap', piece(3)],
    ['a piece that came before', piece(1)],
    ['an offset that is no number', piece(2, { offset: '4800' })],
    ['an odd number of bytes', piece(2, { pcm: btoa('abc') })],
    ['something that is no base64', piece(2, { pcm: '*'.repeat(8) })],
    ['base64 with a space in it', piece(2, { pcm: `${wave(3)} ` })],
    ['base64 with bits left over', piece(2, { pcm: 'AAB=' })],
    ['no sound', piece(2, { pcm: '' })],
    ['too much at once', piece(2, { pcm: wave(2401) })],
    ['no word about the end', piece(2, { final: 1 })],
    ['a cue before the piece', piece(2, { cues: [cue(4799)] })],
    ['a cue behind the piece', piece(2, { cues: [cue(7200)] })],
    ['a cue with something added', piece(2, { cues: [{ ...cue(4800), loud: 1 }] })],
    ['a cue twice', piece(2, { cues: [cue(4800), cue(4800, 0)] })],
    ['cues out of order', piece(2, { cues: [cue(4900), cue(4800)] })],
  ])('ends the line at %s, and at nothing less', (_, wrong) => {
    const { speech, pass, cues } = device();
    speech.receive(piece(0)); speech.receive(piece(1));
    expect(pass(0.1)).toMatchObject({ phase: 'playing' });
    expect(speech.receive(wrong)).toBe(true);
    expect(speech.state()).toEqual(BROKEN);
    expect(cues.spoken).toBe(false);
    speech.receive(piece(2));
    expect(speech.state()).toEqual(BROKEN);
  });

  it('takes the last of a piece\'s samples for a cue, and nothing after the end', () => {
    const { speech, pass } = device();
    speech.receive(piece(0, { cues: [cue(0), cue(2399, 0)] }));
    speech.receive(piece(1, { final: true }));
    expect(pass(0.1)).toMatchObject({ phase: 'playing' });
    speech.receive(piece(2));
    expect(speech.state()).toEqual(BROKEN);
  });

  it('takes one second ahead, no more, before it begins and while it plays', () => {
    const { speech, pass } = device();
    for (let at = 0; at < 10; at += 1) speech.receive(piece(at));
    expect(speech.state()).toEqual({ phase: 'waiting' });
    pass(0.125);
    speech.receive(piece(10));
    expect(pass(0.01)).toMatchObject({ phase: 'playing' });
    speech.receive(piece(11));
    expect(speech.state()).toEqual(BROKEN);
  });

  it('takes a line of a minute and not a sample more', () => {
    const { speech, pass } = device();
    for (let at = 0; at < 600; at += 1) { speech.receive(piece(at)); pass(0.1); }
    expect(speech.state()).toMatchObject({ phase: 'playing' });
    speech.receive(piece(600, { pcm: wave(1), final: true }));
    expect(speech.state()).toEqual(BROKEN);
  });

  it('waits two seconds for a line to begin', () => {
    const { speech, pass } = device();
    expect(pass(1.99)).toEqual({ phase: 'waiting' });
    expect(pass(0.02)).toEqual(BROKEN);
    const late = device();
    late.pass(1.9);
    late.speech.receive(piece(0));
    expect(late.pass(1.9)).toEqual({ phase: 'waiting' });
    expect(late.pass(0.2)).toEqual(BROKEN);
    expect(speech.receive(piece(0))).toBe(true);
    expect(speech.state()).toEqual(BROKEN);
  });

  it('holds still with closed lips when the sound runs out, and goes on from there', () => {
    const { clock, tracks, speech, pass, cues } = device();
    speech.receive(piece(0, { cues: [cue(0), cue(2399)] }));
    speech.receive(piece(1, { cues: Array.from({ length: 24 }, (_, at) => cue(2400 + at * 100)) }));
    const end = tracks[0]!.pieces[1]!.at + 0.1;
    pass(end + 0.05 - clock.now - 0.01);
    expect(cues.at(4500).aa).toBe(1);
    expect(pass(0.07)).toEqual({ phase: 'playing', sample: 4800 });
    const closing = cues.at(4800).aa;
    expect(closing).toBeGreaterThan(0);
    expect(closing).toBeLessThan(0.6);
    expect(pass(0.07)).toEqual({ phase: 'playing', sample: 4800 });
    expect(cues.at(4800).aa).toBe(0);
    // 180 ms without sound.
    speech.receive(piece(2, { cues: [cue(4800)], final: true }));
    const again = tracks[0]!.pieces[2]!.at;
    expect(again).toBeGreaterThan(clock.now);
    expect(pass(again + 0.10001 - clock.now)).toEqual({ phase: 'playing', sample: 4800 + 1200 });
    expect(pass(0.05)).toEqual({ phase: 'ended' });
  });

  it('gives a line up after 250 ms without sound', () => {
    const { clock, tracks, speech, pass } = device();
    speech.receive(piece(0)); speech.receive(piece(1));
    const end = tracks[0]!.pieces[1]!.at + 0.1;
    expect(pass(end + 0.24 - clock.now)).toMatchObject({ phase: 'playing' });
    clock.now += 0.02;
    // Nobody looked in between, as in a hidden page; the piece still comes too late.
    speech.receive(piece(2));
    expect(tracks[0]!.pieces).toHaveLength(2);
    expect(speech.state()).toEqual(BROKEN);
  });

  it('never lets an old line sound again', () => {
    const { clock, tracks, speech, pass, cues } = device();
    for (let at = 0; at < 5; at += 1) speech.receive(piece(at, { cues: [cue(at * 2400)] }));
    expect(pass(0.1)).toMatchObject({ phase: 'playing' });
    speech.stop();
    expect(tracks[0]!.stopped).toBe(true);
    expect(speech.receive(piece(5))).toBe(false);
    expect(speech.loudness()).toBe(0);
    speech.start('Another line.', new CueTrack());
    expect(speech.state()).toEqual({ phase: 'waiting' });
    // What was still on its way for the old line.
    speech.receive(piece(5));
    expect(tracks.map(({ pieces }) => pieces.length)).toEqual([5, 0]);
    expect(speech.state()).toEqual(BROKEN);
    speech.start('A third.', new CueTrack());
    speech.receive(piece(0, { final: true }));
    expect(tracks[2]!.pieces[0]!.at - clock.now).toBeLessThan(0.03);
    expect(tracks[0]!.pieces).toHaveLength(5);
    expect(cues.at(0).aa).toBe(1);
  });

  it('fails when the device stops playing, and without a line', () => {
    const { clock, speech } = device();
    speech.receive(piece(0)); speech.receive(piece(1));
    clock.running = false;
    expect(speech.state()).toEqual({ phase: 'failed', reason: 'audioUnavailable' });
    speech.stop();
    expect(speech.state()).toEqual({ phase: 'failed', reason: 'audioUnavailable' });
  });

  it('knows how loud she is heard, for lines without cues', () => {
    const { clock, tracks, speech, cues } = device();
    speech.receive(piece(0, { pcm: wave(2400, 0) }));
    speech.receive(piece(1, { pcm: wave(2400, 12_000) }));
    speech.receive(piece(2, { pcm: wave(2400, 1000), final: true }));
    const begin = tracks[0]!.pieces[0]!.at + clock.lag;
    const at = (seconds: number): number => { clock.now = begin + seconds; return speech.loudness(); };
    expect(at(-0.01)).toBe(0);
    expect(at(0.05)).toBe(0);
    expect(at(0.15)).toBe(1);
    expect(at(0.25)).toBeGreaterThan(0.2);
    expect(at(0.25)).toBeLessThan(0.6);
    expect(at(0.31)).toBe(0);
    expect(cues.spoken).toBe(false);
    expect(speech.lips).toBe('loudness');
  });

  it('plays a line that the page has itself, whole, and only if it is the one she is about to say', () => {
    const { tracks, speech, cues, pass } = device();
    const recording = { samples: new Int16Array(3 * SPEECH.rate).fill(5), cues: [cue(0), cue(70_000)] };
    expect(speech.play('Another line.', recording)).toBe(false);
    expect(speech.play('A line.', recording)).toBe(true);
    expect(speech.play('A line.', recording)).toBe(false);
    expect(tracks[0]!.pieces).toMatchObject([{ length: 72_000 }]);
    expect(cues.spoken).toBe(true);
    expect(speech.lips).toBe('cues');
    expect(speech.queued).toBeGreaterThanOrEqual(3);
    expect(pass(1)).toMatchObject({ phase: 'playing' });
    expect(speech.queued).toBeGreaterThan(1.9);
    expect(speech.queued).toBeLessThan(2.3);
    expect(pass(2.2)).toEqual({ phase: 'ended' });
    expect(speech.queued).toBe(0);
    speech.start('A line.', new CueTrack());
    // Nobody knows yet whether cues will come with the sound.
    expect(speech.lips).toBeNull();
    speech.stop();
    expect(speech.lips).toBeNull();
  });
});

describe('a recorded line', () => {
  const PEER = resolve(import.meta.dirname, '../../../../../packages/embodiment/peer');
  const fileOf = (name: string): ArrayBuffer => new Uint8Array(readFileSync(join(PEER, name))).buffer;
  const about = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(PEER, name), 'utf8')) as Record<string, unknown>;

  it.each(['line', 'line.spoken'])('is read from the files of the package: %s', (name) => {
    const { text, samples, cues } = readSpokenLine(about(`${name}.json`), fileOf(`${name}.wav`));
    expect(text).toMatch(/^Hello/u);
    expect(samples).toHaveLength(about(`${name}.json`).samples as number);
    expect(samples.reduce((most, value) => Math.max(most, Math.abs(value)), 0)).toBeGreaterThan(5000);
    const { speech, cues: track } = device();
    speech.start(text, track);
    expect(speech.play(text, { samples, cues })).toBe(true);
    expect(speech.lips).toBe('cues');
  });

  it('is refused with the reason when description and sound do not go together', () => {
    const sound = fileOf('line.wav');
    const good = about('line.json');
    const stereo = fileOf('line.wav');
    new DataView(stereo).setUint16(22, 2, true);
    for (const [description, file, why] of [
      [[], sound, 'no object'], [{ ...good, text: ' ' }, sound, 'no text'], [{ ...good, samples: 5 }, sound, 'not the one'], [{ ...good, rate: 48_000 }, sound, 'not the one'],
      [{ ...good, cues: [{ at: 1, vowel: 'aa' }] }, sound, 'no moments'], [{ ...good, cues: [cue(9), cue(3)] }, sound, 'not in order'], [{ ...good, cues: [cue(1e6)] }, sound, 'after its end'],
      [good, stereo, 'one track'], [good, sound.slice(0, 1000), 'ends before'], [good, new ArrayBuffer(3), 'no WAV'],
    ] as const) expect(() => readSpokenLine(description, file), why).toThrow(why);
  });
});
