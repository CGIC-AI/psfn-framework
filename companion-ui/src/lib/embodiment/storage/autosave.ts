export type SaveState = 'dirty' | 'saving' | 'saved' | 'failed';
/** Milliseconds after the last change, and between two tries while something is not saved. */
const AUTOSAVE = { calm: 2000, longest: 30_000 } as const;

/** Decides when a world is saved. `save` says whether it has worked. */
export class Autosave {
  private now: SaveState = 'saved';
  private soon: ReturnType<typeof setTimeout> | undefined;
  private latest: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<boolean> | null = null;
  /** Something has changed since the save under way began. */
  private changed = false;
  /** Nobody wants to wait for the next one. */
  private again = false;
  private closed = false;

  constructor(private readonly save: () => Promise<boolean>, private readonly tell: (state: SaveState) => void = () => undefined) {}

  get state(): SaveState { return this.now; }

  /** An edit is finished, or she has come to rest after an action. */
  touch(): void {
    if (this.closed) return;
    this.changed = true;
    // While it is being saved, or after it has failed, it is still that.
    if (this.now === 'saved') this.become('dirty');
    clearTimeout(this.soon);
    this.soon = setTimeout(() => { void this.flush(); }, AUTOSAVE.calm);
    this.latest ??= setTimeout(() => { void this.flush(); }, AUTOSAVE.longest);
  }

  /** Saves now: because somebody asks for it, or because the page goes away. True when everything is saved. */
  async flush(): Promise<boolean> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    if (!this.changed) return this.now === 'saved';
    return this.running = this.run().finally(() => { this.running = null; });
  }

  /** Saves for the last time when the page is hidden. Returns what ends that. */
  watch(page: Document): () => void {
    const hidden = (): void => { if (page.visibilityState === 'hidden') void this.flush(); };
    const gone = (): void => { void this.flush(); };
    page.addEventListener('visibilitychange', hidden);
    page.defaultView?.addEventListener('pagehide', gone);
    return () => { page.removeEventListener('visibilitychange', hidden); page.defaultView?.removeEventListener('pagehide', gone); };
  }

  /** From now on nothing is saved by itself. */
  close(): void { this.closed = true; this.rest(); }

  private async run(): Promise<boolean> {
    let right = false;
    do {
      this.again = false;
      this.changed = false;
      this.rest();
      this.become('saving');
      right = await this.save().catch(() => false);
      if (!right) this.changed = true;
    } while (right && this.again && this.changed && !this.closed);
    this.become(right ? this.changed ? 'dirty' : 'saved' : 'failed');
    // Not at once: what has failed a moment ago would fail again.
    if (!right && !this.closed) { this.rest(); this.latest = setTimeout(() => { void this.flush(); }, AUTOSAVE.longest); }
    return right && !this.changed;
  }

  private rest(): void {
    clearTimeout(this.soon);
    clearTimeout(this.latest);
    this.soon = this.latest = undefined;
  }

  private become(state: SaveState): void {
    if (state === this.now) return;
    this.now = state;
    this.tell(state);
  }
}
