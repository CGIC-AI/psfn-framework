import type { World, WorldEntry } from '@cgic/psfn-embodiment/worlds';

/** What a person does in the app right now. */
export type Mode = 'interact' | 'pose' | 'room' | 'motion';
/** `readOnly`: another tab has written a newer version. */
export type SaveStatus = 'saved' | 'dirty' | 'saving' | 'failed' | 'readOnly';

/** The world that is open. Panels read it, and change it only through `commit`. */
export interface Project {
  readonly world: World;
  readonly status: SaveStatus;
  /** Changes what is saved, as one step that `undo` takes back. `label` names it for the person. */
  commit: (label: string, change: (world: World) => World) => void;
  readonly undoable: string | null;
  readonly redoable: string | null;
  undo: () => void;
  redo: () => void;
  saveNow: () => Promise<void>;
  /** Keeps what this tab has under a new name. */
  fork: () => Promise<WorldEntry>;
  subscribe: (listener: () => void) => () => void;
}
