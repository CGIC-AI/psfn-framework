import { CanvasTexture, Group, Mesh, MeshBasicMaterial, PlaneGeometry, Ray, SRGBColorSpace, Vector3 } from 'three';
import type { SpatialControl, SpatialRail } from '../editing/types.js';
import { along, CAPTION_LINES, DENSITY, inside, isRail, lastLines, layOut, RAIL_END, shorten, TEXT, WIDE, type Box, type Button, type PanelItem, type Layout } from './panel-layout.js';

const FONT = `600 ${TEXT}px system-ui, sans-serif`;
const ROUND = 22;
const COLORS = {
  back: 'rgb(22, 20, 34)', edge: 'rgb(126, 116, 170)', title: 'rgb(44, 39, 68)', button: 'rgb(58, 52, 88)', on: 'rgb(112, 88, 204)',
  text: 'rgb(255, 255, 255)', dim: 'rgb(168, 163, 190)',
} as const;
/** Beside the way the person looks, in metres: to the right, down from their eyes, and ahead. */
const PLACE = [0.62, -0.28, -0.85] as const;
/** Nobody looks through a panel. It is drawn over the handles, which lie over everything else. */
const ORDER = 1100;
const UP = new Vector3(0, 1, 0);

type Board = (box: Box, fill: string, edge?: string, width?: number) => void;

export interface PanelHit {
  readonly button: Button | null;
  readonly title: boolean;
  readonly distance: number;
  /** How far to the right it is, in points of the picture. */
  readonly across: number;
}

/** A board with buttons that stands in the room. What is on it is drawn on a picture, because a headset shows nothing of the page. */
export class Panel {
  readonly root = new Group();
  private readonly canvas = document.createElement('canvas');
  private readonly texture = new CanvasTexture(this.canvas);
  private readonly material = new MeshBasicMaterial({ map: this.texture, transparent: true, toneMapped: false });
  private readonly sheet = new Mesh(new PlaneGeometry(1, 1), this.material);
  private layout: Layout = layOut([], []);
  private caption = '';
  /** What is drawn, as text, so that the picture is only made anew when it would look different. */
  private drawn = '';

  constructor(private readonly title: string, sharpest: number) {
    this.texture.colorSpace = SRGBColorSpace;
    this.texture.anisotropy = sharpest;
    this.sheet.renderOrder = ORDER;
    this.root.add(this.sheet);
  }

  show(offered: readonly PanelItem[], always: readonly SpatialControl[], caption: string): void {
    this.layout = layOut(offered, always);
    this.caption = caption;
    this.sheet.scale.set(WIDE / DENSITY, this.layout.high / DENSITY, 1);
  }

  /** Puts it beside the way the person looks. `rig` is what it stands in, and `eye` and `heading` are within that. */
  placeBeside(eye: Vector3, heading: number): void {
    this.root.position.set(...PLACE).applyAxisAngle(UP, heading).add(eye);
    this.face(eye);
  }

  /** Turns it to the person, never to a side like a picture that hangs crooked. */
  face({ x, y, z }: Vector3): void {
    const { position, rotation } = this.root;
    const [right, up, back] = [x - position.x, y - position.y, z - position.z];
    rotation.set(-Math.atan2(up, Math.hypot(right, back)), Math.atan2(right, back), 0, 'YXZ');
  }

  /** What a ray in the room points at. Null when it passes by, or comes from behind. */
  hit(ray: Ray): PanelHit | null {
    this.sheet.updateWorldMatrix(true, false);
    const { origin, direction } = new Ray().copy(ray).applyMatrix4(this.sheet.matrixWorld.clone().invert());
    if (origin.z <= 0 || direction.z >= 0) return null;
    const at = origin.clone().addScaledVector(direction, -origin.z / direction.z);
    if (Math.abs(at.x) > 0.5 || Math.abs(at.y) > 0.5) return null;
    const spot = [(at.x + 0.5) * WIDE, (0.5 - at.y) * this.layout.high] as const;
    return {
      button: this.layout.buttons.find(({ box }) => inside(box, spot)) ?? null,
      title: inside(this.layout.title, spot), across: spot[0],
      distance: at.applyMatrix4(this.sheet.matrixWorld).distanceTo(ray.origin),
    };
  }

  /** How far along a rail this is, 0 to 1. Null when there is no such rail any more. */
  share(id: string, { across }: PanelHit): number | null {
    const rail = this.layout.buttons.find(({ control }) => control.id === id && isRail(control));
    return rail ? along(rail.box, across) : null;
  }

  /** `hovered` and `pressed` are ids of buttons, and `held` is true while somebody moves the panel. */
  update(hovered: ReadonlySet<string>, pressed: ReadonlySet<string>, held: boolean): void {
    const now = JSON.stringify([this.caption, held, this.layout.buttons.map(({ control }) => [...looks(control), hovered.has(control.id), pressed.has(control.id)])]);
    if (now === this.drawn) return;
    this.drawn = now;
    this.draw(hovered, pressed, held);
  }

