/**
 * Speech-like audio made in code, so turn-detection tests know exactly where
 * each sound starts and ends. Mono at 16 kHz; levels are RMS in dBFS.
 */

const RATE = 16_000;

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function atLevel(sound: Float64Array, dbfs: number): Float64Array {
  let energy = 0;
  for (const sample of sound) energy += sample * sample;
  const gain = 10 ** (dbfs / 20) / Math.sqrt(energy / sound.length);
  return sound.map(sample => sample * gain);
}

/** Room noise: mostly low frequencies, its level swelling by 3 dB either way. */
export function roomNoise(seconds: number, dbfs: number, seed = 1): Float64Array {
  const next = random(seed);
  let low = 0;
  return atLevel(Float64Array.from({ length: Math.round(seconds * RATE) }, (_, index) => {
    low += (next() * 2 - 1 - low) * 0.12;
    return low * 10 ** ((3 * Math.sin((2 * Math.PI * index) / RATE / 1.7)) / 20);
  }), dbfs);
}

/**
 * A voice talking without a real pause: pitch and overtones in syllables of a
 * quarter second. Every fourth is followed by 90 ms of near silence, as between
 * words; even fast continuous speech drops that far about once a second.
 */
export function voice(seconds: number, dbfs: number, pitchHz = 140): Float64Array {
  return atLevel(Float64Array.from({ length: Math.round(seconds * RATE) }, (_, index) => {
    const time = index / RATE;
    const betweenWords = time % 1.09 > 1 && seconds - time > 0.1;
    const syllable = betweenWords ? 0.03 : Math.min(1, 3 * Math.abs(Math.sin(Math.PI * 4 * (time % 1.09) + 0.35)));
    let sample = 0;
    for (let overtone = 1; overtone * pitchHz < 3_600; overtone += 1) {
      const hz = overtone * pitchHz;
      const loudness = 1 / (1 + ((hz - 500) / 400) ** 2) + 0.3 / (1 + ((hz - 1_600) / 500) ** 2);
      sample += loudness * Math.sin(2 * Math.PI * hz * time + overtone);
    }
    return sample * syllable ** 2;
  }), dbfs);
}

/** One held note, the same loudness throughout. */
export function heldNote(seconds: number, dbfs: number): Float64Array {
  return atLevel(Float64Array.from(
    { length: Math.round(seconds * RATE) },
    (_, index) => Math.sin((2 * Math.PI * 220 * index) / RATE) + 0.4 * Math.sin((2 * Math.PI * 660 * index) / RATE),
  ), dbfs);
}

/** A cough or a knock: a burst of noise that dies away. */
export function burst(seconds: number, dbfs: number): Float64Array {
  const next = random(7);
  const length = Math.round(seconds * RATE);
  return atLevel(Float64Array.from({ length }, (_, index) => (next() * 2 - 1) * (1 - (0.7 * index) / length)), dbfs);
}

/** Lays sounds over the room at their start times and returns PCM16LE. */
export function mixToPcm(room: Float64Array, sounds: Array<[startSeconds: number, sound: Float64Array]>): Buffer {
  const track = Float64Array.from(room);
  for (const [startSeconds, sound] of sounds) {
    const start = Math.round(startSeconds * RATE);
    sound.forEach((sample, index) => { track[start + index]! += sample; });
  }
  const pcm = Buffer.alloc(track.length * 2);
  track.forEach((sample, index) => {
    pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32_767), index * 2);
  });
  return pcm;
}
