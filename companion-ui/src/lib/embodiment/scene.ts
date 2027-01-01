import { COMPANION_SCREEN_BACKDROPS, type CompanionScreen } from '../../../../src/shared/contracts/companion-screen.js';
import { EMBODIMENT_BACKDROPS, EMBODIMENT_LIGHTS } from '../../../../src/shared/contracts/embodiment-action.js';
import { STAGE_SHOTS, type StageShot } from './framing.js';
import { asObject } from './json.js';
import { QUALITY_CHOICES, type QualityChoice } from './quality.js';

/** What stands behind her; `picture` is one of the person's own. */
export type StageBackdrop = typeof COMPANION_SCREEN_BACKDROPS[number];
export const STAGE_BACKDROPS = COMPANION_SCREEN_BACKDROPS;

/** The time of day by its light. */
export type StageLight = typeof EMBODIMENT_LIGHTS[number];
export const STAGE_LIGHTS = EMBODIMENT_LIGHTS;
/** How much there is of the light of each time of day; 1 in all. */
export type Daylight = Readonly<Record<StageLight, number>>;

/** Drawn like an anime figure, or lit like something in a photo. */
export const STAGE_LOOKS = ['anime', 'natural'] as const;
export type StageLook = typeof STAGE_LOOKS[number];

/** How one person wants to see her on this device. Loads no three.js, so any page may import it. */
export interface StageScene {
  readonly shot: StageShot;
  readonly backdrop: StageBackdrop;
  readonly light: StageLight;
  readonly look: StageLook;
  readonly quality: QualityChoice;
}

export const FIRST_SCENE: StageScene = { shot: 'bust', backdrop: 'apartment', light: 'day', look: 'anime', quality: 'auto' };

const WORDS: Readonly<{ [Part in keyof StageScene]: readonly StageScene[Part][] }> = {
  shot: STAGE_SHOTS, backdrop: STAGE_BACKDROPS, light: STAGE_LIGHTS, look: STAGE_LOOKS, quality: QUALITY_CHOICES,
};

/** Reads a scene that was kept earlier. Whatever this version does not know becomes what everybody starts with. */
export function parseScene(value: unknown): StageScene {
  const kept = asObject(value) ?? {};
  const pick = <Part extends keyof StageScene>(part: Part): StageScene[Part] => WORDS[part].find(word => word === kept[part]) ?? FIRST_SCENE[part];
  return { shot: pick('shot'), backdrop: pick('backdrop'), light: pick('light'), look: pick('look'), quality: pick('quality') };
}

/** Something she picked herself, with the id of the action it came in. */
interface Picked<Word> { readonly id: string; readonly word: Word }

/** Her last room and her last light. The gateway brings them again whenever a page connects. */
export interface ScenePicks {
  readonly backdrop: Picked<typeof EMBODIMENT_BACKDROPS[number]> | null;
  readonly light: Picked<StageLight> | null;
}

/** The last picks of one companion that a page has followed, by id. */
export interface FollowedPicks { readonly backdrop?: string; readonly light?: string }

/** Reads what a page has remembered of them. */
export function parseFollowed(value: unknown): FollowedPicks {
  const { backdrop, light } = asObject(value) ?? {};
  return { ...(typeof backdrop === 'string' && { backdrop }), ...(typeof light === 'string' && { light }) };
}

/**
 * What she picks counts like a choice of the person: the newest one holds. So each of her picks is followed
 * once. The gateway brings none but her last ones again, so these are enough to remember. Null when there is
 * nothing new.
 */
export function followPicks({ backdrop, light }: ScenePicks, followed: FollowedPicks): {
  readonly change: Partial<StageScene>;
  readonly followed: FollowedPicks;
} | null {
  const newBackdrop = backdrop && backdrop.id !== followed.backdrop ? backdrop : null;
  const newLight = light && light.id !== followed.light ? light : null;
  if (!newBackdrop && !newLight) return null;
  return {
    change: { ...(newBackdrop && { backdrop: newBackdrop.word }), ...(newLight && { light: newLight.word }) },
    followed: { ...followed, ...(newBackdrop && { backdrop: newBackdrop.id }), ...(newLight && { light: newLight.id }) },
  };
}

/** What only the stage knows of the picture: a hand may have moved the camera, and the device may ask for less motion. */
export type StageFraming = Pick<CompanionScreen, 'shot' | 'drawn'>;

/** What she is told of this screen. A finger on a small screen makes it a phone, and on a larger one a tablet. */
export function describeScreen({ shot, backdrop, light, figure, drawn }: Omit<CompanionScreen, 'form'>): CompanionScreen {
  const form = !matchMedia('(pointer: coarse)').matches ? 'computer'
    : Math.min(screen.width, screen.height) < 600 ? 'phone' : 'tablet';
  return { form, shot, backdrop, light, figure, drawn };
}

export const BACKDROP_NAMES: Readonly<Record<StageBackdrop, string>> = { apartment: 'Apartment', studio: 'Studio', picture: 'Your picture' };
export const LIGHT_NAMES: Readonly<Record<StageLight, string>> = { day: 'Day', sunset: 'Sunset', evening: 'Evening', night: 'Night' };
export const LOOK_NAMES: Readonly<Record<StageLook, string>> = { anime: 'Anime', natural: 'Natural' };

/** Whether controls that lie over the picture should be bright too. */
export function isBright({ backdrop, light }: Pick<StageScene, 'backdrop' | 'light'>): boolean {
  return backdrop === 'apartment' && (light === 'day' || light === 'sunset');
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
