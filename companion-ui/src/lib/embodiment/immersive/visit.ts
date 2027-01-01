import type { SpatialControl } from '../editing/types.js';
import { Handles } from '../reach/handles.js';
import { Floor, obstaclesIn } from '../world/navigate.js';
import { Controllers } from './controllers.js';
import type { ImmersiveHost } from './host.js';
import { Panel } from './panel.js';
import { Surroundings } from './surroundings.js';
import { Viewpoint, type Free, type Seat } from './viewpoint.js';

/** How wide a handle looks, as a share of how far away it is. */
const HANDLE = 0.036;
/** What `Handles` takes a handle to be, in pixels of a page. */
const HANDLE_PIXELS = 48;
/** What anybody needs around them, and how tall the person is, in metres. */
const ELBOWS = 0.25;
const TALL = 1.8;

/** How the person gets to another spot: in a moment of darkness, or at once. */
export type Comfort = 'fade' | 'none';

export interface Offer { readonly controls: readonly SpatialControl[]; readonly caption: string }

export interface VisitOptions {
  readonly title: string;
  readonly comfort: Comfort;
  /** Null where the headset knows the floor. */
  readonly seat: Seat | null;
  /** What the page wants on the panel right now. */
  readonly offer: () => Offer;
  readonly leave: () => void;
}

/** One stay in the headset: everything that is there only for so long, and what happens in each picture. */
export class Visit {
  private readonly life = new AbortController();
  private readonly view: Viewpoint;
  private readonly around = new Surroundings();
  private readonly handles = new Handles();
  private readonly panel: Panel;
  private readonly controllers: Controllers;
  private paused = false;
  private last: number | null = null;
  /** The person was put somewhere else since the hands were read. */
  private jumped = false;

  constructor(private readonly host: ImmersiveHost, session: XRSession, private readonly options: VisitOptions) {
    const { signal } = this.life;
    this.view = new Viewpoint(options.seat);
    this.panel = new Panel(options.title, host.renderer.capabilities.getMaxAnisotropy());
    this.controllers = new Controllers(session, {
      host, view: this.view, panel: this.panel, free: this.free,
      press: (id) => { this.controls.find(control => control.id === id && !control.disabled)?.press(); this.refresh(); },
      jump: (act) => { if (options.comfort === 'fade') this.around.darken(act); else { act(); this.jumped = true; } },
    }, signal);
    this.view.rig.add(this.panel.root);
    host.scene.add(this.view.rig, this.around.root, this.handles.group, this.controllers.root);
    // While a menu of the headset lies over the room, or the room is hidden, nobody's hands are in it.
    session.addEventListener('visibilitychange', () => {
      this.last = null;
      if (session.visibilityState !== 'visible') this.controllers.cancel();
    }, { signal });
    host.renderer.xr.getReferenceSpace()?.addEventListener('reset', () => {
      // The headset measures everything from another spot now, so nothing that was held has a place any more.
      this.controllers.cancel();
      this.recenter();
    }, { signal });
  }

  /** Puts the person in front of her, and the panel beside them. */
  readonly recenter = (): void => { this.view.recenter(); };

  /** One picture for both eyes. */
  draw(now: number, frame: XRFrame): void {
    const { host, view, controllers, around } = this;
    const space = host.renderer.xr.getReferenceSpace();
    const pose = space && frame.getViewerPose(space);
    const elapsed = this.last === null ? 0 : Math.max(0, now - this.last) / 1000;
    this.last = now;
    if (!space) return;
    if (!pose) {
      controllers.track(frame, space, elapsed, false);
      // Nobody has seen anything meanwhile.
      this.last = null;
      return;
    }
    const standing = host.standing();
    const placed = view.follow(pose.transform, standing, this.free);
    const moved = around.advance(elapsed);
    if (placed) this.panel.placeBeside(view.head, view.heading);
    controllers.track(frame, space, elapsed, placed || moved || this.jumped);
    this.jumped = false;
    controllers.act(elapsed);
    around.follow(view.eye, standing.at, host.floored());
    this.refresh();
    host.advance(this.paused ? 0 : elapsed, view.eye);
    this.showHandles();
    host.draw(view.camera);
  }

  /** Whatever was held is taken back before anything else goes. */
  dispose(): void {
    this.life.abort();
    this.controllers.dispose();
    if (this.paused) this.host.pause(false);
    this.view.rig.removeFromParent();
    this.around.dispose();
    this.handles.dispose();
    this.panel.dispose();
  }

  private readonly free: Free = (x, z) => {
    const room = this.host.room();
    const { at } = this.host.standing();
    return Math.hypot(x - at.x, z - at.z) >= ELBOWS * 2 && (!room || new Floor(room.scene.size, obstaclesIn(room, TALL), ELBOWS).clear([x, z]));
  };

  /** What the page offers, and what the person can always do. The ids of the page can be anything but these. */
  private get controls(): readonly SpatialControl[] { return [...this.options.offer().controls, ...this.always]; }

  private get always(): readonly SpatialControl[] {
    const { host, options: { seat, leave }, view, paused, controllers } = this;
    return [
      { id: '@recenter', label: 'Recenter', press: this.recenter },
      { id: '@pause', label: 'Pause', on: paused, press: () => { this.paused = !paused; host.pause(!paused); } },
      { id: '@exit', label: 'Exit', press: leave },
      ...(host.grabbing() ? [{ id: '@cancel', label: 'Cancel', disabled: !controllers.holding, press: () => { controllers.cancel('grab'); } }] : []),
      ...(seat ? [
        { id: '@higher', label: 'Higher', press: () => { view.raise(1); this.jumped = true; } },
        { id: '@lower', label: 'Lower', press: () => { view.raise(-1); this.jumped = true; } },
      ] : []),
    ];
  }

  private refresh(): void {
    const { controls, caption } = this.options.offer();
    this.panel.show(controls, this.always, caption);
    this.panel.update(this.controllers.hovered, this.controllers.pressed, this.controllers.movesPanel);
  }

  private showHandles(): void {
    const { host, handles, view: { camera }, controllers } = this;
    const all = host.grabbing()?.handles() ?? [];
    handles.group.visible = all.length > 0;
    if (all.length === 0) return;
    const { held, pointed } = controllers;
    const of = new Map(all.map(handle => [handle.effector, handle]));
    handles.update(camera, HANDLE_PIXELS / (camera.projectionMatrix.elements[5]! * HANDLE), effector => of.get(effector)?.at ?? null, effector => ({
      hovered: pointed.has(effector), held: held.has(effector), pinned: of.get(effector)!.pinned, focused: false,
    }));
  }
}
