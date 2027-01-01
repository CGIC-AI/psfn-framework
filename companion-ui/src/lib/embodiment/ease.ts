export const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));

/** Starts and ends at rest; the shape of every fade in this module. */
export function smoothstep(value: number): number {
  const t = clamp(value, 0, 1);
  return t * t * (3 - 2 * t);
}

/** Moves toward a goal by the same share per second at any frame rate. */
export function approach(from: number, to: number, dt: number, seconds: number): number {
  return to + (from - to) * Math.exp(-dt / seconds);
}

/** Lets the page draw and answer before the next piece of a long piece of work. */
export const pause = (ms = 0): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
