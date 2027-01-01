import { BackSide, BufferAttribute, Color, Group, Mesh, MeshBasicMaterial, RingGeometry, SphereGeometry, Vector3, type BufferGeometry } from 'three';
import { clamp, smoothstep } from '../ease.js';

/** How far away the sky is, and how wide the floor is that is laid out where there is none. Both in metres. */
const SKY = 30;
const GROUND = 7;
const COLORS = { top: '#0d0e1a', level: '#4a4763', bottom: '#1d1b2b', floor: '#5b5570' } as const;
/** Seconds until it is dark around the person, and until it is light again. */
const DARKENS = 0.1;
const BRIGHTENS = 0.18;
/** After the panel and the rays. */
const LAST = 2000;

/** What is around the person apart from her room: a sky at dusk, a floor where there is none, and the dark between two places. */
export class Surroundings {
  readonly root = new Group();
  private readonly sky = new Mesh(shaded(new SphereGeometry(SKY, 48, 32), ({ y }) => {
    const high = y / SKY;
    return [new Color(COLORS.level).lerp(new Color(high > 0 ? COLORS.top : COLORS.bottom), Math.sqrt(Math.abs(high))), 1];
  }), new MeshBasicMaterial({ vertexColors: true, side: BackSide, depthWrite: false, toneMapped: false, dithering: true }));
  private readonly floor = new Mesh(shaded(new RingGeometry(0.001, GROUND, 64, 12), ({ x, y }) => [new Color(COLORS.floor), smoothstep(1 - Math.hypot(x, y) / GROUND)]),
    new MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, toneMapped: false, dithering: true }));
  private readonly dark = new Mesh(new SphereGeometry(0.15, 16, 12), new MeshBasicMaterial({ color: '#000000', side: BackSide, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
  /** Somebody is on their way: how long already, and what happens when it is dark. */
  private change: { time: number; act: (() => void) | null } | null = null;

  constructor() {
    this.sky.renderOrder = -2;
    this.floor.renderOrder = -1;
    this.floor.rotation.x = -Math.PI / 2;
    this.dark.renderOrder = LAST;
    for (const mesh of [this.sky, this.floor, this.dark]) mesh.frustumCulled = false;
    this.dark.visible = false;
    this.root.add(this.sky, this.floor, this.dark);
  }

  /** Does something that would make the person dizzy to see, in the dark. */
  darken(act: () => void): void { if (!this.change) this.change = { time: 0, act }; }

  /** True when what had to wait for the dark was just done. */
  advance(dt: number): boolean {
    const { change } = this;
    if (!change) return false;
    change.time += dt;
    const acts = change.time >= DARKENS && change.act !== null;
    if (acts) {
      change.act!();
      change.act = null;
      // A picture that took long shall not take the way back to the light with it.
      change.time = DARKENS;
    }
    const share = change.time < DARKENS ? change.time / DARKENS : 1 - (change.time - DARKENS) / BRIGHTENS;
    this.dark.material.opacity = clamp(share, 0, 1);
    this.dark.visible = share > 0;
    if (share <= 0) this.change = null;
    return acts;
  }

  follow(eye: Vector3, standing: Vector3, floored: boolean): void {
    this.sky.position.copy(eye);
    this.dark.position.copy(eye);
    this.floor.visible = !floored;
    this.floor.position.copy(standing);
  }

  dispose(): void {
    this.root.removeFromParent();
    for (const { geometry, material } of [this.sky, this.floor, this.dark]) { geometry.dispose(); material.dispose(); }
  }
}

/** Gives every corner of a shape a colour and how much of it there is. */
function shaded<Shape extends BufferGeometry>(shape: Shape, tone: (at: Vector3) => readonly [Color, number]): Shape {
  const places = shape.getAttribute('position');
  const colors = new Float32Array(places.count * 4);
  for (let corner = 0; corner < places.count; corner += 1) {
    const [color, share] = tone(new Vector3().fromBufferAttribute(places, corner));
    colors.set([color.r, color.g, color.b, share], corner * 4);
  }
  shape.setAttribute('color', new BufferAttribute(colors, 4));
  return shape;
}
