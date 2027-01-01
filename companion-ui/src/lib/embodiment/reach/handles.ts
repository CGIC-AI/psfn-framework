import { CanvasTexture, Group, Sprite, SpriteMaterial, SRGBColorSpace, Vector3, type PerspectiveCamera } from 'three';
import { EFFECTORS, type Effector } from './effectors.js';

/** How wide a handle looks and how wide it can be hit, in CSS pixels. */
const WIDE = 24;
const HIT = 48;
/** How much larger one gets under the mouse, and while it is held. */
const GROWS = { hovered: 1.25, held: 1.4 } as const;
const PIXELS = 96;

/** A ring is free, a diamond is pinned: nobody has to tell colours apart. Light with a dark rim, it shows in any room. */
function draw(shape: 'ring' | 'diamond' | 'focus'): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = PIXELS;
  const context = canvas.getContext('2d');
  if (context) {
    const middle = PIXELS / 2;
    context.translate(middle, middle);
    context.beginPath();
    if (shape === 'diamond') {
      context.rotate(Math.PI / 4);
      context.roundRect(-middle * 0.5, -middle * 0.5, middle, middle, middle * 0.16);
    } else context.arc(0, 0, middle * (shape === 'focus' ? 0.84 : 0.66), 0, Math.PI * 2);
    if (shape !== 'focus') { context.fillStyle = shape === 'ring' ? 'rgba(150, 128, 235, 0.35)' : 'rgb(150, 128, 235)'; context.fill(); }
    for (const [width, color] of [[0.46, 'rgba(24, 20, 44, 0.8)'], [0.18, '#ffffff']] as const) {
      context.lineWidth = middle * width * (shape === 'focus' ? 0.7 : 1);
      context.strokeStyle = color;
      context.stroke();
    }
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

/** What one handle looks like for the next picture. */
export interface HandleLook { readonly hovered: boolean; readonly held: boolean; readonly pinned: boolean; readonly focused: boolean }

/** The six places where she can be taken, drawn over her without light or shade. */
export class Handles {
  readonly group = new Group();
  private readonly textures = { ring: draw('ring'), diamond: draw('diamond'), focus: draw('focus') };
  private readonly sprites = EFFECTORS.map(effector => ({ effector, sprite: this.sprite(this.textures.ring, 1001) }));
  private readonly focus = this.sprite(this.textures.focus, 1000);
  private readonly spot = new Vector3();

  constructor() { this.group.visible = false; }

  /** `height` is that of the canvas in CSS pixels. Handles without a place are not shown. */
  update(camera: PerspectiveCamera, height: number, place: (effector: Effector) => Vector3 | null, look: (effector: Effector) => HandleLook): void {
    const size = 2 * WIDE / (camera.projectionMatrix.elements[5]! * Math.max(1, height));
    this.focus.visible = false;
    for (const { effector, sprite } of this.sprites) {
      const at = place(effector);
      sprite.visible = at !== null;
      if (!at) continue;
      const { hovered, held, pinned, focused } = look(effector);
      sprite.position.copy(at);
      sprite.material.map = pinned ? this.textures.diamond : this.textures.ring;
      sprite.scale.setScalar(size * (held ? GROWS.held : hovered ? GROWS.hovered : 1));
      if (focused) {
        this.focus.visible = true;
        this.focus.position.copy(at);
        this.focus.scale.setScalar(sprite.scale.x * 1.6);
      }
    }
  }

  /** The handle under a point of the canvas, which has its zero in the upper left corner. All in CSS pixels. */
  pick(x: number, y: number, width: number, height: number, camera: PerspectiveCamera): Effector | null {
    let [nearest, found]: [number, Effector | null] = [HIT / 2, null];
    for (const { effector, sprite } of this.sprites) {
      if (!sprite.visible) continue;
      const { x: across, y: up, z } = this.spot.copy(sprite.position).project(camera);
      const away = Math.hypot((across + 1) / 2 * width - x, (1 - up) / 2 * height - y);
      if (z < 1 && away <= nearest) { nearest = away; found = effector; }
    }
    return found;
  }

  dispose(): void {
    this.group.removeFromParent();
    for (const sprite of [this.focus, ...this.sprites.map(one => one.sprite)]) sprite.material.dispose();
    for (const texture of Object.values(this.textures)) texture.dispose();
  }

  private sprite(map: CanvasTexture, order: number): Sprite {
    const sprite = new Sprite(new SpriteMaterial({ map, depthTest: false, depthWrite: false, sizeAttenuation: false, toneMapped: false }));
    sprite.renderOrder = order;
    this.group.add(sprite);
    return sprite;
  }
}
