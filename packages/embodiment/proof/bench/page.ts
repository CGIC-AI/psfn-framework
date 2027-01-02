import { measureStage, type PictureMeasure, type StageMeasures } from '@cgic/psfn-embodiment';
import { WorldStore } from '@cgic/psfn-embodiment/worlds';
import { QualityLog } from '../../../../companion-ui/src/lib/embodiment/quality-log.js';
import { Engine } from '../../app/src/engine.js';
import { playMinute, stuck, wait, type Played } from './scene.js';

/** With these the page is opened: `?quality=light&warm=120&soak=900&hurried=0`. Times are in seconds. */
const asked = new URLSearchParams(location.search);
const number = (name: string, otherwise: number): number => Number(asked.get(name) ?? otherwise);
const quality = (['light', 'high', 'ultra'] as const).find(one => one === asked.get('quality')) ?? 'light';
const PROFILE = { light: 'low', high: 'standard', ultra: 'high' } as const;
/** How often everything that is held is counted, in milliseconds. */
const COUNT_MS = 5000;

declare global { interface Window { bench: { run: () => Promise<unknown>; saved: () => Promise<unknown>; pace: (seconds: number) => Promise<readonly number[]> }; collect?: () => Promise<void> } }

localStorage.setItem('psfn-embodiment.settings', JSON.stringify({ quality, last: localStorage.getItem('bench.world') }));

/** When the page was not in front, in seconds since `began`. What was drawn then says nothing. */
function watchHidden(began: number): { readonly hidden: { from: number; to: number | null }[]; end: () => void } {
  const hidden: { from: number; to: number | null }[] = [];
  const look = (): void => {
    const now = (performance.now() - began) / 1000;
    if (document.hidden) hidden.push({ from: now, to: null });
    else { const last = hidden.at(-1); if (last) last.to ??= now; }
  };
  if (document.hidden) look();
  document.addEventListener('visibilitychange', look);
  return { hidden, end() { document.removeEventListener('visibilitychange', look); } };
}

/** How long the browser takes from one picture to the next when there is nothing to draw: what it is paced by. */
async function pace(seconds: number): Promise<readonly number[]> {
  const intervals: number[] = [];
  let before = await new Promise(requestAnimationFrame);
  for (const end = before + seconds * 1000; before < end;) {
    const now = await new Promise(requestAnimationFrame);
    intervals.push(now - before);
    before = now;
  }
  return intervals;
}

const count = ({ textures, held, skeletons, bodies, heap, peak, contacts, queuedSpeech, triangles, calls }: StageMeasures): object =>
  ({ textures, held, skeletons, bodies, heap, peak, contacts, queuedSpeech, triangles, calls });

