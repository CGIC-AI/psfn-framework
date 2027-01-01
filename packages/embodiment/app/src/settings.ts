import { QUALITY_CHOICES, STAGE_LIGHTS, STAGE_LOOKS, STAGE_SHOTS, type QualityChoice, type StageLight, type StageLook, type StageShot } from '@cgic/psfn-embodiment';

export const THEMES = ['system', 'light', 'dark'] as const;
/** How one person wants the app on this device. Nothing of a world, and no secret, is in here. */
export interface Settings {
  readonly theme: typeof THEMES[number];
  readonly shot: StageShot;
  readonly light: StageLight;
  readonly look: StageLook;
  readonly quality: QualityChoice;
  /** She keeps one pose, also when the device does not ask for less motion. */
  readonly still: boolean;
  readonly captions: boolean;
  /** The world that was open last. */
  readonly last: string | null;
  /** Controllers outside this computer that the person has approved. */
  readonly approved: readonly string[];
  /** The browser was asked to keep the worlds for good. */
  readonly persistAsked: boolean;
}

const FIRST: Settings = {
  theme: 'system', shot: 'full', light: 'day', look: 'natural', quality: 'auto', still: false, captions: true, last: null, approved: [], persistAsked: false,
};
const KEY = 'psfn-embodiment.settings';

/** What this version does not know becomes what everybody starts with. */
export function parseSettings(value: unknown): Settings {
  const given = typeof value === 'object' && value !== null ? value as Readonly<Record<string, unknown>> : {};
  const word = <Word extends string>(words: readonly Word[], at: keyof Settings): Word => words.find(one => one === given[at]) ?? FIRST[at] as Word;
  const flag = (at: keyof Settings): boolean => (typeof given[at] === 'boolean' ? given[at] : FIRST[at] as boolean);
  return {
    theme: word(THEMES, 'theme'), shot: word(STAGE_SHOTS, 'shot'), light: word(STAGE_LIGHTS, 'light'), look: word(STAGE_LOOKS, 'look'),
    quality: word(QUALITY_CHOICES, 'quality'), still: flag('still'), captions: flag('captions'), persistAsked: flag('persistAsked'),
    last: typeof given.last === 'string' ? given.last : null,
    approved: Array.isArray(given.approved) ? given.approved.filter(one => typeof one === 'string').slice(0, 20) : [],
  };
}

/** A browser may keep nothing at all. Then the settings last as long as the page. */
export function readSettings(): Settings {
  try { return parseSettings(JSON.parse(localStorage.getItem(KEY) ?? 'null')); } catch { return FIRST; }
}
export function writeSettings(settings: Settings): void {
  try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch (error) { console.error('The settings could not be kept.', error); }
}
