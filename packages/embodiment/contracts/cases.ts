import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Place } from './readers.js';

const HERE = import.meta.dirname;
type Step = { readonly op: 'add' | 'replace'; readonly path: string; readonly value: unknown } | { readonly op: 'remove'; readonly path: string };
/** Something that has to be refused. */
interface Refused {
  readonly name: string;
  /** `schema`: the schema sees it. `meaning`: only who understands it does. `text`: what comes is wrong before it is any value. */
  readonly by: 'schema' | 'meaning' | 'text';
  /** What is changed in an example, after RFC 6902, or a text of its own. */
  readonly patch?: readonly Step[];
  readonly text?: string;
  /** Which example, counted from 0. */
  readonly base?: number;
  /** Alone it is right. It is refused in the package of the sample figure or in the example world. */
  readonly within?: 'package' | 'world';
  /** With so many bytes of spaces after it. */
  readonly pad?: number;
}
interface Listed { readonly schema: string; readonly examples: readonly string[]; readonly refused: readonly Refused[] }
export interface Example { readonly value: unknown; readonly place: Place }
export interface Contract { readonly name: string; readonly schema: string; readonly examples: readonly Example[]; readonly refused: readonly Refused[] }

const SESSION = 'sample-session';
const read = (path: string): unknown => JSON.parse(readFileSync(join(HERE, path), 'utf8'));

/** A list holds the messages of one side in their order. Every other file is one example. */
const examplesIn = (path: string): readonly Example[] => {
  const value = read(path);
  return (Array.isArray(value) ? value as unknown[] : [value]).map((one, index) => ({ value: one, place: { session: SESSION, seq: index + 1 } }));
};

export const CONTRACTS: readonly Contract[] = readdirSync(join(HERE, 'cases')).sort().map((file) => {
  const { schema, examples, refused } = read(`cases/${file}`) as Listed;
  return { name: file.replace('.json', ''), schema, examples: examples.flatMap(examplesIn), refused };
});

export function patched(value: unknown, steps: readonly Step[]): unknown {
  const root = structuredClone(value);
  for (const step of steps) {
    const keys = step.path.split('/').slice(1).map(key => key.replaceAll('~1', '/').replaceAll('~0', '~'));
    const last = keys.pop()!;
    const parent = keys.reduce<unknown>((at, key) => (at as Record<string, unknown>)[key], root) as Record<string, unknown> | unknown[];
    const there = Array.isArray(parent) ? Number(last) < parent.length : Object.hasOwn(parent, last);
    if (step.op !== 'add' && !there) throw new Error(`There is no ${step.path} to ${step.op}.`);
    if (!Array.isArray(parent)) { if (step.op === 'remove') delete parent[last]; else parent[last] = step.value; }
    else if (step.op === 'remove') parent.splice(Number(last), 1);
    else parent.splice(last === '-' ? parent.length : Number(last), step.op === 'replace' ? 1 : 0, step.value);
  }
  return root;
}

/** The text of a case, and where it comes. */
export function textOf({ examples }: Contract, { text, patch = [], base = 0, pad = 0 }: Refused): { readonly text: string; readonly value: unknown; readonly place: Place } {
  const example = examples[base]!;
  const value = patched(example.value, patch);
  return { text: (text ?? JSON.stringify(value)) + ' '.repeat(pad), value, place: example.place };
}
