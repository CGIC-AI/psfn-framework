import type { SpatialControl, SpatialRail } from '../editing/types.js';

/** How many points of the panel's picture one metre has, and how wide the panel is. */
export const DENSITY = 1800;
export const WIDE = 1040;
/** Text of this height is 26 mm tall, which is easy to read from a metre away. */
export const TEXT = 46;
export const CAPTION_LINES = 3;
const EDGE = 36;
const GAP = 16;
const TITLE = 92;
const BUTTON = 100;
const LINE = TEXT * 1.25;
/** With more buttons than this in two columns the panel would reach from the knees to above the head. */
const ROWS = 6;

export interface Box { readonly x: number; readonly y: number; readonly wide: number; readonly high: number }
/** What can stand on the panel. */
export type PanelItem = SpatialControl | SpatialRail;
export interface Button { readonly control: PanelItem; readonly box: Box }
/** Free room at both ends of a rail, where its knob still has to fit. */
export const RAIL_END = 40;

export const isRail = (item: PanelItem): item is SpatialRail => 'slide' in item;
/** How far along its rail a point of the panel is, 0 to 1. */
export const along = ({ x, wide }: Box, at: number): number => Math.min(1, Math.max(0, (at - x - RAIL_END) / (wide - 2 * RAIL_END)));
export interface Layout {
  readonly high: number;
  /** By which the panel is moved. */
  readonly title: Box;
  readonly buttons: readonly Button[];
  /** Always there, so that no button slips away from under a ray when she begins to speak. */
  readonly caption: Box;
}

/** Title, what the page offers with its rails below, one in a row, what is always there, and at the bottom the caption. In points of the picture, from the upper left corner. */
export function layOut(offered: readonly PanelItem[], always: readonly SpatialControl[]): Layout {
  const across = WIDE - 2 * EDGE;
  let y = EDGE + TITLE + GAP;
  const grid = (controls: readonly PanelItem[], columns: number): Button[] => {
    const wide = (across - GAP * (columns - 1)) / columns;
    const buttons = controls.map((control, at): Button => ({
      control, box: { x: EDGE + at % columns * (wide + GAP), y: y + Math.floor(at / columns) * (BUTTON + GAP), wide, high: BUTTON },
    }));
    y += Math.ceil(controls.length / columns) * (BUTTON + GAP);
    return buttons;
  };
  const rails = offered.filter(isRail);
  const rest = offered.filter(item => !isRail(item));
  const buttons = [...grid(rest, rest.length > ROWS * 2 ? 3 : 2), ...grid(rails, 1), ...grid(always, 3)];
  const caption = { x: EDGE, y, wide: across, high: LINE * CAPTION_LINES };
  return { high: y + caption.high + EDGE, title: { x: EDGE, y: EDGE, wide: across, high: TITLE }, buttons, caption };
}

export const inside = ({ x, y, wide, high }: Box, [a, b]: readonly [x: number, y: number]): boolean => a >= x && a <= x + wide && b >= y && b <= y + high;

/** The last lines of a text that is still being spoken. `measure` says how wide a piece of it is. */
export function lastLines(text: string, wide: number, most: number, measure: (piece: string) => number): readonly string[] {
  const lines: string[] = [];
  for (const word of text.split(/\s+/u).filter(Boolean)) {
    const longer = lines.length > 0 ? `${lines.at(-1)!} ${word}` : word;
    if (lines.length > 0 && measure(longer) <= wide) lines[lines.length - 1] = longer; else lines.push(word);
  }
  return lines.slice(-most);
}

/** A text that is cut off with an ellipsis where it gets too wide. */
export function shorten(text: string, wide: number, measure: (piece: string) => number): string {
  if (measure(text) <= wide) return text;
  let end = text.length;
  while (end > 0 && measure(`${text.slice(0, end)}…`) > wide) end -= 1;
  return `${text.slice(0, end).trimEnd()}…`;
}
