import * as rapier from '@dimforge/rapier3d-compat';
import { cloth } from './cloth.js';
import { limbs } from './limbs.js';
import type { Work } from './report.js';
import { tissue } from './tissue.js';

const EXPERIMENTS: Readonly<Record<string, (work: Work) => Promise<object>>> = { cloth, tissue, limbs };
const [name, sample, solver, seed, quick, only] = process.argv.slice(2) as [string, string, string, string, string, string | undefined];
// Rapier says something about its own start that is of no use to anybody here.
console.warn = () => undefined;
await rapier.init();
const result = await EXPERIMENTS[name]!({ sample, solver, seed: Number(seed), quick: quick === 'quick', only: only ? JSON.parse(only) as string[] : undefined, rapier });
process.stdout.write(JSON.stringify(result));
