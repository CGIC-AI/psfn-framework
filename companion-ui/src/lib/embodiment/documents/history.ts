/** So many steps can be taken back. */
export const MOST_STEPS = 100;

/**
 * What has been edited, and the way back. It keeps whole values that nobody changes afterwards, so a step takes back
 * everything that changed together. A drag is one step: commit it when it ends.
 */
export class History<T> {
  private readonly past: T[] = [];
  private readonly future: T[] = [];

  constructor(private present: T) {}

  get value(): T { return this.present; }
  get canUndo(): boolean { return this.past.length > 0; }
  get canRedo(): boolean { return this.future.length > 0; }

  commit(next: T): void {
    if (next === this.present) return;
    this.past.push(this.present);
    if (this.past.length > MOST_STEPS) this.past.shift();
    this.future.length = 0;
    this.present = next;
  }

  undo(): boolean { return this.step(this.past, this.future); }
  redo(): boolean { return this.step(this.future, this.past); }

  private step(from: T[], to: T[]): boolean {
    if (from.length === 0) return false;
    to.push(this.present);
    this.present = from.pop()!;
    return true;
  }
}
