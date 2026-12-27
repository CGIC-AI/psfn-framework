import { Euler, Matrix4, PerspectiveCamera, Plane, Quaternion, Vector3, type Ray } from 'three';
import { clamp, smoothstep } from './ease.js';
import type { Figure } from './framing.js';
import type { FloorFrame } from './native-camera.js';
import type { RoomMode } from './room-modes.js';
import { PhotoFrame } from './photo-frame.js';
import type { Stride } from './walk.js';

const up = new Vector3(0, 1, 0);
const across = new Vector3(1, 0, 0);
const screen = new Vector3(0, 0, 1);
const radians = Math.PI / 180;

/** Rear camera orientation, including the rotation of a landscape screen. */
export function phoneRotation(event: DeviceOrientationEvent, angle: number): Quaternion | null {
  const { alpha, beta, gamma } = event;
  if (beta === null || gamma === null || ![alpha ?? 0, beta, gamma, angle].every(Number.isFinite)) return null;
  return new Quaternion().setFromEuler(new Euler(beta * radians, (alpha ?? 0) * radians, -gamma * radians, 'YXZ'))
    .multiply(new Quaternion().setFromAxisAngle(across, -Math.PI / 2))
    .multiply(new Quaternion().setFromAxisAngle(screen, -angle * radians));
}

/**
 * Keep the figure, lights and contact shadows together by transforming the
 * camera into her frame. Native AR uses a measured world transform. Only the
 * browser preview approximates a plane below a hand-held phone.
 */
export class RoomView {
  readonly camera = new PerspectiveCamera(64, 1, 0.04, 50);
  readonly photo?: PhotoFrame;
  /** A separate view keeps the room fixed when she is dragged, resized or turned. */
  readonly backdrop?: PhotoFrame;
  private readonly floor: Plane;
  private readonly origin: Vector3;
  private readonly at = new Vector3();
  private readonly target = new Vector3();
  private readonly height: number;
  private readonly rotation = new Quaternion();
  private reference: Quaternion | null = null;
  private yaw = 0;
  private facing = 0;
  private steps = 0;
  private travelled = 0;
  private distance = 0;

  private readonly eye = new Vector3();
  private readonly anchor = new Vector3();
  private readonly transform = new Matrix4();
  private orientation = 0;
  private placement?: number;
  frameId?: number;

  constructor(figure: Figure, aspect: number, mode: RoomMode = 'live', readonly measured = false) {
    this.height = figure.crown - figure.floor;
    this.origin = new Vector3(figure.x, figure.floor, figure.z);
    this.floor = new Plane(up, -figure.floor);
    if (!measured && mode !== 'live') this.photo = new PhotoFrame(this.camera, figure, mode === 'selfie');
    if (mode === 'scene') this.backdrop = new PhotoFrame(this.camera.clone(), figure, false);
    this.resize(aspect);
  }

  resize(aspect: number): void {
    const rotated = (this.camera.aspect > 1) !== (aspect > 1);
    this.camera.aspect = aspect || 1;
    if (this.measured) return;
    if (this.backdrop) {
      this.backdrop.camera.aspect = this.camera.aspect;
      this.backdrop.resize();
    }
    if (this.photo) return this.photo.resize();
    this.camera.fov = 2 * Math.atan(Math.tan(32 * radians) / Math.max(1, aspect)) / radians;
    this.camera.updateProjectionMatrix();
    if (rotated || this.at.lengthSq() === 0) this.center();
  }

  /** Place the model's resting soles at the measured point, one model metre per world metre.
   * A fresh tap changes the walking destination. Refinements to the same anchor move both
   * ends of the walk together and never cause another step. */
  track(frame: FloorFrame | undefined): void {
    if (!this.measured) return;
    this.frameId = frame?.id;
    if (!frame) return;
    this.transform.fromArray(frame.camera);
    this.eye.setFromMatrixPosition(this.transform);
    this.rotation.setFromRotationMatrix(this.transform).normalize();
    this.camera.projectionMatrix.fromArray(frame.projection);
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
    const spot = new Vector3().fromArray(frame.floor);
    if (this.placement === undefined) {
      this.at.copy(spot);
      this.target.copy(spot);
      this.distance = this.travelled = this.facing = 0;
      this.yaw = this.orientation = this.towardsPhone(spot);
    } else if (this.placement !== frame.placement) {
      this.orientation = this.towardsPhone(spot);
      this.at.y = spot.y;
      if (!this.walk(spot)) {
        this.at.copy(spot);
        this.target.copy(spot);
        this.distance = this.travelled = 0;
      }
    } else {
      const correction = spot.clone().sub(this.anchor);
      this.at.add(correction);
      this.target.add(correction);
    }
    this.anchor.copy(spot);
    this.placement = frame.placement;
    this.frame();
  }