async function run(): Promise<unknown> {
  const [warm, soak] = [number('warm', 120), number('soak', 900)];
  const hurried = asked.get('hurried') === '1';
  const engine = new Engine();
  document.body.append(engine.canvas);
  const errors: string[] = [];
  window.addEventListener('error', ({ message }) => { errors.push(message); });
  window.addEventListener('unhandledrejection', ({ reason }) => { errors.push(String(reason)); });
  await engine.openSample();
  const { stage, project } = engine;
  if (!stage || !project) throw new Error(engine.noPicture ?? 'The sample could not be opened.');
  localStorage.setItem('bench.world', project.id);
  await engine.setMuted(false);

  const measuring = measureStage(stage, { queuedSpeech: () => engine.actions?.speech?.queued ?? null });
  const began = performance.now();
  const seconds = (): number => (performance.now() - began) / 1000;
  const hiding = watchHidden(began);
  const log = new QualityLog(PROFILE[quality]);
  const pictures: number[][] = [];
  const counted: object[] = [];
  const played: Played[] = [];
  const saves: { readonly at: number; readonly revision: number; readonly found: number | null }[] = [];
  const stuckAt: number[] = [];
  let [from, until] = [Infinity, Infinity];
  const ended = (): boolean => seconds() >= until;
  let frame: number | null = null;
  const keep = ({ at, interval, steps, dropped, simulationMs, drawMs, gpuMs, level }: PictureMeasure): void => {
    const now = (at - began) / 1000;
    // The time of the picture as the browser schedules it, the same that `pace` looks at. When the page is called within that time
    // differs from picture to picture on a busy computer. Nobody sees it, so it is kept apart.
    const before = frame;
    frame = Number(document.timeline.currentTime);
    if (now < from || now >= until) return;
    pictures.push([now, before === null ? interval : frame - before, steps, dropped, simulationMs, drawMs, typeof gpuMs === 'number' ? gpuMs : -1, level, interval]);
    const { profile } = stage.stats!;
    log.note(now - from, { profile, level });
  };
  const ticking = setInterval(() => { const now = measuring.read(); if (now && seconds() >= from && seconds() < until) counted.push({ at: seconds() - from, ...count(now) }); }, COUNT_MS);
  const loop = async (): Promise<void> => {
    played.push(...await playMinute(engine, began, hurried, ended));
    if (stuck(engine)) stuckAt.push(seconds());
    await project.saveNow();
    const found = await engine.store?.load(project.id);
    saves.push({ at: seconds(), revision: project.revision, found: found?.state === 'ready' ? found.saved.revision : null });
  };
  try {
    until = warm;
    while (!ended()) await loop();
    until = Infinity;
    await window.collect?.();
    // Cleaning up has held the pictures up.
    await wait(300);
    const atStart = measuring.read();
    measuring.record(keep);
    // Everything before belongs to the warm-up, and a picture that was under way does as well.
    from = seconds();
    until = from + soak;
    played.length = saves.length = stuckAt.length = 0;
    while (!ended()) await loop();
    measuring.record(null);
    await wait(500);
    await window.collect?.();
    const atEnd = measuring.read();
    const shifted = hiding.hidden.map(one => ({ from: one.from - from, to: (one.to ?? seconds()) - from }));
    return {
      quality, profile: PROFILE[quality], warm, soak, hurried, columns: ['at', 'interval', 'steps', 'dropped', 'simulationMs', 'drawMs', 'gpuMs', 'level', 'called'],
      pictures: pictures.map(([at, ...rest]) => [at! - from, ...rest]), hidden: shifted, level: log.report(),
      start: atStart && count(atStart), end: atEnd && count(atEnd), counted, gpuTimed: atEnd?.gpuMs !== 'unavailable',
      played: played.map(one => ({ ...one, at: one.at - from })), saves, stuckAt, errors, broken: engine.broken, world: project.id, revision: project.revision,
      viewport: { width: innerWidth, height: innerHeight, pixelRatio: devicePixelRatio }, agent: navigator.userAgent,
    };
  } finally {
    clearInterval(ticking);
    hiding.end();
    measuring.dispose();
  }
}

/** What a fresh page finds of the world that the one before has left. */
async function saved(): Promise<unknown> {
  const id = localStorage.getItem('bench.world');
  const found = id === null ? undefined : await (await WorldStore.open()).load(id);
  return found?.state === 'ready' ? { id, revision: found.saved.revision } : null;
}

window.bench = { run, saved, pace };
const ask = document.getElementById('ask')!;
ask.querySelector('button')!.addEventListener('click', () => {
  ask.querySelector('button')!.remove();
  const words = ask.querySelector('p')!;
  words.textContent = '';
  void (async () => {
    const paced = await pace(2);
    const result = await run();
    const link = Object.assign(document.createElement('a'), { download: `bench-${PROFILE[quality]}.json`, textContent: 'Save what was measured' });
    link.href = URL.createObjectURL(new Blob([JSON.stringify({ ...result as object, paced })]));
    ask.append(link);
    (window as Window & { measured?: unknown }).measured = { ...result as object, paced };
  })().catch((error: unknown) => { words.textContent = `It ended early: ${String(error)}`; (window as Window & { ended?: string }).ended = String(error); });
});
