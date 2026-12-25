import { STAGE_SHOTS, type StageShot } from './framing.js';
import { asObject } from './json.js';
import type { QualityChoice } from './quality.js';

/** How one person wants to see her on this device. Loads no three.js, so any page may import it. */
export interface StageScene {
  readonly shot: StageShot;
  readonly quality: QualityChoice;
}

export const FIRST_SCENE: StageScene = { shot: 'bust', quality: 'auto' };

const QUALITIES = ['auto', 'high', 'light'] as const satisfies readonly QualityChoice[];

/** Reads a scene that was kept earlier. Whatever this version does not know becomes what everybody starts with. */
export function parseScene(value: unknown): StageScene {
  const kept = asObject(value) ?? {};
  const pick = <T>(known: readonly T[], choice: unknown, otherwise: T): T => known.find(one => one === choice) ?? otherwise;
  return { shot: pick(STAGE_SHOTS, kept.shot, FIRST_SCENE.shot), quality: pick(QUALITIES, kept.quality, FIRST_SCENE.quality) };
}

/** What a button for each shot says, and how far down its little figure is filled. */
export const SHOT_BUTTONS: Readonly<Record<StageShot, { readonly label: string; readonly filled: number }>> = {
  face: { label: 'Shoulders and up', filled: 8.6 },
  bust: { label: 'Bust', filled: 11.6 },
  half: { label: 'Half body', filled: 15.4 },
  knees: { label: 'Three-quarter body', filled: 19.4 },
  full: { label: 'Full body', filled: 24 },
};

/** A small standing figure, drawn in a box of 24 by 24. */
export const FIGURE_PATH = 'M12 .9a2.8 2.8 0 1 1 0 5.6 2.8 2.8 0 0 1 0-5.6Zm-2 6.5h4c1.8 0 2.9 1 3.1 2.7l.6 5c.1.8-.4 1.3-1 1.3-.6 0-1-.4-1.1-1l-.3-1.9-.7 8.3c-.1.8-.5 1.3-1.2 1.3-.8 0-1.2-.5-1.2-1.3L12 17l-.2 4.8c0 .8-.4 1.3-1.2 1.3-.7 0-1.1-.5-1.2-1.3l-.7-8.3-.3 1.9c-.1.6-.5 1-1.1 1-.6 0-1.1-.5-1-1.3l.6-5C7.1 8.4 8.2 7.4 10 7.4Z';
