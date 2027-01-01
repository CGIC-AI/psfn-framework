/** A finger that lies still for so long means to stay, and one that moves so far strokes her or turns the view. */
export const LONG_PRESS_MS = 550;
export const MOVE_GESTURE_PX = 18;

type Point = Pick<PointerEvent, 'pointerId' | 'clientX' | 'clientY'>;

/**
 * Whether a stroke that begins on her is hers and must not turn the view: always, never, or only from the moment
 * the finger has lain still for a while.
 */
export type KeepStroke = boolean | 'once still';

/** One finger from the moment it goes down until it is gone, however that happens. */
export class Finger {
  clientX: number;
  clientY: number;
  /** The furthest it has been from where it went down, so a stroke that comes back is still a stroke. */
  strayed = 0;
  private readonly life = new AbortController();

  /** `lifted` is the end that somebody meant; `lost` is every other one. Only one of them is called, and only once. */
  constructor(down: Point, tell: { readonly moved: () => void; readonly lifted: () => void; readonly lost: () => void }) {
    const { clientX, clientY, pointerId } = down;
    this.clientX = clientX;
    this.clientY = clientY;
    const { signal } = this.life;
    const follow = (event: Point): void => {
      this.clientX = event.clientX;
      this.clientY = event.clientY;
      this.strayed = Math.max(this.strayed, Math.hypot(event.clientX - clientX, event.clientY - clientY));
    };
    const lost = (): void => { this.stop(); tell.lost(); };
    window.addEventListener('pointermove', (event) => {
      if (event.pointerId === pointerId) { follow(event); tell.moved(); }
    }, { signal });
    window.addEventListener('pointerup', (event) => {
      if (event.pointerId === pointerId) { follow(event); this.stop(); tell.lifted(); }
    }, { signal });
    // A second finger zooms.
    window.addEventListener('pointerdown', (event) => { if (event.pointerId !== pointerId) lost(); }, { signal });
    for (const type of ['pointercancel', 'lostpointercapture'] as const) {
      window.addEventListener(type, (event) => { if (event.pointerId === pointerId) lost(); }, { signal });
    }
    window.addEventListener('blur', lost, { signal });
  }

  stop(): void { this.life.abort(); }
}
