import { createEmbodimentStage, type BodyRegion, type EmbodimentStage, type SavedPose, type StageMotion } from '../src/lib/embodiment/index.js';
import { STAGE_SHOTS } from '../src/lib/embodiment/framing.js';
import type { HifiFeatures } from '../src/lib/embodiment/hifi.js';
import { QUALITY_CHOICES } from '../src/lib/embodiment/quality.js';
import { STAGE_LIGHTS, STAGE_LOOKS } from '../src/lib/embodiment/scene.js';
import { touchesWith } from '../src/lib/avatar-interactions.js';
import '../src/styles/touch-cursors.css';
import { TouchGestures } from '../src/lib/touch-gestures.js';
import { TouchInteractionCoalescer } from '../src/lib/touch-interactions.js';
import { touchReaction } from '../src/lib/touch-reactions.js';
import { EMBODIMENT_BLUSHES, EMBODIMENT_EYES } from '../../src/shared/contracts/embodiment-action.js';
import { describeCompanionTouch } from '../../src/shared/contracts/companion-relay.js';

/**
 * A page to try the stage on a real model: every choice is in the address, so a picture can be taken again.
 * `npm run lab` serves it; AVATAR_FOLDER names a folder with a `psfn.avatar/1` manifest.
 */
interface Entry { readonly id: string; readonly file: string }
interface Manifest {
  readonly models: readonly (Entry & { readonly materialRoles: Record<string, string> })[];
  readonly motions: readonly (Entry & Omit<StageMotion, 'data'>)[];
}
const FOLDER = '/companion-ui/lab-avatar/';
const FEATURES = ['physics', 'softShadows', 'occlusion', 'scattering', 'roomLight'] as const satisfies readonly (keyof HifiFeatures)[];

const address = new URL(location.href);
const query = address.searchParams;
const form = document.querySelector('form')!;
const canvas = document.querySelector('canvas')!;
document.body.classList.toggle('bare', query.has('bare'));

// With `seed` chance always falls nearly the same way, however often it is asked, so that two pictures show the same pose.
// It still never repeats, because three.js makes its names from it.
if (query.has('seed')) {
  let asked = 0;
  Math.random = () => Number(query.get('seed')) % 1 + (asked += 1) * 1e-9;
}

const load = async (file: string): Promise<Response> => {
  const response = await fetch(FOLDER + file);
  if (!response.ok) throw new Error(`${file} is missing. Set AVATAR_FOLDER to a folder with an avatar manifest.`);
  return response;
};
const manifest = await (await load('manifest.json')).json() as Manifest;

/** A choice that is kept in the address. Without `live` the page starts again. */
function choice(name: string, words: readonly string[], first: string, live?: (word: string) => void): string {
  const label = document.createElement('label');
  const select = document.createElement('select');
  select.append(...words.map(word => new Option(word || '(none)', word)));
  select.value = query.get(name) ?? first;
  label.append(name, select);
  form.append(label);
  select.onchange = () => {
    query.set(name, select.value);
    history.replaceState(null, '', address);
    if (live) live(select.value); else location.reload();
  };
  return select.value;
}

