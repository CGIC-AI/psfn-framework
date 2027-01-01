import type { ReactNode } from 'react';

/** Drawn on 24 × 24, with lines of one width. */
const SHAPES = {
  pause: <path d="M9 5v14M15 5v14" />,
  play: <path d="M7 5l12 7-12 7z" />,
  stop: <rect x="6" y="6" width="12" height="12" rx="2" />,
  resume: <path d="M5 5v14M10 6l9 6-9 6z" />,
  undo: <path d="M8 5L4 9l4 4M4 9h10a5.5 5.5 0 010 11h-3" />,
  redo: <path d="M16 5l4 4-4 4M20 9H10a5.5 5.5 0 000 11h3" />,
  view: <path d="M4 9V5a1 1 0 011-1h4M15 4h4a1 1 0 011 1v4M20 15v4a1 1 0 01-1 1h-4M9 20H5a1 1 0 01-1-1v-4M12 11v2M11 12h2" />,
  muted: <path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM16 9.5l5 5M21 9.5l-5 5" />,
  sound: <path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM15.5 9a4.5 4.5 0 010 6M18 6.5a8 8 0 010 11" />,
  disconnect: <path d="M9 15l6-6M10.5 6.5L12 5a5 5 0 017 7l-1.5 1.5M13.5 17.5L12 19a5 5 0 01-7-7l1.5-1.5" />,
  interact: <path d="M5 5h14a1.5 1.5 0 011.5 1.5v8A1.5 1.5 0 0119 16h-7l-4.5 4v-4H5a1.5 1.5 0 01-1.5-1.5v-8A1.5 1.5 0 015 5z" />,
  pose: <><circle cx="12" cy="4.5" r="2" /><path d="M4.5 9.5L12 9l7.5-3M12 9v6l-4 6M12 15l4.5 5.5" /></>,
  room: <path d="M12 3.5l8 4.5v8l-8 4.5L4 16V8zM4 8l8 4.5L20 8M12 12.5v8" />,
  motion: <path d="M3.5 12h17M7 9l3 3-3 3-3-3zM16.5 9l3 3-3 3-3-3z" />,
  look: <path d="M8.5 4L4 6.5 5.5 11l2-.8V20h9v-9.8l2 .8L20 6.5 15.5 4a3.5 3.5 0 01-7 0z" />,
  more: <path d="M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  down: <path d="M6 9.5l6 6 6-6" />,
  folder: <path d="M3.5 7a1.5 1.5 0 011.5-1.5h4l2 2.5h8a1.5 1.5 0 011.5 1.5V17a1.5 1.5 0 01-1.5 1.5H5A1.5 1.5 0 013.5 17z" />,
  figure: <><circle cx="12" cy="7.5" r="3.5" /><path d="M5 20a7 7 0 0114 0" /></>,
  world: <path d="M12 3.5v11M8 11l4 4 4-4M4.5 16v3a1.5 1.5 0 001.5 1.5h12a1.5 1.5 0 001.5-1.5v-3" />,
} satisfies Readonly<Record<string, ReactNode>>;
export type IconName = keyof typeof SHAPES;

/** Says nothing itself. Whoever uses it names the button. */
export function Icon({ name }: { readonly name: IconName }) {
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">{SHAPES[name]}</svg>;
}
