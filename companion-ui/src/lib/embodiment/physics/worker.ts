import { Solver, type FigureShape, type PartView, type Seat, type Touch } from './solver.js';

/** Works beside the page, so that even heavy cloth never holds up a picture. */

export type ToWorker =
  | { readonly kind: 'build'; readonly module: string; readonly figure: FigureShape }
  | Step;

interface Step {
  readonly kind: 'step';
  /** Both come back with the answer: whether she has been put somewhere else since, and which question this was. */
  readonly generation: number;
  readonly tick: number;
  readonly dt: number;
  readonly settle: boolean;
  /** Small steps a second. */
  readonly rate: number;
  readonly touch: Touch | null;
  readonly seat: Seat | null;
  readonly bones: Float32Array<ArrayBuffer>;
  readonly capsules: Float32Array<ArrayBuffer>;
  /** Two arrays for each part, which go back and forth instead of being made anew. */
  readonly results: readonly Result[];
}

export interface Result { readonly positions: Float32Array<ArrayBuffer>; readonly normals: Float32Array<ArrayBuffer> }

export type FromWorker =
  | { readonly kind: 'built'; readonly parts: readonly PartView[]; readonly points: number }
  | (Omit<Step, 'kind' | 'dt' | 'settle' | 'rate' | 'touch' | 'seat'> & { readonly kind: 'stepped'; readonly moved: number; readonly milliseconds: number })
  | { readonly kind: 'failed'; readonly reason: string };

const scope = self as unknown as {
  postMessage(message: FromWorker, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<ToWorker>) => void) | null;
};
let solver: Solver | null = null;

async function answer(message: ToWorker): Promise<void> {
  if (message.kind === 'build') {
    const response = await fetch(message.module);
    if (!response.ok) throw new Error('The physics module could not be fetched.');
    solver = await Solver.start(await response.arrayBuffer(), message.figure);
    scope.postMessage({ kind: 'built', parts: solver.parts, points: solver.points });
    return;
  }
  if (!solver) throw new Error('The physics was asked to move before it was built.');
  const start = performance.now();
  const { generation, tick, bones, capsules, results, dt, settle, rate, touch, seat } = message;
  solver.rate = rate;
  const moved = solver.step(bones, capsules, dt, settle, touch, seat);
  results.forEach(({ positions, normals }, part) => { solver?.read(part, positions, normals); });
  scope.postMessage({ kind: 'stepped', generation, tick, moved, milliseconds: performance.now() - start, bones, capsules, results },
    [bones.buffer, capsules.buffer, ...results.flatMap(({ positions, normals }) => [positions.buffer, normals.buffer])]);
}

scope.onmessage = ({ data }) => {
  answer(data).catch((error: unknown) => { scope.postMessage({ kind: 'failed', reason: String(error) }); });
};
