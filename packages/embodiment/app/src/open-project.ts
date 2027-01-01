import { Autosave, History, type Assets, type SaveResult, type World, type WorldEntry, type WorldWriter } from '@cgic/psfn-embodiment/worlds';
import type { StageState } from '@cgic/psfn-embodiment';
import { carryOver, settled } from './changed-world.js';
import type { Project, SaveStatus } from './project.js';

export type SaveFailure = Exclude<SaveResult, { ok: true }>['reason'];
/** What saves the world. `WorldWriter` is one. */
export type Keeper = Pick<WorldWriter, 'id' | 'revision' | 'canWrite' | 'save' | 'release'>;

export interface ProjectPorts {
  readonly keeper: Keeper;
  /** Saves under a name that is free, near to the one given, and then hands over who saves it. */
  readonly copy: (world: World, assets: Assets, near: string) => Promise<Keeper>;
  /** How she is right now, or null while that says nothing about this world. */
  readonly live: () => StageState | null;
  /** Adds what she does by herself to what is about to be saved. It changes all the time, and is no reason to save. */
  readonly noting?: (world: World) => World;
  /** Shows on the stage what `undo` and `redo` have changed. */
  readonly show: (before: World, after: World) => void;
  readonly onSaved?: () => void;
}

/** A project with what only the app around it needs. */
export interface OpenProject extends Project {
  readonly id: string;
  readonly revision: number;
  /** Why the last save did not work. */
  readonly failure: SaveFailure | null;
  /** She has come to rest: what is different now is saved soon. */
  settle: () => void;
  /** Saves once more, and lets other tabs have the world. */
  close: () => Promise<void>;
}

/** One edit: how the world was right before it and right after it. */
interface Step { readonly label: string; readonly before: World; readonly after: World }

/** Opens a world for editing. `fresh`: it has never been saved. */
export function createProject(world: World, assets: Assets, ports: ProjectPorts, fresh = false): OpenProject {
  const { noting = same => same } = ports;
  let now = world;
  let files = assets;
  let { keeper } = ports;
  let failure: SaveFailure | null = null;
  let unsaved = fresh;
  const steps = new History<Step | null>(null);
  /** What `redo` would do, the next one last. `History` does not tell. */
  const undone: string[] = [];
  const listeners = new Set<() => void>();
  const tell = (): void => { for (const listener of listeners) listener(); };

  const settle = (): void => {
    const live = ports.live();
    const next = live ? settled(now, live) : now;
    if (next === now) return;
    now = next;
    autosave.touch();
    tell();
  };
  const save = async (): Promise<boolean> => {
    settle();
    const result = await keeper.save(noting(now), files);
    failure = result.ok ? null : result.reason;
    // Trying again would never help: another tab has the world now.
    if (!keeper.canWrite) autosave.close();
    if (result.ok) { unsaved = false; ports.onSaved?.(); }
    return result.ok;
  };
  let autosave = new Autosave(save, tell);
  let unwatch = autosave.watch(document);
  if (!keeper.canWrite) autosave.close();

  const walk = (from: World, to: World): void => {
    settle();
    const before = now;
    now = carryOver(now, from, to);
    autosave.touch();
    ports.show(before, now);
    tell();
  };

  return {
    get id() { return keeper.id; },
    get revision() { return keeper.revision; },
    get world() { return now; },
    get assets() { return files; },
    get failure() { return failure; },
    get status(): SaveStatus { return keeper.canWrite ? autosave.state : 'readOnly'; },
    get undoable() { return steps.value?.label ?? null; },
    get redoable() { return undone.at(-1) ?? null; },
    settle,
    commit(label, change, added) {
      const before = now;
      const after = change(before);
      if (after === before) return;
      if (added) files = new Map([...files, ...added]);
      now = after;
      steps.commit({ label, before, after });
      undone.length = 0;
      autosave.touch();
      tell();
    },
    undo() {
      const step = steps.value;
      if (!step || !steps.undo()) return;
      undone.push(step.label);
      walk(step.after, step.before);
    },
    redo() {
      if (!steps.redo()) return;
      undone.pop();
      const { before, after } = steps.value!;
      walk(before, after);
    },
    async saveNow() {
      settle();
      if (unsaved) autosave.touch();
      await autosave.flush();
    },
    async fork(): Promise<WorldEntry> {
      settle();
      const next = await ports.copy(noting(now), files, keeper.id);
      unwatch();
      autosave.close();
      await keeper.release();
      keeper = next;
      failure = null;
      unsaved = false;
      autosave = new Autosave(save, tell);
      unwatch = autosave.watch(document);
      tell();
      return { id: keeper.id, revision: keeper.revision };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async close() {
      if (keeper.canWrite) await this.saveNow();
      unwatch();
      autosave.close();
      await keeper.release();
    },
  };
}
