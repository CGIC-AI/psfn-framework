import type { CueTrack, SoundState, Vowel } from '@cgic/psfn-embodiment/actions';

/** A voice without words: sung vowels that are calculated here, so the page needs no recording and no speech service. */

/** The three resonances that make each vowel, in hertz. */
const VOWELS = {
  aa: [730, 1090, 2440], ee: [530, 1840, 2480], ih: [390, 1990, 2550], oh: [570, 840, 2410], ou: [440, 1020, 2240],
} as const satisfies Record<Vowel, readonly number[]>;
const NAMES = Object.keys(VOWELS) as Vowel[];
/** How strong each resonance is, and how narrow. */
const STRENGTHS = [1, 0.5, 0.2] as const;
const NARROW = 9;
/** Height of the voice in hertz, and how much it falls from the beginning of a sentence to its end. */
const PITCH = 215;
const FALL = 50;
/** Syllables of each sentence, and the pause behind it in seconds. */
const SENTENCES = [5, 8, 4] as const;
const PAUSE = 0.35;
/** Cues count time in samples; this is how many a second has. */
const RATE = 24_000;

export interface Voice {
  state: () => SoundState;
  stop: () => void;
}

const between = (low: number, high: number): number => low + Math.random() * (high - low);

/** Says something, and adds to `cues` which vowel is heard when. */
export function speak(context: AudioContext, cues: CueTrack): Voice {
  const throat = new OscillatorNode(context, { type: 'sawtooth', frequency: PITCH });
  const mouth = new GainNode(context, { gain: 0 });
  const end = new GainNode(context);
  const resonances = STRENGTHS.map((gain, index) => {
    const resonance = new BiquadFilterNode(context, { type: 'bandpass', Q: NARROW, frequency: VOWELS.aa[index]! });
    throat.connect(resonance).connect(new GainNode(context, { gain })).connect(mouth);
    return resonance;
  });
  mouth.connect(end).connect(context.destination);

  const start = context.currentTime + 0.1;
  const cue = (time: number, vowel: Vowel, weight: number): void => { cues.add([{ at: Math.round((time - start) * RATE), vowel, weight }]); };
  let time = start;
  throat.start(time);
  for (const syllables of SENTENCES) {
    for (let syllable = 0; syllable < syllables; syllable += 1) {
      const length = between(0.13, 0.24) * (syllable === syllables - 1 ? 1.6 : 1);
      const vowel = NAMES[Math.floor(Math.random() * NAMES.length)]!;
      const loudness = between(0.5, 0.8);
      resonances.forEach((resonance, index) => { resonance.frequency.setTargetAtTime(VOWELS[vowel][index]!, time, 0.02); });
      throat.frequency.setTargetAtTime(PITCH - FALL * syllable / syllables + between(-12, 18), time, 0.04);
      mouth.gain.setTargetAtTime(loudness, time, 0.02);
      cue(time + 0.04, vowel, loudness);
      mouth.gain.setTargetAtTime(0.02, time + length * 0.7, 0.025);
      cue(time + length * 0.7, vowel, loudness);
      cue(time + length * 0.98, vowel, 0.05);
      time += length;
    }
    mouth.gain.setTargetAtTime(0, time, 0.03);
    time += PAUSE;
  }
  throat.stop(time);
  let ended = false;
  throat.addEventListener('ended', () => {
    ended = true;
    end.disconnect();
  }, { once: true });
  return {
    state() {
      if (ended) return { phase: 'ended' };
      const heard = context.currentTime - (context.outputLatency || 0) - start;
      return heard < 0 ? { phase: 'waiting' } : { phase: 'playing', sample: Math.round(heard * RATE) };
    },
    stop() {
      if (ended) return;
      end.gain.setTargetAtTime(0, context.currentTime, 0.003);
      throat.stop(context.currentTime + 0.015);
    },
  };
}
