export type Rapier = typeof import('@dimforge/rapier3d-compat');

/** What every experiment is given. */
export interface Work {
  /** Folder of the sample figure, and the module of the solver that ships. */
  readonly sample: string;
  readonly solver: string;
  readonly seed: number;
  /** A short run that only shows that everything works. Its numbers mean nothing. */
  readonly quick: boolean;
  /** Names of the ways to measure; all without it. */
  readonly only?: readonly string[] | undefined;
  readonly rapier: Rapier;
}
