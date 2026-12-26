import { Group, PerspectiveCamera, Quaternion, Vector3, type WebGLRenderer } from 'three';
import type { Figure } from './framing.js';

/** Absent until this browser confirms it supports immersive AR. */
export interface PassthroughState {
  readonly phase: 'ready' | 'starting' | 'active' | 'ending';
  /** The headset owns visibility during a session, even if the flat page is hidden. */
  readonly visible?: boolean;
  readonly problem?: string;
}

/** Map the tracked floor to the stage without moving the skeleton, its lights or its gaze targets. */
class FloorView {
  readonly camera = new PerspectiveCamera(60, 1, 0.05, 40);
  readonly eye = new Vector3();
  private readonly rig = new Group();
  private placed = false;

  constructor(private readonly figure: Figure) {
    this.rig.add(this.camera);
  }

  readonly recenter = (): void => { this.placed = false; };

  follow({ position, orientation }: XRRigidTransform): void {
    this.eye.set(position.x, position.y, position.z);
    if (!this.placed) {
      // Only the heading sets her place. Looking down must not tilt the floor.
      const { x, y, z, w } = orientation;
      const ahead = new Vector3(0, 0, -1).applyQuaternion(new Quaternion(x, y, z, w));
      this.rig.rotation.y = Math.atan2(ahead.x, -ahead.z);
      const origin = new Vector3(position.x, 0, position.z).applyQuaternion(this.rig.quaternion);
      const { x: center, z: depth, floor } = this.figure;
      this.rig.position.set(center, floor, depth + 2).sub(origin);
      this.rig.updateMatrixWorld(true);
      this.placed = true;
    }
    this.eye.applyMatrix4(this.rig.matrixWorld);
  }
}

type Draw = (elapsed: number, camera: PerspectiveCamera, eye: Vector3) => void;

/** The browser composites the real room. The page never requests camera pixels. */
export class Passthrough {
  private session: XRSession | null = null;
  private state: PassthroughState | null = null;
  private stopped = false;
  private problem?: string;
  private binding: Promise<void> | null = null;
  private request = 0;

  constructor(
    private readonly renderer: WebGLRenderer,
    private readonly changed: (next: PassthroughState) => void,
    private readonly draw: Draw,
  ) {
    void navigator.xr?.isSessionSupported('immersive-ar').then(supported => {
      if (supported) this.report({ phase: 'ready' });
    }, () => {
      // Permissions Policy can also deny the capability query. Leave the ordinary stage available.
    });
  }

  get presenting(): boolean { return this.session !== null; }

  private report(next: PassthroughState): void {
    if (this.stopped) return;
    this.state = next;
    this.changed(next);
  }

  toggle(figure: Figure): void {
    if (this.state?.phase === 'active') void this.leave();
    else if (this.state?.phase === 'ready' && navigator.xr && !this.stopped) void this.enter(navigator.xr, figure);
  }

  private async enter(system: XRSystem, figure: Figure): Promise<void> {
    const request = ++this.request;
    this.problem = undefined;
    this.report({ phase: 'starting' });
    let session: XRSession;
    try {
      // Keep this call in the button's user activation.
      session = await system.requestSession('immersive-ar', { requiredFeatures: ['local-floor'] });
    } catch {
      if (request !== this.request) return;
      this.report({ phase: 'ready', problem: 'Could not start XR. Check headset permissions and floor tracking, then try again.' });
      return;
    }
    if (this.stopped || request !== this.request || session.environmentBlendMode !== 'alpha-blend') {
      const problem = await session.end().then(() => 'This device does not provide video passthrough.',
        () => 'Use your headset to exit XR.');
      if (request === this.request) this.report({ phase: 'ready', problem });
      return;
    }

    this.session = session;
    this.report({ phase: 'starting' });
    const view = new FloorView(figure);
    let floor: XRReferenceSpace | null = null;
    let last: number | undefined;
    const visibility = (): void => {
      last = undefined;
      if (this.state?.phase === 'active') this.report({ phase: 'active', visible: session.visibilityState === 'visible' });
    };
    session.addEventListener('visibilitychange', visibility);
    session.addEventListener('select', view.recenter);
    const { renderer } = this;
    renderer.xr.enabled = true;
    renderer.xr.setReferenceSpaceType('local-floor');
    renderer.xr.setAnimationLoop((now, frame) => {
      if (this.stopped || this.state?.phase !== 'active' || session.visibilityState === 'hidden') return;
      try {
        const space = renderer.xr.getReferenceSpace();
        const pose = space && frame.getViewerPose(space);
        if (!pose) { last = undefined; return; }
        view.follow(pose.transform);
        this.draw(last === undefined ? 0 : (now - last) / 1000, view.camera, view.eye);
        last = now;
      } catch {
        this.problem = 'XR tracking or drawing was interrupted. Try again.';
        void this.leave();
      }
    });
    // Three installs its end handler synchronously. Restore the canvas after it
    // releases the headset framebuffer and restarts its own window loop.
    this.binding = renderer.xr.setSession(session);
    session.addEventListener('end', () => {
      session.removeEventListener('visibilitychange', visibility);
      session.removeEventListener('select', view.recenter);
      floor?.removeEventListener('reset', view.recenter);
      renderer.setAnimationLoop(null);
      renderer.xr.enabled = false;
      this.session = null;
      this.report({ phase: 'ready', problem: this.problem });
    }, { once: true });
    try {
      await this.binding;
      if (this.session !== session || this.stopped || request !== this.request) return;
      floor = renderer.xr.getReferenceSpace();
      floor?.addEventListener('reset', view.recenter);
      this.report({ phase: 'active', visible: session.visibilityState === 'visible' });
    } catch {
      if (this.session === session && request === this.request) {
        this.problem = 'Could not connect the 3D view to the headset. Try again.';
        await this.leave();
      }
    } finally {
      this.binding = null;
    }
  }

  async leave(): Promise<void> {
    this.request += 1;
    const session = this.session;
    if (!session) {
      if (this.state?.phase === 'starting') this.report({ phase: 'ready' });
      return;
    }
    this.report({ phase: 'ending', visible: false });
    // A pending Three binding still owns the framebuffer until it settles.
    if (this.binding) await Promise.allSettled([this.binding]);
    if (session !== this.session) return;
    try {
      await session.end();
    } catch {
      if (this.session === session) {
        this.report({ phase: 'active', visible: session.visibilityState === 'visible', problem: 'Use your headset to exit XR.' });
      }
    }
  }

  async dispose(): Promise<void> {
    this.stopped = true;
    // Do not hold the canvas for a permission prompt. A late grant is ended above.
    await this.leave();
  }
}
