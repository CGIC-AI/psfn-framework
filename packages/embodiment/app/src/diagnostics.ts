/** What the app measures of itself. Numbers and words from short lists, so that nothing personal can be in it. */
export interface Measured {
  /** Milliseconds between pictures. */
  readonly frames: readonly number[];
  readonly stepMs: number | null;
  readonly points: number | null;
  /** Steps of 1/60 s that she took since she came, and that were left out because a picture came too late. */
  readonly steps: number;
  readonly dropped: number;
  readonly profile: string;
  readonly quality: string;
  readonly contacts: number;
  readonly speech: string;
  /** What moves her lips right now. */
  readonly lips: 'cues' | 'loudness' | null;
  readonly controller: string;
  readonly save: string;
  /** The kind of the last error, without what it said. */
  readonly lastError: string | null;
  readonly offline: boolean;
}

const PROFILES = ['desktop', 'phone', 'none'];
const SPEECH = ['off', 'waiting', 'playing', 'ended', 'failed'];
const among = (words: readonly string[], word: string): string => (words.includes(word) ? word : 'other');

function at(sorted: readonly number[], share: number): number | null {
  const value = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))];
  return value === undefined ? null : value;
}
const tenths = (value: number | null, unit: string): string => (value === null ? 'not measured' : `${value.toFixed(1)} ${unit}`);

/** In the order in which it is shown and copied. */
export function report({ frames, stepMs, points, steps, dropped, profile, quality, contacts, speech, lips, controller, save, lastError, offline }: Measured): readonly (readonly [string, string])[] {
  const sorted = [...frames].sort((a, b) => a - b);
  const middle = at(sorted, 0.5);
  return [
    ['Time of a picture', `${tenths(middle, 'ms')}${middle ? ` (${Math.round(1000 / middle)} a second)` : ''}`],
    ['Slowest of 20 pictures', tenths(at(sorted, 0.95), 'ms')],
    ['Simulation of one step', tenths(stepMs, 'ms')],
    ['Simulated points', points === null ? 'none' : String(points)],
    ['Steps left out', steps + dropped === 0 ? 'not measured' : `${dropped} of ${steps + dropped}`],
    ['Profile', `${among(PROFILES, profile)}, quality ${among(['auto', 'high', 'light', 'ultra'], quality)}`],
    ['Touches right now', String(contacts)],
    ['Speech', among(SPEECH, speech)],
    ['Her lips follow', lips === 'cues' ? 'the sounds of the line' : lips === 'loudness' ? 'only how loud it is, because the line came without its sounds' : 'nothing'],
    ['Controller', among(['off', 'opening', 'greeting', 'ready'], controller)],
    ['Saving', among(['saved', 'dirty', 'saving', 'failed', 'readOnly', 'none'], save)],
    ['Works without a network', offline ? 'yes' : 'not yet'],
    ['Last error', lastError === null ? 'none' : /^[A-Z][A-Za-z]{1,40}$/u.test(lastError) ? lastError : 'Error'],
  ];
}
