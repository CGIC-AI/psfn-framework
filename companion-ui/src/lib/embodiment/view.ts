import { PerspectiveCamera, Spherical, Vector3 } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { approach, clamp, smoothstep } from './ease.js';
import { FIELD_OF_VIEW, Framing, PICTURE_SLOPE, type Figure, type StageInsets, type StageShot } from './framing.js';

const GLIDE_SECONDS = 0.7;
const FOLLOW_SECONDS = 0.4;
/** Metres her head moves by breathing and shifting her weight; the camera ignores that much. */
const SWAY = 0.06;
/** How near the edge of the picture a lifted hand may come, and how far the lens opens for it at most. */
const EDGE = 0.92;
const WIDEST = 0.5;
const DEGREE = Math.PI / 180;
/** Level with her, a little above at most, and never from under the floor. */
const POLAR = { min: 58 * DEGREE, max: 97 * DEGREE };
/** The camera stays so many metres above the floor, from however far away it looks. */
const ABOVE = 0.1;

/** Where the camera is, seen from the point it looks at. */
interface Place { theta: number; phi: number; radius: number; height: number }

/** The camera: frames her, lets the person look around her, and finds its way back. */
export class View {
  readonly camera = new PerspectiveCamera(FIELD_OF_VIEW, 1, 0.05, 40);
  private readonly controls: OrbitControls;
  private figure: Figure | null = null;
  private framing: Framing | null = null;
  private beforeKeyboard: { place: Place; framing: Framing; insets: StageInsets } | null = null;
  private shot: StageShot = 'bust';
  private insets: StageInsets = { top: 0, bottom: 0 };
  private glide: { from: Place; to: Place; time: number } | null = null;
  /** How far the camera has gone along with her head. */
  private readonly followed = new Vector3();

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enablePan = false;
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.09;
    this.controls.rotateSpeed = 0.7;
    this.controls.minPolarAngle = POLAR.min;
    this.controls.maxPolarAngle = POLAR.max;
    this.controls.addEventListener('start', this.takeOver);
    canvas.addEventListener('keydown', this.onKey);
  }

  set enabled(value: boolean) { this.controls.enabled = value; }

  /** False while a touch belongs to her and must not turn the view; pinching still zooms. */
  set turnable(value: boolean) { this.controls.enableRotate = value; }

  show(figure: Figure): void {
    this.figure = figure;
    this.reframe('jump home');
  }

  setShot(shot: StageShot, insets: StageInsets): void {
    if (this.beforeKeyboard) return;
    const changed = shot !== this.shot;
    if (!changed && insets.top === this.insets.top && insets.bottom === this.insets.bottom) return;
    this.shot = shot;
    this.insets = insets;
    this.reframe(changed ? 'glide home' : 'glide along');
  }

  /** How far away she stands from the camera, in metres. */
  get distance(): number { return this.camera.position.distanceTo(this.controls.target); }

  /** What the person sees of her once the camera has arrived, however it got there. */
  get visible(): StageShot {
    const { radius, height } = this.glide?.to ?? this.here();
    return this.framing?.shotAt(radius, height) ?? this.shot;
  }

  resize(aspect: number, keyboard?: 'above' | 'beside'): void {
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
    if (keyboard && this.figure && this.framing) {
      // Changes to the keyboard height and repeated viewport scrolls must never replace the original orbit.
      this.beforeKeyboard ??= { place: this.glide?.to ?? this.here(), framing: this.framing, insets: this.insets };
      this.insets = { top: 0.045, bottom: keyboard === 'above' ? 0.48 : 0.045 };
      this.camera.setViewOffset(aspect, 1, keyboard === 'beside' ? aspect * 0.19 : 0, 0, aspect, 1);
      this.reframe('jump home');
      return;
    }
    if (this.beforeKeyboard) {
      const { place, framing, insets } = this.beforeKeyboard;
      this.beforeKeyboard = null;
      this.camera.clearViewOffset();
      this.framing = framing;
      this.insets = insets;
      this.glide = null;
      this.put(place);
    }
    this.reframe('jump along');
  }

  reset(): void { this.reframe('glide home'); }

  /**
   * Moves the camera on; true while anything changes. `headMoved` is how far her head is from where it
   * rests, `hands` are the ones she lifts right now, or null while she makes no gesture.
   */
  advance(dt: number, headMoved: Vector3, hands: readonly Vector3[] | null): boolean {
    const { controls, glide, framing } = this;
    if (!framing) return false;
    const opened = this.makeRoom(dt, hands);
    const { radius, height } = this.here();
    const step = this.follow(dt, headMoved, radius);
    if (glide) {
      glide.time += dt;
      const share = smoothstep(glide.time / GLIDE_SECONDS);
      const { from, to } = glide;
      const mix = (key: keyof Place): number => from[key] + (to[key] - from[key]) * share;
      this.put({ theta: mix('theta'), phi: mix('phi'), radius: mix('radius'), height: mix('height') });
      if (share === 1) this.glide = null;
    } else {
      step.y += approach(height, framing.targetAt(radius), dt, 0.1) - height;
      controls.target.add(step);
      this.camera.position.add(step);
    }
    controls.maxPolarAngle = Math.min(POLAR.max, Math.acos(clamp(((this.figure?.floor ?? 0) + ABOVE - controls.target.y) / radius, -1, 1)));
    return controls.update() || glide !== null || opened;
  }

  dispose(): void {
    this.canvas.removeEventListener('keydown', this.onKey);
    this.controls.removeEventListener('start', this.takeOver);
    this.controls.dispose();
  }

  private readonly takeOver = (): void => { this.glide = null; };

  private readonly onKey = (event: KeyboardEvent): void => {
    const step = { ArrowLeft: [-15, 0, 1], ArrowRight: [15, 0, 1], ArrowUp: [0, -8, 1], ArrowDown: [0, 8, 1], '+': [0, 0, 0.8], '-': [0, 0, 1.25] }[event.key];
    if (!this.controls.enabled || !step || !this.framing || event.ctrlKey || event.metaKey || event.altKey) return;
    event.preventDefault();
    const [yaw = 0, polar = 0, zoom = 1] = step;
    const { theta, phi, radius } = this.glide?.to ?? this.here();
    this.glideTo(this.framing, theta + yaw * DEGREE, phi + polar * DEGREE, radius * zoom);
  };

  private reframe(how: 'jump home' | 'jump along' | 'glide home' | 'glide along'): void {
    if (!this.figure) return;
    const shot = this.beforeKeyboard ? 'face' : this.shot;
    const framing = new Framing(this.figure, this.camera.aspect, this.insets);
    const zoom = this.framing ? (this.glide?.to ?? this.here()).radius / this.framing.distance(shot) : 1;
    this.framing = framing;
    this.controls.minDistance = framing.nearest;
    this.controls.maxDistance = framing.farthest;
    if (how.endsWith('home')) this.glideTo(framing, 0, framing.polar(shot), framing.distance(shot));
    else {
      const { theta, phi } = this.glide?.to ?? this.here();
      this.glideTo(framing, theta, phi, framing.distance(shot) * zoom);
    }
    if (how.startsWith('jump') && this.glide) {
      this.put(this.glide.to);
      this.glide = null;
      this.controls.update();
    }
  }

  private glideTo(framing: Framing, theta: number, phi: number, distance: number): void {
    const radius = clamp(distance, framing.nearest, framing.farthest);
    const from = this.here();
    this.glide = {
      from,
      // The short way around.
      to: { theta: from.theta + Math.atan2(Math.sin(theta - from.theta), Math.cos(theta - from.theta)), phi: clamp(phi, POLAR.min, POLAR.max), radius, height: framing.targetAt(radius) },
      time: 0,
    };
  }

  /** Goes along when she bends or steps aside, late and gently as a cameraman would; returns this frame's part. */
  private follow(dt: number, headMoved: Vector3, radius: number): Vector3 {
    const { crown = 1, floor = 0 } = this.figure ?? {};
    // With the whole figure in the picture there is nothing to run after.
    const share = clamp((1.1 - radius * PICTURE_SLOPE / (crown - floor)) / 0.4, 0, 1) * Math.max(0, 1 - SWAY / headMoved.length());
    const step = headMoved.clone().multiplyScalar(share).sub(this.followed).multiplyScalar(1 - Math.exp(-dt / FOLLOW_SECONDS));
    this.followed.add(step);
    return step;
  }

  /** Opens the lens for a hand that would leave a close picture, and closes it once the gesture is over. */
  private makeRoom(dt: number, hands: readonly Vector3[] | null): boolean {
    const { camera } = this;
    const fits = (hand: Vector3): number => {
      const { x, y } = hand.clone().project(camera);
      return camera.zoom * EDGE / Math.max(Math.abs(x), Math.abs(y));
    };
    const wanted = hands ? Math.max(WIDEST, Math.min(camera.zoom, ...hands.map(fits))) : 1;
    if (Math.abs(wanted - camera.zoom) < 1e-3) return false;
    camera.zoom = approach(camera.zoom, wanted, dt, FOLLOW_SECONDS);
    camera.updateProjectionMatrix();
    return true;
  }

  private here(): Place {
    const { theta, phi, radius } = new Spherical().setFromVector3(this.camera.position.clone().sub(this.controls.target));
    return { theta, phi, radius, height: this.controls.target.y - this.followed.y };
  }

  private put({ theta, phi, radius, height }: Place): void {
    this.controls.target.set(this.figure?.x ?? 0, height, this.figure?.z ?? 0).add(this.followed);
    this.camera.position.copy(this.controls.target).add(new Vector3().setFromSphericalCoords(radius, phi, theta));
  }
}
