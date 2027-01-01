// node line.mjs [folder]   Makes the test line: a calculated voice, and a file that says which vowel is heard when.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const RATE = 24_000;
export const TEXT = 'Hello. It is good to see you.';

/**
 * The sounds of the line. `f` are the resonances of the throat in hertz. `voice`, `breath` and `hiss` say how loud each
 * source is, `high` where the hiss lies. `shape` is the mouth that goes with it.
 */
const SOUNDS = {
  _: { ms: 90 },
  hh: { ms: 70, f: [500, 1600, 2500], breath: 0.25 },
  eh: { ms: 95, f: [560, 1800, 2500], voice: 0.9, shape: ['ee', 0.6] },
  l: { ms: 75, f: [360, 1200, 2700], voice: 0.55, shape: ['ih', 0.2] },
  ow: { ms: 260, f: [560, 950, 2400], to: [420, 820, 2350], voice: 1, shape: ['oh', 0.8] },
  ih: { ms: 85, f: [410, 1950, 2550], voice: 1.2, shape: ['ih', 0.5] },
  t: { ms: 70, f: [400, 1800, 2600], hiss: 0.35, high: 4500, closed: 0.6 },
  z: { ms: 90, f: [300, 1700, 2600], voice: 0.3, hiss: 0.12, high: 6000, shape: ['ih', 0.15] },
  g: { ms: 70, f: [280, 1500, 2100], voice: 0.25, hiss: 0.15, high: 1800, closed: 0.6 },
  uh: { ms: 120, f: [450, 1100, 2350], voice: 0.95, shape: ['ou', 0.5] },
  d: { ms: 60, f: [300, 1750, 2600], voice: 0.25, hiss: 0.2, high: 3800, closed: 0.6 },
  ax: { ms: 70, f: [470, 1350, 2400], voice: 1.1, shape: ['ou', 0.35] },
  s: { ms: 125, f: [350, 1700, 2600], hiss: 0.3, high: 6200, shape: ['ih', 0.12] },
  iy: { ms: 190, f: [300, 2250, 2950], voice: 2.2, shape: ['ih', 0.65] },
  y: { ms: 60, f: [290, 2150, 2900], voice: 1.6, shape: ['ih', 0.3] },
  uw: { ms: 290, f: [340, 1150, 2300], to: [320, 850, 2250], voice: 1.7, shape: ['ou', 0.75] },
};
const LINE = '_ hh eh l ow _ _ _ ih t ih z g uh d t ax s iy y uw _'.split(' ');
/** Width of the three resonances in hertz. */
const WIDTHS = [70, 100, 150];
/** Height of the voice where the line begins and ends, and its rise on the words that matter. */
const PITCH = { from: 225, to: 175, rise: 30 };
const STRESSED = new Set(['ow', 'uh', 'iy']);
/** A cue at least this often, because a mouth shape that nothing renews fades. */
const RENEW = 0.08 * RATE;

/** A filter that rings at one frequency. */
function resonance() {
  let [one, two] = [0, 0];
  return (input, hertz, width) => {
    const radius = Math.exp(-Math.PI * width / RATE);
    const [back, forth] = [2 * radius * Math.cos(2 * Math.PI * hertz / RATE), -radius * radius];
    const output = (1 - back - forth) * input + back * one + forth * two;
    [two, one] = [one, output];
    return output;
  };
}

/** The same noise every time. */
function noise(seed) {
  let state = seed;
  return () => {
    state = state + 0x6D2B79F5 | 0;
    let mixed = Math.imul(state ^ state >>> 15, 1 | state);
    mixed = mixed + Math.imul(mixed ^ mixed >>> 7, 61 | mixed) ^ mixed;
    return ((mixed ^ mixed >>> 14) >>> 0) / 2 ** 31 - 1;
  };
}

