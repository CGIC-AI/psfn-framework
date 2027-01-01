import { COMPANION_TOUCH_LIMITS, isCompanionTouchKind } from '../../../src/shared/contracts/companion-relay.js';
import {
  classifyAvatarGesture, DOUBLE_TAP_MS, mapAvatarInteraction, placeOf, turnsTheView, type TouchAnswer,
} from './avatar-interactions.js';
import { Finger, LONG_PRESS_MS, MOVE_GESTURE_PX, type KeepStroke } from './embodiment/finger.js';
import type { TouchInteractionInput, TouchRegion } from './touch-interactions.js';
import type { FeltTouch } from './touch-reactions.js';

/** How often she is told that a touch goes on. */
const REFRESH_MS = 800;

export interface TouchGestureListeners {
  /** What she feels here and now, and where on the page. */
  readonly answer: (touch: FeltTouch, at: Spot) => void;
  /** A touch that is over, for the conversation. */
  readonly send: (interaction: TouchInteractionInput) => void;
  /** Whether a finger is on her. */
  readonly touching?: (touching: boolean) => void;
  readonly now?: () => number;
}

export type Spot = Pick<PointerEvent, 'clientX' | 'clientY'>;

interface Stroke {
  readonly region: TouchRegion;
  readonly kissing: boolean;
  readonly finger: Finger;
  readonly startedAt: number;
  /** What she already answers to while it goes on. */
  live: TouchAnswer | null;
}

/** Fingers on her, as gestures: she answers while one is still there, and the conversation hears once when it is over. */
export class TouchGestures {
  /** Whether the next finger on her is a kiss instead of a hand. */
  kissing = false;
  private stroke: Stroke | null = null;
  private refresh: ReturnType<typeof setTimeout> | undefined;
  private readonly lastTapAt = new Map<TouchRegion, number>();
  /** A tap that may still turn out to be the first half of a kiss. */
  private poke: (TouchInteractionInput & Spot) | null = null;
  private pokeTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly now: () => number;

  constructor(private readonly tell: TouchGestureListeners) { this.now = tell.now ?? (() => Date.now()); }

  /** A finger went down on her. */
  begin(region: TouchRegion, down: Pick<PointerEvent, 'pointerId' | 'clientX' | 'clientY'>): KeepStroke {
    this.letGo();
    clearTimeout(this.pokeTimer);
    const finger = new Finger(down, {
      moved: () => { this.moved(); }, lifted: () => { this.lifted(); }, lost: () => { this.letGo(); },
    });
    this.stroke = { region, kissing: this.kissing, finger, startedAt: this.now(), live: null };
    this.refresh = setTimeout(() => { this.goOn(LONG_PRESS_MS); }, LONG_PRESS_MS);
    this.tell.touching?.(true);
    return turnsTheView(region) ? 'once still' : true;
  }

  /** The finger is gone without having meant anything. */
  letGo(): void {
    if (!this.stroke) return;
    this.end();
    this.tellPoke();
  }

  dispose(): void {
    clearTimeout(this.pokeTimer);
    this.poke = null;
    this.letGo();
  }

  private end(): void {
    clearTimeout(this.refresh);
    this.stroke?.finger.stop();
    this.stroke = null;
    this.tell.touching?.(false);
  }

  private held({ startedAt }: Stroke): number { return Math.max(0, this.now() - startedAt); }

  private moved(): void {
    const { stroke } = this;
    if (!stroke || stroke.finger.strayed < MOVE_GESTURE_PX) return;
    if (!turnsTheView(stroke.region)) { if (!stroke.live) this.goOn(); }
    else if (!stroke.live && this.held(stroke) < LONG_PRESS_MS) this.letGo();
  }

  /** She answers to what the finger does as soon as it can no longer be a tap. `least` is how long it has been there for sure. */
  private goOn(least = 0): void {
    const { stroke } = this;
    if (!stroke) return;
    clearTimeout(this.refresh);
    this.refresh = setTimeout(() => { this.goOn(LONG_PRESS_MS); }, REFRESH_MS);
    const { region, kissing, finger } = stroke;
    const durationMs = Math.max(least, this.held(stroke));
    const gesture = classifyAvatarGesture({
      durationMs, distancePx: finger.strayed, sinceLastTapMs: Infinity,
    }, region, kissing);
    const answer = gesture === 'tap' ? null : mapAvatarInteraction(region, gesture, kissing);
    if (!answer) return;
    this.tell.answer({ kind: answer, region, durationMs, again: answer === stroke.live }, finger);
    stroke.live = answer;
  }

  private lifted(): void {
    const { stroke } = this;
    if (!stroke) return;
    const { region, kissing, finger, startedAt, live } = stroke;
    const { clientX, clientY } = finger;
    const endedAt = this.now();
    const durationMs = Math.min(Math.max(0, endedAt - startedAt), COMPANION_TOUCH_LIMITS.durationMs);
    this.end();
    const gesture = classifyAvatarGesture({
      durationMs, distancePx: finger.strayed, sinceLastTapMs: endedAt - (this.lastTapAt.get(region) ?? -Infinity),
    }, region, kissing);
    if (gesture === 'tap') this.lastTapAt.set(region, endedAt);
    else this.lastTapAt.delete(region);

    const answer = mapAvatarInteraction(region, gesture, kissing);
    if (gesture === 'double-tap' && this.poke?.region === region) this.poke = null;
    else this.tellPoke();
    if (!answer) return;
    if (answer === 'poke') {
      this.poke = { kind: answer, region, durationMs, clientX, clientY };
      this.pokeTimer = setTimeout(() => { this.tellPoke(); }, DOUBLE_TAP_MS);
      return;
    }
    this.tell.answer({ kind: answer, region, durationMs, again: answer === live }, { clientX, clientY });
    if (isCompanionTouchKind(answer)) this.tell.send({ kind: answer, region: placeOf(answer, region), durationMs });
  }

  private tellPoke(): void {
    const { poke } = this;
    if (!poke) return;
    clearTimeout(this.pokeTimer);
    this.poke = null;
    const { clientX, clientY, ...touch } = poke;
    this.tell.answer({ ...touch, again: false }, { clientX, clientY });
    this.tell.send(touch);
  }
}
