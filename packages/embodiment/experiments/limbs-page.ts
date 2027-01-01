import { costs, type Recorded } from './limbs-sets.js';

/** Measures the same sets in a browser, whose processor can be slowed down. */
Object.assign(window, { costs: (recorded: Recorded) => costs(recorded) });
