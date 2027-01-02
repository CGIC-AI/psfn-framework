import type { Engine } from '../../app/src/engine.js';

/** What she was asked for, and whether it came to its end. */
export interface Played { readonly at: number; readonly what: string; readonly done: boolean; readonly seconds: number }

export const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(holds: () => boolean, ms: number): Promise<boolean> {
  const end = performance.now() + ms;
  while (!holds()) {
    if (performance.now() > end) return false;
    await wait(50);
  }
  return true;
}

/** Nobody and nothing holds a part of her or a thing, and she stands where she was asked to. */
const free = ({ stage }: Engine): boolean => stage!.held.length === 0 && !stage!.objects!.holds('left') && !stage!.objects!.holds('right');

/**
 * One minute of her life: she rests, greets aloud, reaches, is taken by a hand, sits, speaks again, gets up, fetches the cup and
 * puts it down, while the view changes. Ends with nobody holding anything. `hurried` leaves out the rests, for a look at whether it works.
 */
export async function playMinute(engine: Engine, began: number, hurried: boolean, ended: () => boolean): Promise<readonly Played[]> {
  const { stage, actions } = engine;
  const played: Played[] = [];
  const start = performance.now();
  const ends = new Map<string, boolean>();
  const session = actions!.scheduler.connect(({ id, status }) => { if (status !== 'accepted' && status !== 'running') ends.set(id, status === 'succeeded'); });
  const step = async (what: string, go: () => void, holds: () => boolean, ms: number): Promise<void> => {
    if (ended()) return;
    const at = performance.now();
    go();
    const done = await until(holds, ms);
    played.push({ at: (at - began) / 1000, what, done, seconds: (performance.now() - at) / 1000 });
  };
  /** Asks as any controller does, and waits for the one result that it gets. */
  const ask = async (what: string, command: object, ms: number): Promise<void> => {
    let done = false;
    await step(what, () => { if (!session.submit({ id: what, ...command })) ends.set(what, false); }, () => { done = ends.get(what) ?? false; return ends.has(what); }, ms);
    const last = played.at(-1);
    if (last?.what === what) played[played.length - 1] = { ...last, done };
  };
  const rest = async (ms: number): Promise<void> => { if (!hurried && !ended()) await wait(ms); };
  const speaks = (): boolean => engine.caption !== null;
  const greet = async (): Promise<void> => {
    await step('speak', () => { engine.enter('Hello'); }, speaks, 2000);
    await step('speechEnds', () => undefined, () => !speaks(), 12_000);
    // The wave is a little longer than the words.
    if (!ended()) await wait(1000);
  };

  engine.change({ shot: 'full' });
  await rest(4000);
  await greet();
  await ask('reach', { action: 'reach', hand: 'right', target: { x: -0.35, y: 1.3, z: 0.4 }, durationMs: 2000 }, 10_000);
  // As a person leads a hand: a new place for each picture.
  await step('grab', () => undefined, () => stage!.reach('leftHand', [0.35, 1.1, 0.35]), 2000);
  const grabbed = performance.now();
  while (performance.now() - grabbed < (hurried ? 1500 : 4000) && !ended()) {
    const turn = (performance.now() - grabbed) / 1000 * 2;
    stage!.reach('leftHand', [0.35 + Math.cos(turn) * 0.1, 1.15 + Math.sin(turn) * 0.15, 0.35]);
    await new Promise(requestAnimationFrame);
  }
  stage!.reach('leftHand', null);
  await step('release', () => undefined, () => free(engine), 3000);
  engine.change({ shot: 'bust' });
  await rest(2000);
  await ask('sit', { action: 'sit', target: 'benchSeat' }, 25_000);
  await greet();
  engine.change({ shot: 'full' });
  await ask('stand', { action: 'stand' }, 10_000);
  await ask('walk', { action: 'moveTo', target: 'deskFront' }, 20_000);
  await ask('pickUp', { action: 'pickUp', hand: 'right', target: 'cupGrip' }, 10_000);
  await ask('putDown', { action: 'place', hand: 'right', target: 'deskPad' }, 10_000);
  // Whatever was cut short by the end is given back as well.
  if (ended()) {
    stage!.reach('leftHand', null);
    if (stage!.objects!.holds('right') !== null) session.submit({ id: 'back', action: 'place', hand: 'right', target: 'deskPad' });
    await until(() => free(engine) && !speaks(), 20_000);
  }
  session.close();
  if (!hurried && !ended()) await wait(Math.max(0, 60_000 - (performance.now() - start)));
  return played;
}
/** Whether something is still held that nobody holds. */
export const stuck = (engine: Engine): boolean => !free(engine);
