import type { Vector3 } from 'three';
import type { Clip } from '../documents/clip.js';
import { sampleClip, type ClipMoment } from '../documents/playback.js';
import { clamp, smoothstep } from '../ease.js';
import type { EmbodimentExpression } from '../protocol.js';
import type { Posing } from '../reach/posing.js';
import type { SavedPose } from '../reach/saved-pose.js';
import type { ClipPlayer, Unsubscribe } from './types.js';

/** A clip counts in steps of this length, in seconds, whatever the screen does. */
const STEP = 1 / 60;
/** Her own feelings are back on her face after so long, in seconds, as her motion is back in her body. */
const BACK = 0.45;

export type Moods = ReadonlyMap<EmbodimentExpression, number>;
/** Makes of her own feelings what her face shows. */
type FaceMask = (own: Moods) => Moods;

/** Who shows the clips. */
export interface ClipSubject {
  readonly posing: Posing;
  /** As `Companion.assume`. */
  readonly assume: (pose: SavedPose | null) => boolean;
  /** The pose that she holds instead of her motion. */
  readonly pose: SavedPose | null;
  /** What she looks at in the room instead of the person; null leaves her gaze to her. */
  focus: Vector3 | null;
  /** Stands between her feelings and her face. Her lids and her speech come after it. Null while her face is her own. */
  mask: FaceMask | null;
  /** Lets her take the pose of this moment while no time passes: no breath, and nothing swings. */
  readonly settle: () => void;
  /** Lets simulated cloth begin anew with her next step, instead of swinging there. */
  readonly rest: () => void;
  /** Lets simulated cloth fall once over the pose that she holds, or her legs would come through it. False while that has to wait. */
  readonly drape: () => boolean;
}

/** What the stage supplies. */
export interface ClipPlayerHost {
  /** Always the same object for the same figure. Null while nobody can be posed: nobody is here, she sits or walks, or she is being dressed. */
  readonly subject: () => ClipSubject | null;
  /** Where an anchor of the room is now, or with `viewer` the person watching. Null when there is no such place. */
  readonly anchor: (id: string) => Vector3 | null;
  /** Something looks different now. */
  readonly changed: () => void;
}

/** What the stage does with the player besides handing it out. */
export interface StageClipPlayer extends ClipPlayer {
  /** Takes the place of moving her for one picture: `move` is called unless her time stands still, and then everybody hears how far the clip is. */
  advance: (move: () => void) => void;
  /** Shows the moment once more, after something else about her has changed: her clothes, or the room. */
  again: () => void;
  dispose: () => void;
}

export const createClipPlayer = (host: ClipPlayerHost): StageClipPlayer => new Player(host);

/** A clip that she shows, and where it is. */
interface Show {
  readonly by: ClipSubject;
  readonly clip: Clip;
  readonly poses: ReadonlyMap<string, SavedPose>;
  /** What she looked at before. */
  readonly looked: Vector3 | null;
  /** The pose that she held before. */
  readonly held: SavedPose | null;
  tick: number;
  playing: boolean;
  loop: boolean;
  /** Time that is not a whole step yet, in seconds. */
  owed: number;
  /** The next moment does not follow from the one before. */
  jump: boolean;
  /** Her cloth still has to fall over the pose that she holds. */
  bare: boolean;
}

/** Shows clips on a figure. Playing counts her own steps, so that it looks the same on every screen. */
class Player implements StageClipPlayer {
  private show: Show | null = null;
  private told = 'null';
  private readonly listeners = new Set<() => void>();

  constructor(private readonly host: ClipPlayerHost) {}

  get state(): ClipPlayer['state'] {
    const { show } = this;
    return show && { clip: show.clip.id, tick: show.tick, playing: show.playing };
  }

  seek = (clip: Clip, poses: ReadonlyMap<string, SavedPose>, tick: number): boolean => {
    const by = this.host.subject();
    const at = clamp(Math.round(tick), 0, clip.duration);
    if (!by || !Number.isFinite(at)) return false;
    const { show } = this;
    const known = show?.by === by && show.clip === clip && show.poses === poses;
    if (!known && !fits(clip, poses, by.posing)) return false;
    if (show && show.by !== by) this.stop();
    const { looked, held } = show?.by === by ? show : { looked: by.focus, held: by.pose };
    // Nothing of a pose that she holds may show through the clip.
    if (!this.show) by.assume(null);
    this.show = { by, clip, poses, looked, held, tick: at, playing: false, loop: false, owed: 0, jump: true, bare: true };
    by.posing.score = (dt) => { this.step(dt); };
    by.settle();
    this.host.changed();
    this.tell();
    return true;
  };

