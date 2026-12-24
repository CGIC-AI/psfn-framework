/** The one guard this module needs for parsed JSON; it deliberately imports nothing from outside its folder. */
export function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
