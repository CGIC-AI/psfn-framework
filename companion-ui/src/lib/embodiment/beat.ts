/** How often everybody is called while the page is hidden or a headset draws, in milliseconds. */
const SLOW_MS = 250;

/**
 * The one animation loop of a page. Whoever has something to do for every picture joins it, and it stops when nobody is left.
 * A browser asks for no pictures in a hidden page; there it goes on slowly, because a controller wants its answers.
 */
export class Beat {
  private readonly members = new Set<(now: number) => void>();
  private frame = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private led = false;

  /** Calls `member` once for every picture, after everybody who joined before it, until the function that it gives back is called. */
  join(member: (now: number) => void): () => void {
    this.members.delete(member);
    this.members.add(member);
    if (this.members.size === 1) {
      document.addEventListener('visibilitychange', this.run);
      this.run();
    }
    return () => {
      if (!this.members.delete(member) || this.members.size > 0) return;
      document.removeEventListener('visibilitychange', this.run);
      this.rest();
    };
  }

  /** A headset asks for the pictures from now on, and whoever draws them calls `pulse`. */
  set follows(led: boolean) {
    if (led === this.led) return;
    this.led = led;
    if (this.members.size > 0) this.run();
  }

  pulse(now: number): void {
    // Anybody may leave or join in the middle. What one of them does wrong is not the trouble of the others.
    for (const member of [...this.members]) if (this.members.has(member)) try { member(now); } catch (error) { reportError(error); }
  }

  private rest(): void {
    cancelAnimationFrame(this.frame);
    clearInterval(this.timer);
  }

  private readonly run = (): void => {
    this.rest();
    if (document.hidden || this.led) { this.timer = setInterval(() => { this.pulse(performance.now()); }, SLOW_MS); return; }
    const tick = (now: number): void => {
      this.frame = requestAnimationFrame(tick);
      this.pulse(now);
    };
    this.frame = requestAnimationFrame(tick);
  };
}

/**
 * Whether this moment is the one to draw in, for about `rate` pictures a second and never fewer than the screen allows: it
 * is, when the next one would be late. Both times are in milliseconds, since the last picture and since the last moment.
 */
export const isDue = (since: number, interval: number, rate: number): boolean => since + interval > 1100 / rate;
