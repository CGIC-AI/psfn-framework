import { CueTrack } from '../actions/cues.js';
import { asObject } from '../json.js';
import { isCue, SPEECH, type Recording } from './speech.js';

/** A recorded line with its words. */
export interface SpokenLine extends Recording { readonly text: string }

const fail = (why: string): never => { throw new Error(`The recorded line cannot be used: ${why}.`); };

/**
 * A line from two files: a description such as `line.json`, with `text`, `rate`, `samples` and `cues`, and its sound, a WAV
 * with one track of 16 bits at 24 kHz. Whatever else the description says is for people and is not read.
 */
export function readSpokenLine(description: unknown, sound: ArrayBuffer): SpokenLine {
  const { text, rate, samples: count, cues } = asObject(description) ?? fail('its description is no object');
  if (typeof text !== 'string' || text.trim() === '') return fail('it has no text');
  if (!Array.isArray(cues) || !cues.every(isCue)) return fail('its cues are no moments with a vowel');
  const samples = samplesOf(sound);
  if (rate !== SPEECH.rate || samples.length !== count) fail('the sound is not the one that it describes');
  if (samples.length === 0 || samples.length > SPEECH.line) fail('it is empty or too long');
  if (!new CueTrack().add(cues) || cues.some(({ at }) => at >= samples.length)) fail('its cues are not in order, or lie after its end');
  return { text, samples, cues };
}

function samplesOf(sound: ArrayBuffer): Int16Array {
  const file = new DataView(sound);
  const word = (at: number): string => String.fromCharCode(...new Uint8Array(sound, at, 4));
  if (sound.byteLength < 12 || word(0) !== 'RIFF' || word(8) !== 'WAVE') return fail('its sound is no WAV file');
  let fits = false;
  for (let at = 12; at + 8 <= sound.byteLength;) {
    const length = file.getUint32(at + 4, true);
    const from = at + 8;
    if (from + length > sound.byteLength) break;
    if (word(at) === 'fmt ' && length >= 16) {
      fits = file.getUint16(from, true) === 1 && file.getUint16(from + 2, true) === 1 && file.getUint32(from + 4, true) === SPEECH.rate && file.getUint16(from + 14, true) === 16;
    } else if (word(at) === 'data') {
      if (!fits) return fail('its sound does not have one track of 16 bits at 24 kHz');
      return Int16Array.from({ length: length >> 1 }, (_, index) => file.getInt16(from + 2 * index, true));
    }
    // Parts begin at even places.
    at = from + length + length % 2;
  }
  return fail('its sound ends before it has begun');
}
