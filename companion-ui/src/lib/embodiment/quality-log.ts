import type { Profile } from './quality.js';

/** What a run has to hold to count, in seconds. */
const SUSTAINED = 30;

export interface QualityReport {
  readonly profile: Profile;
  /** From when on each step was drawn, in seconds since the run began. 0 is the best picture. */
  readonly changes: readonly { readonly at: number; readonly level: number }[];
  /** The step with the least detail that was needed for half a minute or longer. Null while none was. */
  readonly lowestSustained: number | null;
}

/** Keeps how much was drawn during a run, for a page that qualifies a device. Each profile needs a run of its own. */
export class QualityLog {
  private readonly changes: { at: number; level: number }[] = [];
  private end = 0;

  constructor(private readonly profile: Profile) {}

  /** Call it for every picture or every second; `at` are the seconds since the run began. */
  note(at: number, detail: { readonly profile: Profile; readonly level: number }): void {
    if (detail.profile !== this.profile) throw new Error(`This run is for the profile ${this.profile}, not ${detail.profile}.`);
    this.end = at;
    if (this.changes.at(-1)?.level !== detail.level) this.changes.push({ at, level: detail.level });
  }

  report(): QualityReport {
    const { profile, changes, end } = this;
    const held = changes.filter(({ at }, place) => (changes[place + 1]?.at ?? end) - at >= SUSTAINED).map(({ level }) => level);
    return { profile, changes, lowestSustained: held.length > 0 ? Math.max(...held) : null };
  }
}
