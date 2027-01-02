import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Vector3 } from 'three';
import { Workshop } from '../../../../companion-ui/src/lib/embodiment/objects/figure-fixture.js';
import { PERSON } from '../../../../companion-ui/src/lib/embodiment/reach/posing.js';
import type { Effector } from '../../../../companion-ui/src/lib/embodiment/reach/effectors.js';
import { STUDIO } from '../../../../companion-ui/src/lib/embodiment/world/studio.js';
import type { Scene } from '../../../../companion-ui/src/lib/embodiment/world/scene.js';
import { Trace } from './trace.js';

export { PERSON, STUDIO, Workshop, type Effector, type Scene };
export const SIDES = ['left', 'right'] as const;
/** A file of the sample. */
export const read = (name: string): Buffer => readFileSync(resolve(import.meta.dirname, '../../sample', name));

/** The sample figure in front of the desk, and a trace of what she does there. */
export async function begin(scenario: string, name: string, rate: number, options: Parameters<typeof Workshop.open>[1] = {}): Promise<{ readonly shop: Workshop; readonly trace: Trace }> {
  const shop = await Workshop.open(read, options);
  return { shop, trace: new Trace(scenario, name, rate, shop.vrm, shop.companion, (seconds) => { shop.picture(seconds); }) };
}

/** Leads a part of her as a person does, and says so for the trace. */
export const lead = ({ companion }: Workshop, effector: Effector, place: Vector3): object => {
  companion.posing!.reach(effector, place, { owner: PERSON });
  return { effector, to: place.toArray() };
};
