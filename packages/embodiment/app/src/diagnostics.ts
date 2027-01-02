import type { Abilities, Device } from './device-facts.js';
import { isCode } from './error-code.js';
import type { ModelFacts } from './figure-facts.js';

/** What the app measures of itself. Numbers and words from short lists, so that nothing personal can be in it. */
export interface Measured {
  /** What the app is doing. */
  readonly phase: string;
  /** Milliseconds between pictures. */
  readonly frames: readonly number[];
  readonly stepMs: number | null;
  readonly points: number | null;
  /** Steps of 1/60 s that the figure took since it came, and that were left out because a picture came too late. */
  readonly steps: number;
  readonly dropped: number;
  /** Of one picture, and what the graphics card needed for it. */
  readonly calls: number | null;
  readonly triangles: number | null;
  readonly textures: { readonly count: number; readonly bytes: number } | null;
  readonly gpuMs: number | 'unavailable' | null;
  readonly profile: string;
  readonly quality: string;
  readonly contacts: number;
  /** Who decides how the body is, and who leads or pins which part of it. */
  readonly pose: 'motion' | 'pose' | 'own';
  readonly owners: readonly { readonly effector: string; readonly owner: string | null; readonly pinned: boolean }[];
  readonly speech: string;
  /** What moves the lips right now. */
  readonly lips: 'cues' | 'loudness' | null;
  /** Seconds of speech that have arrived and are not heard yet. */
  readonly queuedSpeech: number | null;
  readonly controller: string;
  readonly save: string;
  /** A code of `error-code.ts`. */
  readonly lastError: string | null;
  readonly offline: string;
}
export type Lines = readonly (readonly [string, string])[];

const OFFLINE: Readonly<Record<string, string>> = {
  ready: 'yes', preparing: 'not yet, its files are being fetched', failed: 'not ready: a file could not be fetched. It is tried again by itself',
  newer: 'yes, and a newer version waits until every tab of this app is closed', unsupported: 'no, only the built app in a browser that can keep files',
};
const POSES = { motion: 'a motion made of poses', pose: 'a pose', own: 'its own movements' } as const;
const OWNERS: Readonly<Record<string, string>> = { person: 'you', action: 'a request', objects: 'something it carries', seat: 'the seat' };
const PARTS: Readonly<Record<string, string>> = { leftHand: 'left hand', rightHand: 'right hand', leftFoot: 'left foot', rightFoot: 'right foot', hips: 'hips', head: 'head' };
const PHASES = ['starting', 'choosing', 'loading', 'running', 'paused', 'stopped', 'broken', 'noPicture'];
const PROFILES = ['desktop', 'phone', 'none'];
const SPEECH = ['off', 'waiting', 'playing', 'ended', 'failed'];
const among = (words: readonly string[], word: string): string => (words.includes(word) ? word : 'other');

function at(sorted: readonly number[], share: number): number | null {
  const value = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))];
  return value === undefined ? null : value;
}
const tenths = (value: number | null, unit: string): string => (value === null ? 'not measured' : `${value.toFixed(1)} ${unit}`);
const whole = (value: number | null): string => (value === null ? 'not measured' : String(Math.round(value)));
const yes = (value: boolean | null): string => (value === null ? 'not told' : value ? 'yes' : 'no');
const led = ({ effector, owner, pinned }: Measured['owners'][number]): string => (
  `${PARTS[effector] ?? 'another part'} by ${owner === null ? 'nobody any more' : OWNERS[owner] ?? 'something else'}${pinned ? ', pinned' : ''}`);

/** In the order in which it is shown and copied. */
export function report(measured: Measured): Lines {
  const { frames, stepMs, points, steps, dropped, calls, triangles, textures, gpuMs, profile, quality, contacts, pose, owners, speech, lips, queuedSpeech, lastError } = measured;
  const sorted = [...frames].sort((a, b) => a - b);
  const middle = at(sorted, 0.5);
  return [
    ['The app is', among(PHASES, measured.phase)],
    ['Time of a picture', `${tenths(middle, 'ms')}${middle ? ` (${Math.round(1000 / middle)} a second)` : ''}`],
    ['Slowest of 20 pictures', tenths(at(sorted, 0.95), 'ms')],
    ['Graphics card for a picture', gpuMs === 'unavailable' ? 'this browser does not tell' : tenths(gpuMs, 'ms')],
    ['Draw calls', whole(calls)],
    ['Triangles', whole(triangles)],
    ['Textures', textures ? `${textures.count}, ${Math.round(textures.bytes / 1024 ** 2)} MiB` : 'not measured'],
    ['Simulation of one step', tenths(stepMs, 'ms')],
    ['Simulated points', points === null ? 'none' : String(points)],
    ['Steps left out', steps + dropped === 0 ? 'not measured' : `${dropped} of ${steps + dropped}`],
    ['Profile', `${among(PROFILES, profile)}, quality ${among(['auto', 'high', 'light', 'ultra'], quality)}`],
    ['Touches right now', String(contacts)],
    ['The body follows', POSES[pose]],
    ['Parts that are led', owners.length === 0 ? 'none' : owners.map(led).join('; ')],
    ['Speech', among(SPEECH, speech)],
    ['Speech that waits', tenths(queuedSpeech, 's').replace('not measured', 'none')],
    ['The lips follow', lips === 'cues' ? 'the sounds of the line' : lips === 'loudness' ? 'only how loud it is, because the line came without its sounds' : 'nothing'],
    ['Controller', among(['off', 'opening', 'greeting', 'ready'], measured.controller)],
    ['Saving', among(['saved', 'dirty', 'saving', 'failed', 'readOnly', 'none'], measured.save)],
    ['Works without a network', OFFLINE[measured.offline] ?? 'other'],
    ['Last error', lastError === null ? 'none' : isCode(lastError) ? lastError : 'app.Error'],
  ];
}

/** What a figure has, of its model and of its package. */
export function figureLines({ joints, expressions, empty, gaze, springs, morphs }: ModelFacts, garments: number, sliders: number): Lines {
  return [
    ['Joints', String(joints)],
    ['Feelings and mouth shapes', `${expressions}${empty > 0 ? `, and ${empty} that are only named` : ''}`],
    ['Gaze', gaze === 'bones' ? 'turns the eyes' : gaze === 'shapes' ? 'changes the shape of the eyes' : 'only the head turns'],
    ['Springs', springs === 0 ? 'none' : String(springs)],
    ['Shapes that can be blended', morphs === 0 ? 'none' : String(morphs)],
    ['Garments that fit', garments === 0 ? 'none' : String(garments)],
    ['Sliders', sliders === 0 ? 'none' : String(sliders)],
  ];
}

export function deviceLines(versions: Readonly<Record<'app' | 'three' | 'vrm' | 'rapier', string>>, { webgl2, headset, workers, keeps, sound }: Abilities, device: Device): Lines {
  const { graphics, browser, system, cores, pixelRatio } = device;
  return [
    ['App', versions.app],
    ['three.js, three-vrm, Rapier', `${versions.three}, ${versions.vrm}, ${versions.rapier}`],
    ['WebGL 2', yes(webgl2)],
    ['Headset', yes(headset)],
    ['Workers', yes(workers)],
    ['Worlds stay until you remove them', yes(keeps)],
    ['Sound', yes(sound)],
    ['Graphics', graphics ?? 'not told'],
    ['Browser', browser],
    ['System', system],
    ['Processor', cores === null ? 'not told' : `${cores} threads`],
    ['Screen', `${device.screen.join(' x ')}, ${Number(pixelRatio.toFixed(2))} pixels for each`],
    ['Window', device.window.join(' x ')],
  ];
}
