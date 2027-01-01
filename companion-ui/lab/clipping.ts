import { Vector3 } from 'three';
import { Companion, type StageMotion } from '../src/lib/embodiment/companion.js';
import { loadModel } from '../src/lib/embodiment/load-model.js';
import { Drawn, type Depth } from './drawn.js';

/** Plays motions as fast as it can and measures how deep hands, arms and hair lie in her. Driven by `clipping.mjs`. */
interface Entry { readonly id: string; readonly file: string }
interface Manifest {
  readonly models: readonly (Entry & { readonly materialRoles: Record<string, string> })[];
  readonly motions: readonly (Entry & Omit<StageMotion, 'data'>)[];
}
const FOLDER = '/companion-ui/lab-avatar/';
const query = new URLSearchParams(location.search);
const FRAME = 1 / 60;
/** Seconds between two measurements. */
const EVERY = Number(query.get('every') ?? 0.3);

// The same chance and the same clock every time, so that two versions can be compared.
let state = 7;
Math.random = () => { state = (state * 16807) % 2147483647; return state / 2147483647; };
const began = Date.now();
let clock = 0;
Date.now = () => began + clock * 1000;

/** Seconds, from the times in the file. */
function lengthOf(data: ArrayBuffer): number {
  const size = new DataView(data).getUint32(12, true);
  const { animations, accessors } = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 20, size))) as {
    animations: { samplers: { input: number }[] }[]; accessors: { max?: number[] }[];
  };
  return Math.max(...animations.flatMap(({ samplers }) => samplers.map(({ input }) => accessors[input]?.max?.[0] ?? 0)));
}

const load = async (file: string): Promise<ArrayBuffer> => (await fetch(FOLDER + file)).arrayBuffer();
const manifest = JSON.parse(new TextDecoder().decode(await load('manifest.json'))) as Manifest;
const model = manifest.models.find(({ id }) => id === query.get('model')) ?? manifest.models[0]!;
const motions = (query.get('motions') ?? 'idle-1').split(',').map(id => manifest.motions.find(motion => motion.id === id)!);
const loaded = await loadModel(await load(model.file), new AbortController().signal);
const vrm = loaded.vrm!;
const drawn = new Drawn(vrm, model.materialRoles);
const companion = await Companion.from(loaded, vrm, { roles: model.materialRoles, physics: query.get('physics') === 'on', contact: query.get('contact') !== 'off' });
const rest = manifest.motions.find(({ kind }) => kind === 'idle')!;
await companion.learn(await Promise.all([...new Set([rest, ...motions])].map(async ({ file, ...info }) => ({ ...info, data: await load(file) }))), new AbortController().signal);
const eye = new Vector3(0, companion.figure.eyes, 2.4);

let measuring = 0;
async function play(seconds: number, each?: (time: number) => void): Promise<void> {
  let next = 0;
  for (let time = 0; time < seconds; time += FRAME) {
    clock += FRAME;
    companion.advance(FRAME, eye, false);
    while (companion.physics?.busy) await new Promise(resolve => { setTimeout(resolve, 0); });
    if (each && time >= next) { next += EVERY; const from = performance.now(); drawn.refresh(); each(time); measuring += performance.now() - from; }
  }
}

interface Row { motion: string; kind: string; time: number; depth: number; mean: number; share: number; bone: string; place: readonly number[] }
const rows: Row[] = [];
await play(1.5);
for (const [at, motion] of motions.entries()) {
  const found = new Map<string, { time: number; depth: Depth }[]>();
  const note = (kind: string, time: number, depth: Depth): void => { found.set(kind, [...found.get(kind) ?? [], { time, depth }]); };
  companion.act({ id: `clipping-${at}`, timestamp: new Date().toISOString(), provenance: 'chosen', expression: motion.expression ?? 'neutral', intensity: 0.8, motion: motion.id, holdMs: 30_000 });
  const seconds = Math.min(Number(query.get('most') ?? 8), lengthOf(await load(motion.file)) + 0.5);
  await play(seconds, (time) => {
    // Where an arm folds its skin always meets, so its own upper arm does not count.
    note('arm in body', time, drawn.deepest('leftArm', drawn.surface(['body', 'head', 'rightUpperArm'])));
    note('arm in body', time, drawn.deepest('rightArm', drawn.surface(['body', 'head', 'leftUpperArm'])));
    const right = drawn.surface(['rightArm']);
    const left = drawn.surface(['leftArm']);
    note('hand in hand', time, drawn.deepest('leftArm', right));
    note('hand in hand', time, drawn.deepest('rightArm', left));
    note('hair in body', time, drawn.deepest('hair', drawn.surface(['body', 'leftUpperArm', 'rightUpperArm']), 5));
  });
  for (const [kind, all] of found) {
    const worst = all.reduce((one, other) => (other.depth.depth > one.depth.depth ? other : one));
    const average = (pick: (depth: Depth) => number): number => all.reduce((sum, { depth }) => sum + pick(depth), 0) / all.length;
    rows.push({ motion: motion.id, kind, time: worst.time, depth: worst.depth.depth, mean: average(({ depth }) => depth), share: average(({ share }) => share), bone: worst.depth.bone, place: worst.depth.place });
  }
  document.querySelector('pre')!.textContent = `${at + 1} of ${motions.length}`;
}
declare global { interface Window { clipping?: Row[] } }
window.clipping = rows;
console.info(`${Math.round(performance.now())} ms, ${Math.round(measuring)} of them to measure`);