  play = (loop: boolean): void => {
    const { show } = this;
    if (!show) return;
    show.loop = loop;
    if (show.playing) return;
    show.playing = true;
    show.bare = false;
    show.owed = 0;
    // At the end there is nothing left to show, so it begins again.
    if (show.tick >= show.clip.duration) this.rewind(show);
    this.tell();
  };

  pause = (): void => {
    if (this.show) this.show.playing = false;
    this.tell();
  };

  stop = (): void => {
    const { show } = this;
    if (!show) return;
    this.show = null;
    const { by, looked, held, clip, poses, tick } = show;
    by.focus = looked;
    if (!by.assume(held)) by.assume(null);
    const { expressions } = sampleClip(clip, poses, tick)!;
    let gone = 0;
    by.posing.score = (dt) => {
      gone += dt;
      const share = 1 - smoothstep(gone / BACK);
      by.mask = share > 0 ? own => mixed(own, expressions, share) : null;
      if (share === 0) by.posing.score = null;
    };
    this.host.changed();
    this.tell();
  };

  onChange = (listener: () => void): Unsubscribe => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  advance = (move: () => void): void => {
    const { show } = this;
    if (!show || show.playing) move();
    else if (show.bare) show.bare = !show.by.drape();
    this.tell();
  };

  again = (): void => {
    const { show } = this;
    if (!show) return;
    show.jump = true;
    if (show.playing) return;
    show.bare = true;
    show.by.settle();
  };

  dispose = (): void => {
    this.listeners.clear();
    this.stop();
  };

  /** Before each of her steps. */
  private step(dt: number): void {
    const { show } = this;
    if (!show) return;
    if (show.playing) {
      show.owed += dt;
      // A step that is missing its last digit is a whole one.
      const steps = Math.floor(show.owed / STEP + 1e-6);
      show.owed = Math.max(0, show.owed - steps * STEP);
      for (let step = 0; step < steps && show.playing; step += 1) this.count(show);
    }
    const moment = sampleClip(show.clip, show.poses, show.tick);
    if (moment) this.wear(show, moment);
  }

  private count(show: Show): void {
    const { clip: { duration }, loop } = show;
    show.tick += 1;
    if (show.tick < duration) return;
    // The last step of a round is the first one of the next.
    if (loop) this.rewind(show); else show.playing = false;
  }

  /** Back to the beginning. Where the clip ends as it began she goes on, and nothing on her starts anew. */
  private rewind(show: Show): void {
    const { keys } = show.clip;
    show.tick = 0;
    if (keys.at(-1)!.pose === keys[0]!.pose) return;
    show.jump = true;
    show.by.rest();
  }

  private wear(show: Show, { pose, focus, expressions }: ClipMoment): void {
    const { by, looked } = show;
    by.posing.show(pose, show.jump);
    show.jump = false;
    // Asked every time, because what she looks at may move.
    by.focus = (focus === null ? null : this.host.anchor(focus)) ?? looked;
    by.mask = own => mixed(own, expressions, 1);
  }

  /** Not from within her steps, because whoever hears it may ask for something else at once. */
  private tell(): void {
    const now = JSON.stringify(this.state);
    if (now === this.told) return;
    this.told = now;
    for (const listener of [...this.listeners]) listener();
  }
}

/** Whether every pose of a clip is there and she can hold it where she is. */
function fits({ keys }: Clip, poses: ReadonlyMap<string, SavedPose>, posing: Posing): boolean {
  return [...new Set(keys.map(({ pose }) => pose))].every((id) => { const pose = poses.get(id); return pose !== undefined && posing.takes(pose); });
}

/** What a clip shows in place of her own feelings, as far as it does. Her face ignores a name that it does not know. */
export function mixed(own: Moods, clip: ReadonlyMap<string, number>, share: number): Moods {
  const moods = new Map<EmbodimentExpression, number>();
  for (const [mood, weight] of own) if (share < 1) moods.set(mood, weight * (1 - share));
  for (const [id, weight] of clip) {
    const mood = id as EmbodimentExpression;
    moods.set(mood, (moods.get(mood) ?? 0) + weight * share);
  }
  return moods;
}