const model = manifest.models.find(({ id }) => id === choice('model', manifest.models.map(({ id }) => id), manifest.models[0]!.id))!;
const quality = choice('quality', QUALITY_CHOICES, 'ultra') as typeof QUALITY_CHOICES[number];
const features = Object.fromEntries(FEATURES.flatMap((name) => { const word = choice(name, ['auto', 'on', 'off'], 'auto'); return word === 'auto' ? [] : [[name, word === 'on']]; }));
const contact = choice('contact', ['on', 'off'], 'on') === 'on';
let stage: EmbodimentStage | undefined;
let serial = 0;
const act = (motion: string): void => {
  const entry = manifest.motions.find(({ id }) => id === motion);
  stage?.act({
    id: `lab-${serial += 1}`, timestamp: new Date().toISOString(), provenance: 'chosen', expression: entry?.expression ?? 'neutral',
    intensity: 0.8, ...(entry && { motion: entry.id }), holdMs: 30_000,
    ...(EMBODIMENT_EYES.find(word => word === query.get('eyes')) && { eyes: query.get('eyes') as 'half' }),
    ...(EMBODIMENT_BLUSHES.find(word => word === query.get('blush')) && { blush: query.get('blush') as 'light' }),
  });
};
const again = (): void => { act(query.get('motion') ?? ''); };
const shot = choice('shot', STAGE_SHOTS, 'full', word => { stage?.setShot(word as typeof STAGE_SHOTS[number]); });
const room = choice('room', ['studio', 'apartment'], 'apartment', word => { void stage?.setBackdrop(word as 'studio'); });
const light = choice('light', STAGE_LIGHTS, 'day', word => { stage?.setLight(word as typeof STAGE_LIGHTS[number]); });
const look = choice('look', STAGE_LOOKS, 'anime', word => { stage?.setLook(word as typeof STAGE_LOOKS[number]); });
const motion = choice('motion', ['', ...manifest.motions.map(({ id }) => id)], '', act);
const eyes = choice('eyes', ['', ...EMBODIMENT_EYES], '', again);
const blush = choice('blush', ['', ...EMBODIMENT_BLUSHES], '', again);
const replay = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Play again' });
replay.onclick = again;
/** Handles to take her by. A pose that is kept goes into the page's memory, so that it can be held again after a while. */
const pose = (word: string): void => { stage?.setPosing(word === '1'); };
const posing = choice('posing', ['0', '1'], '0', pose);
let kept: SavedPose | null = null;
const poseButtons = ([
  ['Keep this pose', () => { kept = stage?.pose() ?? null; console.info(JSON.stringify(kept)); }],
  ['Hold the kept pose', () => { if (kept) stage?.takePose(kept); }],
  ['Back to her motion', () => { stage?.takePose(null); }],
] as const).map(([textContent, onclick]) => Object.assign(document.createElement('button'), { type: 'button', textContent, onclick }));
const report = document.createElement('output');
const touched = Object.assign(document.createElement('output'), { id: 'touched' });
form.append(replay, ...poseButtons, report, touched);

/** What the conversation would hear of a touch, newest first, in the words she would read. Nothing is sent from here. */
const heard = new TouchInteractionCoalescer({
  emit: (touch) => { touched.prepend(`[${describeCompanionTouch(touch)}]\n`); },
});
const gestures = new TouchGestures({
  answer: (touch) => { stage?.react(touchReaction(touch)); },
  send: (touch) => { heard.record(touch); },
  touching: (touching) => { heard.setTouching(touching); },
});

let over: BodyRegion | null = null;
const point = (): void => {
  if (over) canvas.dataset.touchesWith = touchesWith(over, gestures.kissing);
  else delete canvas.dataset.touchesWith;
};
const lay = (way: string): void => { gestures.kissing = way === 'kiss'; point(); };
lay(choice('finger', ['touch', 'kiss'], 'touch', lay));

const failed = (error: unknown): void => { report.textContent = String(error); console.error(error); };
try {
  stage = createEmbodimentStage(canvas, {
    quality, features, contact, onFailed: failed, onTouch: (region, down) => gestures.begin(region, down),
    onHover: (region) => { over = region; point(); },
  });
  stage.setShot(shot as typeof STAGE_SHOTS[number]);
  stage.setLight(light as typeof STAGE_LIGHTS[number]);
  stage.setLook(look as typeof STAGE_LOOKS[number]);
  pose(posing);
  await stage.setBackdrop(room as 'studio');
  const wanted = manifest.motions.filter(({ kind, id }) => kind === 'idle' || id === motion);
  const read = async ({ file, ...info }: Manifest['motions'][number]): Promise<StageMotion> =>
    ({ ...info, data: await (await load(file)).arrayBuffer() });
  await stage.load({
    data: await (await load(model.file)).arrayBuffer(), materialRoles: model.materialRoles, motions: await Promise.all(wanted.map(read)),
  });
  if (motion || eyes || blush) act(motion);
  document.body.dataset.ready = 'true';
  const rest = manifest.motions.filter(entry => !wanted.includes(entry));
  if (!query.has('bare')) for (const entry of rest) await stage.addMotions([await read(entry)]);
} catch (error) { failed(error); }

let frames = 0;
let since = performance.now();
requestAnimationFrame(function count(now) {
  frames += 1;
  if (now - since > 1000) {
    report.textContent = `${(frames * 1000 / (now - since)).toFixed(0)} frames/s${stage?.stats?.points ? `\n${stage.stats.points} points, ${stage.stats.milliseconds?.toFixed(2)} ms` : ''}${(stage?.held ?? [])
      .map(({ effector, pinned, missing }) => `\n${effector}${pinned ? ' pinned' : ''}, ${(missing * 100).toFixed(1)} cm off`).join('')}`;
    frames = 0;
    since = now;
  }
  requestAnimationFrame(count);
});

declare global { interface Window { lab: { readonly stage: EmbodimentStage | undefined; readonly act: (motion: string) => void } } }
window.lab = { stage, act };
