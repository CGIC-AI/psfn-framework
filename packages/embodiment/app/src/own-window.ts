import type { SaveStatus } from './project.js';

declare global { interface Window { /** Called by the desktop program before it closes the window. */ askedToClose?: () => Promise<void> } }

/** The open world, as far as closing has to know it. */
interface Open { readonly status: SaveStatus; saveNow: () => Promise<void> }

/** The app runs as the desktop program. */
export const isProgram = '__TAURI_INTERNALS__' in globalThis;

/** So often it is saved once more because something has changed meanwhile. */
const TRIES = 5;

/**
 * Decides whether the window may close. Everything is saved first. What cannot be saved keeps the window open once, so that
 * the person sees why; who closes it again after that wants to go without it.
 */
export function closing(open: () => Open | null): () => Promise<boolean> {
  let told: Open | null = null;
  return async () => {
    const project = open();
    if (!project || project.status === 'readOnly') return true;
    for (let count = 0; count < TRIES; count += 1) {
      await project.saveNow();
      if (project.status !== 'dirty' && project.status !== 'saving') break;
    }
    if (project.status === 'saved' || told === project) return true;
    told = project;
    return false;
  };
}

/** Answers the program by going to an address, because it offers nothing that a page could call. It never really goes there. */
export function answerProgram(open: () => Open | null): void {
  const mayClose = closing(open);
  window.askedToClose = async () => { location.href = await mayClose().catch(() => false) ? './window/close' : './window/stay'; };
}