/** The samples of the line and its cues. */
export function makeLine() {
  let from = 0;
  let throatNow = SOUNDS.hh.f;
  const parts = LINE.map((name) => {
    // In a pause the throat stays as it was.
    const sound = { f: throatNow, voice: 0, breath: 0, hiss: 0, high: 5000, closed: 0, ...SOUNDS[name] };
    const part = { name, ...sound, from, to: from + sound.ms * RATE / 1000, glide: sound.to ?? sound.f };
    from = part.to;
    throatNow = part.glide;
    return part;
  });
  const throat = WIDTHS.map(resonance);
  const teeth = resonance();
  const random = noise(7);
  const wave = new Float64Array(from);
  const now = { f: [...parts[0].f], voice: 0, breath: 0, hiss: 0, pitch: PITCH.from };
  const glide = (key, goal, ms) => { now[key] += (goal - now[key]) * (1 - Math.exp(-1000 / (ms * RATE))); };
  let phase = 0;
  let before = 0;
  let part = 0;
  for (let at = 0; at < from; at += 1) {
    if (at >= parts[part].to) part += 1;
    const { name, f, glide: end, voice, breath, hiss, high, closed, from: begin, to } = parts[part];
    const way = (at - begin) / (to - begin);
    // A stop is silent while the tongue closes, and then bursts.
    const burst = closed === 0 || way > closed ? 1 : 0;
    now.f = now.f.map((value, index) => value + (f[index] + (end[index] - f[index]) * way - value) * (1 - Math.exp(-1000 / (14 * RATE))));
    glide('voice', voice, 9);
    glide('breath', breath * burst, 8);
    glide('hiss', hiss * burst, 4);
    glide('pitch', PITCH.from + (PITCH.to - PITCH.from) * at / from + (STRESSED.has(name) ? PITCH.rise : 0), 45);
    phase = (phase + now.pitch * (1 + 0.006 * Math.sin(at * 2 * Math.PI * 5.2 / RATE)) / RATE) % 1;
    // The folds open slowly, shut fast, and stay shut for the rest of each round.
    const open = phase < 0.45 ? 0.5 - 0.5 * Math.cos(Math.PI * phase / 0.45) : phase < 0.62 ? Math.cos(Math.PI / 2 * (phase - 0.45) / 0.17) : 0;
    const pulse = (open - before) * 6;
    before = open;
    const air = random();
    const source = pulse * now.voice + air * (now.breath * 0.5 + now.voice * 0.02);
    const voiced = throat.reduce((sound, ring, index) => ring(sound, now.f[index], WIDTHS[index]), source);
    wave[at] = voiced + teeth(air, high, 1600) * now.hiss * 0.5;
  }
  const loudest = wave.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
  const samples = Int16Array.from(wave, value => Math.round(value / loudest * 0.7 * 32_767));

  const cues = [];
  for (const { shape, from: begin, to } of parts) {
    if (!shape) continue;
    const [vowel, weight] = shape;
    // Lips arrive in the first quarter of a sound and leave in the last.
    const [first, last] = [begin + (to - begin) / 4, to - (to - begin) / 4];
    const steps = Math.ceil((last - first) / RENEW);
    for (let step = 0; step <= steps; step += 1) cues.push({ at: Math.round(first + (last - first) * step / steps), vowel, weight });
  }
  // Shut in the pause between the sentences and at the end.
  const spoken = [...cues];
  for (const { name, from: begin } of parts) {
    const last = name === '_' ? spoken.findLast(({ at }) => at < begin) : undefined;
    if (last && begin - last.at < RENEW) cues.push({ at: Math.round(begin + 0.03 * RATE), vowel: last.vowel, weight: 0 });
  }
  return { text: TEXT, samples, cues: cues.sort((a, b) => a.at - b.at) };
}

/** A sound file with one track of 16 bits. */
function wav(samples) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + samples.byteLength, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24); header.writeUInt32LE(RATE * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write('data', 36); header.writeUInt32LE(samples.byteLength, 40);
  return Buffer.concat([header, Buffer.from(samples.buffer)]);
}

/** A line as it lies in this folder: `line` is the calculated one, for measuring, and `line.spoken` the one in a human voice. */
export function readLine(name = 'line') {
  const { text, sound, cues } = JSON.parse(readFileSync(join(HERE, `${name}.json`), 'utf8'));
  const data = readFileSync(join(HERE, sound)).subarray(44);
  return { text, cues, samples: Int16Array.from({ length: data.length / 2 }, (_, at) => data.readInt16LE(2 * at)) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const folder = process.argv[2] ?? HERE;
  const { text, samples, cues } = makeLine();
  const about = { text, sound: 'line.wav', rate: RATE, samples: samples.length, origin: 'Calculated by line.mjs. No recording and no speech service was used.' };
  writeFileSync(join(folder, 'line.wav'), wav(samples));
  writeFileSync(join(folder, 'line.json'), `${JSON.stringify(about, null, 2).slice(0, -2)},\n  "cues": [\n${cues.map(cue => `    ${JSON.stringify(cue)}`).join(',\n')}\n  ]\n}\n`);
  console.log(`line.wav  ${(samples.length / RATE).toFixed(2)} s, ${cues.length} cues`);
}
