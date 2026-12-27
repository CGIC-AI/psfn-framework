import type { MotionInfo, MotionLayer } from './director.js';

interface PoseChoice { readonly id: string; readonly label: string }

export interface PhotoPoseControls {
  readonly choices: readonly PoseChoice[];
  readonly selected: string;
  /** Fraction of a recorded gesture, absent for a fixed pose or normal motion. */
  readonly moment?: number;
  readonly choose: (id: string, moment?: number) => void;
}

/** A local camera direction. Never enqueue a gesture or pause the conversation clock. */
export class PhotoPoses {
  private readonly gestures = new Map<string, MotionInfo>();
  private portrait?: MotionInfo;
  private readonly presets: PoseChoice[] = [
    { id: '', label: 'Natural' }, { id: 'portrait', label: 'Portrait' },
    { id: 'tilt', label: 'Head tilt' }, { id: 'cheer', label: 'Hands up' },
  ];
  selected = '';
  moment?: number;
  layer?: MotionLayer;

  constructor(private readonly standing: MotionInfo, private readonly cheer: MotionInfo) {}

  add(motion: MotionInfo): void {
    if (motion.duration <= 0) return;
    // Prefer her own resting stance over the generic arms-down fallback.
    if (motion.kind === 'idle' && motion.loop && motion.id !== this.standing.id) this.portrait ??= motion;
    if (motion.kind === 'gesture' || (motion.kind === 'idle' && !motion.loop)) {
      this.gestures.set('motion:' + motion.id, motion);
    }
  }

  get choices(): readonly PoseChoice[] {
    // Extra clips finish loading in no particular order. Keep the list predictable.
    const clips = [...this.gestures].map(([id, motion]) => {
      const name = motion.id.replace(/^gesture[-_]/u, '').replace(/[-_]+/gu, ' ').trim();
      return { id, label: name.charAt(0).toUpperCase() + name.slice(1) };
    }).sort((a, b) => a.label.localeCompare(b.label));
    return [...this.presets, ...clips];
  }

  choose(id: string, moment = 0.5): void {
    const gesture = this.gestures.get(id);
    if (!Number.isFinite(moment) || (!gesture && !this.presets.some(pose => pose.id === id))) return;
    this.selected = id;
    // AnimationMixer loops at exactly 100%. Stop on the last frame instead.
    this.moment = gesture ? Math.max(0, Math.min(moment, 1)) : undefined;
    const motion = gesture ?? (id === 'cheer' ? this.cheer : this.portrait ?? this.standing);
    const time = motion.duration * Math.min(this.moment ?? 0, 0.99999);
    this.layer = id ? { motion, time, weight: 1, slot: 0 } : undefined;
  }
}
