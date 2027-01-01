/** Offers something for saving as a JSON file. */
export function saveJson(name: string, value: unknown): void {
  const address = URL.createObjectURL(new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = address;
  link.download = name;
  link.click();
  // The browser has to have read it before.
  setTimeout(() => { URL.revokeObjectURL(address); }, 10_000);
}

const LARGEST = 2 * 1024 * 1024;

/** Rejects with a reason in words. */
export async function readJson(file: File): Promise<unknown> {
  if (file.size > LARGEST) throw new Error(`${file.name} is too large for a pose or a motion.`);
  const text = await file.text();
  try { return JSON.parse(text) as unknown; } catch { throw new Error(`${file.name} is no JSON file.`); }
}

/** The name in front of all endings: `wave.pose.json` is `wave`. */
export const stemOf = (file: File): string => file.name.split('.')[0]!;

const FORMATS: Readonly<Record<string, string>> = { 'psfn.pose/1': 'a pose', 'psfn.clip/1': 'a motion', 'psfn.scene/1': 'a room', 'psfn.scene/2': 'a room', 'psfn.look/1': 'a look' };
/** Why a file that no reader took is not what was wanted. */
export function wrongFile(value: unknown, schema: string): string {
  const given = typeof value === 'object' && value !== null && 'schema' in value ? value.schema : undefined;
  const wanted = FORMATS[schema]!;
  if (given === schema) return `Something in this file is damaged, so it is not ${wanted} that can be used.`;
  const other = typeof given === 'string' ? FORMATS[given] : undefined;
  return other ? `This file is ${other} and not ${wanted}.` : `This file is not ${wanted}.`;
}