  private towardsPhone(spot: Vector3): number {
    return Math.atan2(this.eye.x - spot.x, this.eye.z - spot.z);
  }

  center(): void {
    if (this.measured) {
      this.frameId = this.placement = undefined;
      return;
    }
    if (this.photo) return this.photo.reset();
    const half = this.camera.fov * radians / 2;
    this.at.set(0, 0, -this.height / (1.16 * Math.tan(half)));
    this.target.copy(this.at);
    this.distance = this.travelled = this.yaw = this.facing = 0;
    this.reference = null;
    this.rotation.setFromAxisAngle(across, -half * 0.45);
    this.frame();
  }

  follow(orientation: Quaternion): void {
    // Calibrate at the view the person chose when switching on tracking.
    this.reference ??= this.rotation.clone().multiply(orientation.clone().invert());
    this.rotation.copy(this.reference).multiply(orientation);
  }

  /** A button press stops a walk here. Further presses add up, even mid-turn. */
  turn(direction: -1 | 0 | 1): void {
    if (this.photo) return this.photo.turn(direction);
    if (this.measured && !direction) this.orientation = this.towardsPhone(this.at);
    if (this.distance > this.travelled) {
      this.target.copy(this.at);
      this.distance = this.travelled = 0;
      this.facing = this.yaw - (this.measured ? this.orientation : this.towardsPhone(this.at));
    }
    this.facing = direction ? this.facing + direction * Math.PI / 6 : 0;
  }

  /** A tap above the horizon cannot be a spot on the floor. */
  walkTo(ray: Ray): boolean {
    if (this.measured || this.photo) return false;
    const spot = ray.intersectPlane(this.floor, new Vector3());
    if (!spot) return false;
    spot.sub(this.origin).applyAxisAngle(up, this.yaw).add(this.at);
    const depth = spot.length();
    if (depth < 0.4 * this.height || depth > 5 * this.height) return false;
    return this.walk(spot);
  }

  private walk(spot: Vector3): boolean {
    const distance = this.at.distanceTo(spot);
    if (distance < this.height * 0.03) return false;
    this.facing = 0;
    this.distance = distance;
    this.steps = Math.ceil(distance / (this.height * 0.27));
    this.travelled = 0;
    this.target.copy(spot);
    return true;
  }

  /** Turn towards the destination, step at walking pace, then look back at the phone. */
  advance(elapsed: number, still: boolean): Stride | undefined {
    if (this.photo || (this.measured && this.frameId === undefined)) return;
    const dt = clamp(elapsed, 0, 0.1);
    const remaining = this.distance - this.travelled;
    const delta = this.target.clone().sub(this.at);
    const heading = remaining > 0 && !still ? Math.atan2(delta.x, delta.z) : (this.measured ? this.orientation : this.towardsPhone(this.target)) + this.facing;
    const turn = Math.atan2(Math.sin(heading - this.yaw), Math.cos(heading - this.yaw));
    this.yaw += still ? turn : clamp(turn, -dt * 5, dt * 5);
    let stride: Stride | undefined;
    if (remaining > 0 && (still || Math.abs(turn) < 0.3)) {
      const length = this.distance / this.steps;
      const next = still ? remaining : Math.min(remaining, dt * this.height * 0.61);
      this.at.lerp(this.target, next / remaining);
      this.travelled += next;
      if (next === remaining) this.travelled = this.distance;
      else stride = {
        steps: this.travelled / length,
        length,
        weight: smoothstep(Math.min(this.travelled, this.distance - this.travelled) / (length * 0.38)),
      };
    }
    this.frame();
    return stride;
  }

  private frame(): void {
    const { camera, at, yaw } = this;
    if (this.measured) camera.position.copy(this.eye).sub(at);
    else camera.position.set(-at.x, this.height * 0.91, -at.z);
    camera.position.applyAxisAngle(up, -yaw).add(this.origin);
    camera.quaternion.setFromAxisAngle(up, -yaw).multiply(this.rotation);
    camera.updateMatrixWorld();
  }
}
