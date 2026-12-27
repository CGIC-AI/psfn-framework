import type { PerspectiveCamera } from 'three';
import { clamp } from './ease.js';
import { FIELD_OF_VIEW, PICTURE_SLOPE, type Figure, type StageShot } from './framing.js';

/**
 * Keep the lens level with her eyes. Moving the crop instead of orbiting the
 * camera lets you slide her next to someone without turning her away from them.
 */
export class PhotoFrame {
  private x = 0.5;
  private y = 0.5;
  private yaw = 0;
  private adjusted = false;
  /** Height visible at the plane of her face, in body heights. */
  private span = 1;
  private readonly height: number;

  constructor(readonly camera: PerspectiveCamera, private readonly figure: Figure, private readonly selfie: boolean) {
    this.height = figure.crown - figure.floor;
  }

  get distance(): number { return this.span * this.height / PICTURE_SLOPE; }

  get shot(): StageShot {
    const f = this.figure;
    const low = f.eyes - (1 - this.y) * this.span * this.height;
    return low > f.shoulders ? 'face' : low > f.hips ? 'bust' : low > f.knees ? 'half' : low > f.floor ? 'knees' : 'full';
  }

  reset(): void {
    this.yaw = 0;
    this.adjusted = false;
    this.resize();
  }

  /** A phone rotation may change the suggested crop, but never lose a hand-placed shot. */
  resize(): void {
    if (this.adjusted) return this.frame();
    const { crown, eyes, halfWidth } = this.figure;
    const hair = (crown - eyes) / this.height;
    this.span = this.selfie
      ? Math.max(0.37, hair * 2.8, 0.33 / this.camera.aspect)
      : Math.max(1.41, halfWidth * 2.5 / this.height / this.camera.aspect);
    this.x = this.selfie ? 0.72 : 0.5;
    this.y = this.selfie ? Math.max(0.4, hair / this.span + 0.1) : 0.49 - (0.5 - hair) / this.span;
    this.frame();
  }

  turn(direction: -1 | 0 | 1): void {
    this.yaw = direction ? this.yaw + direction * Math.PI / 6 : 0;
    this.frame();
  }

  swapSides(): void { this.adjusted = true; this.x = 1 - this.x; this.frame(); }

  /** Keep the point between two fingertips under them as the pinch opens. */
  move(dx: number, dy: number, scale = 1, atX = this.x, atY = this.y): void {
    this.adjusted = true;
    const span = clamp(this.span / scale, 0.23, 3);
    const zoom = this.span / span;
    this.span = span;
    this.x = clamp(atX + dx + (this.x - atX) * zoom, 0.07, 0.93);
    this.y = clamp(atY + dy + (this.y - atY) * zoom, 0.07, 0.93);
    this.frame();
  }

  private frame(): void {
    const { camera, figure, yaw, distance } = this;
    camera.position.set(figure.x - Math.sin(yaw) * distance, figure.eyes, figure.z + Math.cos(yaw) * distance);
    camera.rotation.set(0, -yaw, 0);
    camera.fov = FIELD_OF_VIEW;
    const width = camera.aspect;
    camera.setViewOffset(width, 1, (0.5 - this.x) * width, 0.5 - this.y, width, 1);
    camera.updateMatrixWorld();
  }

  bind(canvas: HTMLCanvasElement, signal: AbortSignal): void {
    canvas.dataset.photoFrame = '';
    signal.addEventListener('abort', () => { delete canvas.dataset.photoFrame; }, { once: true });
    const points = new Map<number, PointerEvent>();
    const grip = () => {
      const [a, b = a] = [...points.values()];
      return a && b ? {
        x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2,
        gap: Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY),
      } : null;
    };
    canvas.addEventListener('pointerdown', event => {
      if (event.button || points.size >= 2) return;
      canvas.setPointerCapture(event.pointerId);
      points.set(event.pointerId, event);
    }, { signal });
    canvas.addEventListener('pointermove', event => {
      if (!points.has(event.pointerId)) return;
      const before = grip();
      points.set(event.pointerId, event);
      const after = grip();
      const { width, height, left, top } = canvas.getBoundingClientRect();
      if (!before || !after || !width || !height) return;
      const scale = before.gap > 5 && after.gap > 5 ? after.gap / before.gap : 1;
      this.move((after.x - before.x) / width, (after.y - before.y) / height, scale,
        (before.x - left) / width, (before.y - top) / height);
    }, { signal });
    const release = (event: PointerEvent) => { points.delete(event.pointerId); };
    canvas.addEventListener('pointerup', release, { signal });
    canvas.addEventListener('pointercancel', release, { signal });
    canvas.addEventListener('lostpointercapture', release, { signal });
    canvas.addEventListener('wheel', event => {
      event.preventDefault();
      this.move(0, 0, Math.exp(-event.deltaY * 0.002));
    }, { signal, passive: false });
    canvas.addEventListener('keydown', event => {
      const step: Record<string, [number, number, number?]> = {
        ArrowLeft: [-0.04, 0], ArrowRight: [0.04, 0], ArrowUp: [0, -0.04], ArrowDown: [0, 0.04],
        '+': [0, 0, 1.1], '=': [0, 0, 1.1], '-': [0, 0, 1 / 1.1],
      };
      const change = step[event.key];
      if (!change || event.ctrlKey || event.altKey || event.metaKey) return;
      event.preventDefault();
      this.move(...change);
    }, { signal });
  }
}