  dispose(): void {
    this.root.removeFromParent();
    this.sheet.geometry.dispose();
    this.material.dispose();
    this.texture.dispose();
  }

  private draw(hovered: ReadonlySet<string>, pressed: ReadonlySet<string>, held: boolean): void {
    const { canvas, layout: { high, title, buttons, caption } } = this;
    if (canvas.width !== WIDE || canvas.height !== Math.ceil(high)) {
      canvas.width = WIDE;
      canvas.height = Math.ceil(high);
      // A picture of another size needs another place on the graphics card.
      this.texture.dispose();
    }
    const context = canvas.getContext('2d');
    if (!context) return;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.font = FONT;
    context.textBaseline = 'middle';
    const board: Board = (box, fill, edge, width = 3) => {
      context.beginPath();
      context.roundRect(box.x, box.y, box.wide, box.high, ROUND);
      context.fillStyle = fill;
      context.fill();
      if (!edge) return;
      context.lineWidth = width;
      context.strokeStyle = edge;
      context.stroke();
    };
    const measure = (piece: string): number => context.measureText(piece).width;
    board({ x: 4, y: 4, wide: WIDE - 8, high: canvas.height - 8 }, COLORS.back, COLORS.edge, 4);
    board(title, held ? COLORS.on : COLORS.title);
    context.fillStyle = COLORS.text;
    context.textAlign = 'left';
    context.fillText(shorten(this.title, title.wide - 160, measure), title.x + 28, title.y + title.high / 2);
    // Three bars say that the panel can be taken here.
    for (const bar of [-16, 0, 16]) context.fillRect(title.x + title.wide - 92, title.y + title.high / 2 + bar - 3, 60, 6);
    for (const { control, box } of buttons) {
      const under = { hovered: hovered.has(control.id), pressed: pressed.has(control.id) };
      if (isRail(control)) rail(context, control, box, under, board, measure); else button(context, control, box, under, board, measure);
    }
    context.textAlign = 'left';
    context.fillStyle = COLORS.text;
    lastLines(this.caption, caption.wide, CAPTION_LINES, measure).forEach((line, at) => {
      context.fillText(shorten(line, caption.wide, measure), caption.x, caption.y + (at + 0.5) * caption.high / CAPTION_LINES);
    });
    this.texture.needsUpdate = true;
  }
}

/** What is on has a tick, and what cannot be pressed a broken outline: nobody has to tell colours apart. */
function button(
  context: CanvasRenderingContext2D, { label, on, disabled }: SpatialControl, box: Box,
  under: { readonly hovered: boolean; readonly pressed: boolean }, board: Board, measure: (piece: string) => number,
): void {
  const hovered = under.hovered && !disabled;
  context.setLineDash(disabled ? [14, 12] : []);
  board(box, disabled ? COLORS.back : under.pressed ? COLORS.edge : on ? COLORS.on : COLORS.button, hovered ? COLORS.text : COLORS.edge, hovered ? 8 : 3);
  context.setLineDash([]);
  context.fillStyle = disabled ? COLORS.dim : COLORS.text;
  context.textAlign = 'center';
  const tick = on ? 54 : 0;
  const text = shorten(label, box.wide - 40 - tick, measure);
  const middle = [box.x + (box.wide + tick) / 2, box.y + box.high / 2] as const;
  context.fillText(text, ...middle);
  if (!on) return;
  const left = middle[0] - measure(text) / 2 - 50;
  context.beginPath();
  context.moveTo(left, middle[1]);
  context.lineTo(left + 12, middle[1] + 13);
  context.lineTo(left + 34, middle[1] - 15);
  context.lineWidth = 7;
  context.strokeStyle = context.fillStyle;
  context.stroke();
}

/** What is on a button or a rail, as far as it can be seen. */
const looks = (control: PanelItem): readonly unknown[] => (isRail(control)
  ? [control.id, control.label, Math.round(control.at * 500), control.disabled] : [control.id, control.label, control.on, control.disabled]);

/** A line with a knob, and its name above. */
function rail(
  context: CanvasRenderingContext2D, { label, at, disabled = false }: SpatialRail, box: Box,
  under: { readonly hovered: boolean; readonly pressed: boolean }, board: Board, measure: (piece: string) => number,
): void {
  const lit = (under.hovered || under.pressed) && !disabled;
  context.setLineDash(disabled ? [14, 12] : []);
  board(box, disabled ? COLORS.back : COLORS.title, lit ? COLORS.text : COLORS.edge, lit ? 8 : 3);
  context.setLineDash([]);
  context.fillStyle = disabled ? COLORS.dim : COLORS.text;
  context.textAlign = 'left';
  context.fillText(shorten(label, box.wide - 2 * RAIL_END, measure), box.x + RAIL_END, box.y + 36);
  const [left, high] = [box.x + RAIL_END, box.y + 76];
  context.fillRect(left, high - 3, box.wide - 2 * RAIL_END, 6);
  context.beginPath();
  context.arc(left + Math.min(1, Math.max(0, at)) * (box.wide - 2 * RAIL_END), high, under.pressed ? 20 : 15, 0, 2 * Math.PI);
  context.fill();
}
