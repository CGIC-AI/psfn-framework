/** Messages to the installed app. Camera pixels and captured files never go to the gateway. */
type CameraMessage =
  | { type: 'ar.start' | 'ar.stop' | 'ar.center' | 'video.stop' }
  | { type: 'ar.place'; x: number; y: number }
  | { type: 'photo.pin'; frame: number }
  | { type: 'video.start'; width: number; height: number }
  | { type: 'photo' | 'video.frame'; data: string; frame?: number };

interface CameraBridge {
  postMessage(message: CameraMessage): Promise<{ ok: boolean; error?: string }>;
}

function bridge(): CameraBridge | undefined {
  return (window as Window & { webkit?: { messageHandlers?: { companion?: CameraBridge } } })
    .webkit?.messageHandlers?.companion;
}

export const hasNativeCamera = (): boolean => typeof bridge()?.postMessage === 'function';

export async function sendCamera(message: CameraMessage): Promise<void> {
  const reply = await bridge()?.postMessage(message);
  if (reply?.ok !== true) throw new Error(reply?.error ?? 'Camera unavailable');
}

/** Matrices are column-major. The camera is the inverse portrait view, in ARKit metres. */
export interface FloorFrame {
  readonly id: number;
  readonly camera: number[];
  readonly projection: number[];
  readonly placement: number;
  readonly floor: number[];
}

type FloorStatus = 'scanning' | 'limited' | 'failed' | 'placed';
export interface FloorTracking {
  readonly tracking: FloorStatus;
  readonly lidar?: boolean;
  readonly message?: string;
}

const finiteArray = (value: unknown, size: number): value is number[] =>
  Array.isArray(value) && value.length === size && value.every(Number.isFinite);

/** An untracked or incomplete frame must never leave a floating figure on the camera. */
export function measuredFrame(value: Partial<FloorFrame & FloorTracking> | null): value is FloorFrame & FloorTracking {
  return value?.tracking === 'placed' && Number.isSafeInteger(value.id) && Number.isSafeInteger(value.placement)
    && finiteArray(value.floor, 3) && finiteArray(value.camera, 16) && finiteArray(value.projection, 16)
    && Math.abs(value.camera[15]! - 1) < 0.001 && value.projection[0]! > 0 && value.projection[5]! > 0;
}

/** Keep tracking independent of the pose selector and photo controls. */
export class FloorSession {
  state: FloorTracking = { tracking: 'scanning' };
  private timeout?: number;

  constructor(
    private readonly signal: AbortSignal,
    private readonly track: (frame?: FloorFrame) => void,
    private readonly changed: () => void,
  ) {
    window.addEventListener('psfn-ar', this.frame, { signal });
    signal.addEventListener('abort', () => {
      window.clearTimeout(this.timeout);
      void sendCamera({ type: 'ar.stop' }).catch(() => {});
    });
  }

  private readonly frame = (event: Event): void => {
    const detail = (event as CustomEvent<Partial<FloorFrame & FloorTracking>>).detail;
    window.clearTimeout(this.timeout);
    if (measuredFrame(detail)) {
      this.track(detail);
      this.report({ tracking: 'placed', lidar: detail.lidar, message: detail.message });
      // A frozen bridge must not leave the last pose pinned to the screen.
      this.timeout = window.setTimeout(() => this.lost('limited'), 900);
    } else {
      const status = detail?.tracking;
      this.lost(status === 'failed' || status === 'limited' ? status : 'scanning', detail?.message);
    }
  };

  private lost(tracking: FloorStatus, message?: string): void {
    this.track();
    this.report({ tracking, message });
  }

  private report(next: FloorTracking): void {
    if (this.signal.aborted || (next.tracking === this.state.tracking && next.message === this.state.message
      && next.lidar === this.state.lidar)) return;
    this.state = next;
    this.changed();
  }

  center(): void {
    this.lost('scanning');
    void sendCamera({ type: 'ar.center' }).catch(() => this.lost('failed'));
  }

  place(x: number, y: number): void {
    void sendCamera({ type: 'ar.place', x, y }).catch(() => {
      this.report({ ...this.state, message: 'Aim at a clear patch of floor.' });
    });
  }
}
