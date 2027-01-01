import { Governor, type PictureStep, type Range } from './governor.js';
import type { DeviceClass, Profile } from './quality.js';

export interface HeadsetStep extends Pick<PictureStep, 'shadow' | 'rich' | 'spare'> {
  /** How much less is drawn at the edge of the sight, 0 to 1. */
  readonly foveation: number;
}

/** Two eyes are drawn for each picture, so a headset gets less than a page would. The order is the same; the edge of the sight goes last. */
const LOW = [
  { shadow: 512, rich: 0, spare: true, foveation: 0.5 },
  { shadow: 512, rich: 0, spare: true, foveation: 1 },
] as const satisfies readonly HeadsetStep[];
const STEPS: readonly HeadsetStep[] = [
  { shadow: 2048, rich: 2, spare: false, foveation: 0.5 },
  { shadow: 1024, rich: 1, spare: false, foveation: 0.5 },
  { shadow: 512, rich: 0, spare: false, foveation: 0.5 },
  ...LOW,
];
/** Pictures a second where the headset does not tell. */
const USUAL_RATE = 72;
/** A typical picture may take this much longer than the headset asks for. */
const SLACK = 1.15;
/** What one visit that was too slow to the end takes off the resolution of the next one, and how far that goes. */
const SCALE = { less: 0.85, least: 0.6 } as const;
/** A visit that went well for so long, in seconds, gives a part of it back. */
const PROVEN = 30;

/** How much is drawn in a headset. One for a stage, because a visit learns from the one before it: a headset takes another resolution only when it is entered. */
export class HeadsetPace {
  /** A headset that works alone begins low, whatever the page has chosen for itself. */
  readonly profile: Profile;
  private scale = 1;
  private seconds = 0;
  private governor: Governor<HeadsetStep> | null = null;

  constructor(deviceClass: DeviceClass, chosen: Profile) { this.profile = deviceClass === 'phone' ? 'low' : chosen; }

  get step(): HeadsetStep { return this.governor?.step ?? this.range(USUAL_RATE).steps[0]!; }
  get foveation(): number { return this.step.foveation; }

  /** Right before a visit, which `scale` is for. `rate` is how many pictures a second the headset shows, if that is known. */
  enter(rate = USUAL_RATE): { readonly scale: number; readonly foveation: number } {
    const last = this.governor;
    if (last?.exhausted) this.scale = Math.max(SCALE.least, this.scale * SCALE.less);
    else if (last?.level === 0 && this.seconds >= PROVEN) this.scale = Math.min(1, this.scale / SCALE.less);
    this.seconds = 0;
    this.governor = new Governor(this.range(rate), true);
    return { scale: this.scale, foveation: this.foveation };
  }

  /** The headset has settled on another number of pictures a second. */
  set rate(rate: number) {
    const { level, exhausted } = this.governor ?? {};
    this.governor = new Governor({ ...this.range(rate), first: level ?? 0 }, true);
    this.governor.exhausted = exhausted ?? false;
  }

  /** Takes the time since the last picture; true when `step` has changed. */
  paced(elapsed: number): boolean {
    this.seconds += elapsed;
    return this.governor?.frame(elapsed) ?? false;
  }

  private range(rate: number): Range<HeadsetStep> { return { steps: this.profile === 'low' ? LOW : STEPS, first: 0, slow: SLACK / rate }; }
}
