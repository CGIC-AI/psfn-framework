/** Which model suits this device, and how much it sets out to do. */

export type DeviceClass = 'desktop' | 'phone';
/** What the person asked for; `auto` leaves the choice to the device. */
export const QUALITY_CHOICES = ['auto', 'high', 'light', 'ultra'] as const;
export type QualityChoice = typeof QUALITY_CHOICES[number];

export interface DeviceFacts {
  /** The main way to point is a finger. */
  readonly touch: boolean;
  readonly saveData: boolean;
  /** Gigabytes, where the browser tells. */
  readonly memory: number | undefined;
  readonly maxTextureSize: number;
  /** Processor cores, where the browser tells. */
  readonly cores: number | undefined;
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
    cores: navigator.hardwareConcurrency,
  };
}

export function chooseDeviceClass(choice: QualityChoice, device: DeviceFacts): DeviceClass {
  if (choice !== 'auto') return choice === 'light' ? 'phone' : 'desktop';
  return device.touch || device.saveData || (device.memory ?? 8) <= 4 || device.maxTextureSize < 8192
    ? 'phone' : 'desktop';
}

/** How much a stage sets out to do. */
export type Profile = 'low' | 'standard' | 'high';
/** Simulation runs beside the page, so that needs a core of its own. */
const CORES = 4;

/** Too little of something for more than the plain figure. */
export const isWeak = ({ saveData, memory, cores }: DeviceFacts): boolean => saveData || (memory ?? 8) <= 2 || (cores ?? CORES) < 2;

/** `small` is a stage in a corner of the page. */
export function chooseProfile(choice: QualityChoice, device: DeviceFacts, small = false): Profile {
  if (choice !== 'auto') return ({ light: 'low', high: 'standard', ultra: 'high' } as const)[choice];
  if (isWeak(device)) return 'low';
  return small || chooseDeviceClass(choice, device) === 'phone' || (device.cores ?? CORES) < CORES ? 'standard' : 'high';
}
