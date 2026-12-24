/** Which model suits this device, and how much of the picture it can draw in time. */

export type DeviceClass = 'desktop' | 'phone';
/** What the person asked for; `auto` leaves the choice to the device. */
export type QualityChoice = 'auto' | 'high' | 'light';

export interface DeviceFacts {
  /** The main way to point is a finger. */
  readonly touch: boolean;
  readonly saveData: boolean;
  /** Gigabytes, where the browser tells. */
  readonly memory: number | undefined;
  readonly maxTextureSize: number;
}

export function readDevice(maxTextureSize: number): DeviceFacts {
  const { connection, deviceMemory } = navigator as Navigator & {
    connection?: { saveData?: boolean };
    deviceMemory?: number;
  };
  return {
    touch: matchMedia('(pointer: coarse)').matches,
    saveData: connection?.saveData === true,
    memory: deviceMemory,
    maxTextureSize,
  };
}

export function chooseDeviceClass(choice: QualityChoice, device: DeviceFacts): DeviceClass {
  if (choice !== 'auto') return choice === 'high' ? 'desktop' : 'phone';
  return device.touch || device.saveData || (device.memory ?? 8) <= 4 || device.maxTextureSize < 8192
    ? 'phone' : 'desktop';
}

/** Share of the full pixel ratio, and size of the shadow map; every step is clearly cheaper than the last. */
const STEPS = [
  { pixels: 1, shadow: 2048 },
  { pixels: 0.85, shadow: 1024 },
  { pixels: 0.7, shadow: 1024 },
  { pixels: 0.55, shadow: 512 },
] as const;
/** The longest typical frame that still looks fluid, in seconds. */
const SLOW: Readonly<Record<DeviceClass, number>> = { desktop: 1 / 50, phone: 1 / 38 };
const SAMPLE_SECONDS = 1.2;
const PATIENCE_SECONDS = 20;

/**
 * Trades detail for fluid motion. Going down happens at once and going up is an experiment. Whatever
 * did not pay off is taken back and waits three times as long, so a screen that never runs faster
 * than 30 frames a second keeps its detail.
 */
export class PictureGovernor {
  private level: number;
  private readonly slow: number;
  private frames: number[] = [];
  private sampled = 0;
  /** Seconds since the last change, and how many of them the next experiment needs. */
  private quiet = 0;
  private patience = PATIENCE_SECONDS;
  private climbed = false;
  private descent: { from: number; before: number } | null = null;
  private helpless = false;

  constructor(deviceClass: DeviceClass) {
    this.slow = SLOW[deviceClass];
    this.level = deviceClass === 'phone' ? 1 : 0;
  }

  get step(): typeof STEPS[number] { return STEPS[this.level]!; }

  /** Takes the time since the last frame; true when `step` has changed. */
  frame(seconds: number): boolean {
    // The page was away, or something else blocked it; that says nothing about drawing.
    if (seconds <= 0 || seconds > 0.3) return false;
    this.frames.push(seconds);
    this.sampled += seconds;
    if (this.sampled < SAMPLE_SECONDS) return false;
    const typical = this.frames.sort((a, b) => a - b)[this.frames.length >> 1]!;
    this.quiet += this.sampled;
    this.frames = [];
    this.sampled = 0;
    const level = this.judge(typical);
    if (level === this.level) return false;
    this.level = level;
    this.quiet = 0;
    return true;
  }

  private judge(typical: number): number {
    const { climbed, descent, level } = this;
    const last = STEPS.length - 1;
    this.climbed = false;
    if (typical <= this.slow) {
      this.descent = null;
      this.helpless = false;
      if (level === 0 || this.quiet < this.patience) return level;
      this.climbed = true;
      return level - 1;
    }
    if (climbed) {
      this.patience *= 3;
      return level + 1;
    }
    if (level === last) {
      this.descent = null;
      // A frame can only end when the screen refreshes, so only the whole way down proves anything.
      if (!descent || typical < descent.before * 0.92) return level;
      this.helpless = true;
      this.patience *= 3;
      return descent.from;
    }
    if (this.helpless && this.quiet < this.patience) return level;
    this.descent ??= { from: level, before: typical };
    return level + 1;
  }
}
