import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { firstSnapshot, idling, STUDIO, type SaveResult, type World } from '@cgic/psfn-embodiment/worlds';
import type { StageState } from '@cgic/psfn-embodiment';
import { createProject, type Keeper, type ProjectPorts } from './open-project.js';

const SHA = 'a'.repeat(64);
const WORLD: World = {
  snapshot: firstSnapshot('figure', STUDIO), scene: STUDIO, poses: new Map(), clips: [],
  avatar: { id: 'figure', version: 1, model: 'figure.vrm', rigId: 'rig', license: 'CC0', files: [{ path: 'figure.vrm', sha256: SHA }] },
  files: [{ ownerKind: 'avatar', ownerId: 'figure', path: 'figure.vrm', bytes: 1, sha256: SHA, mayShare: true }],
};
const { root, posture, garments, shape, props } = WORLD.snapshot;
const AT_REST: StageState = { root, posture, garments, shape, props };
const WALKED: StageState = { ...AT_REST, root: { p: [1, 0, 1], q: [0, 0, 0, 1] } };

/** Something that keeps worlds in memory and answers as told. */
function keeperNamed(id: string, answer: () => SaveResult['ok'] | 'conflict' | 'quota' = () => true): Keeper & { readonly saved: World[] } {
  const saved: World[] = [];
  let [revision, canWrite] = [1, true];
  return {
    id, saved,
    get revision() { return revision; },
    get canWrite() { return canWrite; },
    save: async (world) => {
      const said = answer();
      if (said === true) { saved.push(world); revision += 1; return { ok: true, id, revision, life: 'one' }; }
      if (said === 'conflict') canWrite = false;
      return { ok: false, reason: said === false ? 'failed' : said };
    },
    release: async () => { canWrite = false; },
  };
}
function begin(keeper = keeperNamed('home'), ports: Partial<ProjectPorts> = {}) {
  let live: StageState | null = AT_REST;
  const show = vi.fn();
  const project = createProject(WORLD, new Map(), { keeper, live: () => live, show, copy: async () => keeperNamed('home-2'), ...ports });
  return { project, keeper, show, be: (state: StageState | null) => { live = state; } };
}
const wear = (id: string) => (world: World): World => ({ ...world, snapshot: { ...world.snapshot, garments: [id] } });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('saves two seconds after an edit, and says how that is going', async () => {
  const { project, keeper, be } = begin();
  const states: string[] = [];
  project.subscribe(() => { states.push(project.status); });
  project.commit('Jacket', wear('jacket'));
  be({ ...AT_REST, garments: ['jacket'] });
  await vi.advanceTimersByTimeAsync(1900);
  expect(keeper.saved).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(200);
  expect(keeper.saved[0]!.snapshot.garments).toEqual(['jacket']);
  expect([...new Set(states)]).toEqual(['dirty', 'saving', 'saved']);
});

it('saves where she came to rest, and nothing while she stays there', async () => {
  const { project, keeper, be } = begin();
  const { world } = project;
  project.settle();
  expect(project.world).toBe(world);
  be(WALKED);
  project.settle();
  expect(project.status).toBe('dirty');
  await vi.advanceTimersByTimeAsync(2100);
  expect(keeper.saved.map(({ snapshot }) => snapshot.root.p)).toEqual([[1, 0, 1]]);
});

it('notes what she does by herself in each save, and never saves because of it', async () => {
  let clip = 'sway';
  const { project, keeper } = begin(undefined, { noting: world => idling(world, clip, 9e12) });
  project.commit('Jacket', wear('jacket'));
  await vi.advanceTimersByTimeAsync(2100);
  clip = 'lean';
  project.settle();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(keeper.saved.map(({ snapshot }) => snapshot.activity)).toEqual([{ clip: 'sway', until: 9e12, of: 'avatar' }]);
  expect(project.world.snapshot.activity).toBeUndefined();
});

it('takes back an edit and leaves her where she has walked since', () => {
  const { project, show, be } = begin();
  project.commit('Jacket', wear('jacket'));
  be({ ...WALKED, garments: ['jacket'] });
  project.undo();
  expect(project.world.snapshot).toMatchObject({ garments: [], root: { p: [1, 0, 1] } });
  expect(show).toHaveBeenCalledOnce();
  expect([project.undoable, project.redoable]).toEqual([null, 'Jacket']);
  be(WALKED);
  project.redo();
  expect(project.world.snapshot).toMatchObject({ garments: ['jacket'], root: { p: [1, 0, 1] } });
  expect([project.undoable, project.redoable]).toEqual(['Jacket', null]);
});

it('lets her stand up when the seat she used is taken back', () => {
  const { project, be } = begin();
  const stool = { ...STUDIO.objects.find(({ anchors }) => anchors.some(({ kind }) => kind === 'seat'))! };
  const scene = { ...STUDIO, objects: [...STUDIO.objects, { ...stool, id: 'stool', anchors: [{ ...stool.anchors.find(({ kind }) => kind === 'seat')!, id: 'stoolSeat' }] }] };
  project.commit('Stool', world => ({ ...world, scene }));
  be({ ...AT_REST, posture: 'seated', seat: 'stoolSeat' });
  project.undo();
  expect(project.world.snapshot).toMatchObject({ posture: 'standing' });
  expect(project.world.snapshot.seat).toBeUndefined();
});

it('knows an edit as one although it was shown on the stage first', () => {
  const { project, be } = begin();
  be({ ...WALKED, garments: ['jacket'], shape: { build: 1 } });
  project.settle();
  expect(project.world.snapshot).toMatchObject({ garments: [], shape: {}, root: { p: [1, 0, 1] } });
  project.commit('Jacket', wear('jacket'));
  project.undo();
  expect(project.world.snapshot.garments).toEqual([]);
});

it('forgets a pose that she has given up', () => {
  const { project, be } = begin();
  const pose = { schema: 'psfn.pose/1', height: 0.9, hips: [0, 0, 0], bones: {}, pins: [] } as const;
  project.commit('Pose', world => ({ ...world, poses: new Map([['bow', pose]]), snapshot: { ...world.snapshot, pose: 'bow' } }));
  be({ ...AT_REST, pose });
  project.settle();
  expect(project.world.snapshot.pose).toBe('bow');
  be(AT_REST);
  project.settle();
  expect(project.world.snapshot.pose).toBeUndefined();
  expect(project.world.poses.has('bow')).toBe(true);
});

it('becomes read-only when another tab has saved, and keeps its work as a copy', async () => {
  const copies: World[] = [];
  const { project } = begin(keeperNamed('home', () => 'conflict'), { copy: async (world) => { copies.push(world); return keeperNamed('home-2'); } });
  project.commit('Jacket', wear('jacket'));
  await vi.advanceTimersByTimeAsync(2100);
  expect(project.status).toBe('readOnly');
  await expect(project.fork()).resolves.toMatchObject({ id: 'home-2' });
  expect(project.status).toBe('saved');
  expect(project.id).toBe('home-2');
  expect(copies).toHaveLength(1);
});

it('says that the disk is full and tries again later', async () => {
  let full = true;
  const { project, keeper } = begin(keeperNamed('home', () => (full ? 'quota' : true)));
  project.commit('Jacket', wear('jacket'));
  await vi.advanceTimersByTimeAsync(2100);
  expect([project.status, project.failure]).toEqual(['failed', 'quota']);
  full = false;
  await vi.advanceTimersByTimeAsync(30_000);
  expect([project.status, project.failure]).toEqual(['saved', null]);
  expect((keeper as ReturnType<typeof keeperNamed>).saved).toHaveLength(1);
});
