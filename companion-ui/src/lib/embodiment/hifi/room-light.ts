import {
  AddEquation, CubeCamera, CubeUVReflectionMapping, CustomBlending, DataUtils, HalfFloatType, LinearFilter, OneMinusSrcAlphaFactor, PMREMGenerator,
  SrcAlphaFactor, Vector3, WebGLCoordinateSystem, WebGLCubeRenderTarget, WebGLRenderTarget,
  type PerspectiveCamera, type Scene, type Texture, type WebGLRenderer,
} from 'three';
import { screenSheet } from '../backdrop.js';

/**
 * The light of the place she stands in. A camera at her height looks around once, one side per frame, and
 * the card blurs that picture for every roughness. The new light then fades in over the one before.
 */

/** What is looked at, and how bright it shall be on the whole. */
export interface Surroundings {
  /** Draws the place as it will be. `view` is called inside, while all of it stands there whole. */
  readonly show: (view: (scene: Scene) => void) => void;
  readonly eye: Vector3;
  /** Mean radiance the hand-made light has here. The room gives the colours and directions, this the exposure. */
  readonly level: number;
}

const SIDE = 256;
/** Where the blurred pictures of 16 by 16 lie, six of them. */
const SMALL = { y: 4 * (SIDE - 16), width: 48, height: 32 } as const;
const SIDES = 6;

/** Mean brightness of half-float pixels. Alpha does not count. */
export function meanLight(pixels: ArrayLike<number>): number {
  let sum = 0;
  for (let at = 0; at + 3 < pixels.length; at += 4) {
    sum += 0.2126 * DataUtils.fromHalfFloat(pixels[at]!) + 0.7152 * DataUtils.fromHalfFloat(pixels[at + 1]!) + 0.0722 * DataUtils.fromHalfFloat(pixels[at + 2]!);
  }
  return sum / Math.max(1, pixels.length / 4);
}

/** How much the picture of the room has to be turned up or down. A black room stays dark instead of becoming noise. */
export function gainFor(level: number, mean: number): number {
  return Number.isFinite(mean) ? Math.min(8, level / Math.max(mean, 0.004)) : 1;
}

export class RoomLight {
  private readonly cube = new WebGLCubeRenderTarget(SIDE, { type: HalfFloatType, generateMipmaps: false, minFilter: LinearFilter });
  private readonly cameras = new CubeCamera(0.05, 60, this.cube);
  private readonly generator: PMREMGenerator;
  /** Made by the generator for the first room and used again for all others. */
  private next: WebGLRenderTarget | null = null;
  private readonly shown: WebGLRenderTarget;
  private readonly fade = screenSheet({ room: { value: null }, gain: { value: 1 }, share: { value: 1 } }, /* glsl */`
uniform sampler2D room;
uniform float gain;
uniform float share;
varying vec2 vAt;
void main() {
  // A lamp that is looked at must not turn into fireflies.
  vec3 light = min( texture2D( room, vAt ).rgb * gain, vec3( 60.0 ) );
  // Somebody who is in a room gets used to the colour of its lamps, and a camera is set to it.
  gl_FragColor = vec4( mix( vec3( dot( light, vec3( 0.2126, 0.7152, 0.0722 ) ) ), light, 0.68 ), share );
}`);
  private wanted: Surroundings | null = null;
  /** The next side to look at; after the last one the picture is blurred and measured. */
  private step = 0;
  /** Counts the rooms, so that a measure that comes late is not taken for the newest one. */
  private serial = 0;
  private gain: number | null = null;
  /** Seconds until the new light is all there. */
  private left = 0;

  constructor(private readonly renderer: WebGLRenderer) {
    this.generator = new PMREMGenerator(renderer);
    this.cameras.coordinateSystem = WebGLCoordinateSystem;
    this.cameras.updateCoordinateSystem();
    this.shown = new WebGLRenderTarget(3 * SIDE, 4 * SIDE, { type: HalfFloatType, minFilter: LinearFilter, magFilter: LinearFilter, generateMipmaps: false, depthBuffer: false });
    this.shown.texture.mapping = CubeUVReflectionMapping;
    this.shown.texture.name = 'light of the room';
    Object.assign(this.fade.material, { transparent: true, blending: CustomBlending, blendEquation: AddEquation, blendSrc: SrcAlphaFactor, blendDst: OneMinusSrcAlphaFactor, toneMapped: false });
  }

  get texture(): Texture { return this.shown.texture; }

  /** Another place or another light. What is under way for the one before is dropped. */
  look(room: Surroundings): void {
    this.wanted = room;
    this.step = 0;
    this.serial += 1;
    this.gain = null;
    this.left = 0;
  }

  /** One small piece of the work. True while her light changes. */
  advance(dt: number, fade: number): boolean {
    const { wanted } = this;
    if (!wanted) return false;
    if (this.step < SIDES) { this.side(wanted, this.step); this.step += 1; return true; }
    if (this.step === SIDES) { this.blur(); this.step += 1; void this.measure(wanted); return true; }
    if (this.gain === null) return true;
    if (this.step === SIDES + 1) { this.left = fade; this.step += 1; }
    this.blend(this.left <= dt ? 1 : dt / this.left);
    this.left -= dt;
    if (this.left <= 0) this.wanted = null;
    return true;
  }

  /** All of it, before anybody sees her. */
  async ready(): Promise<void> {
    const { wanted } = this;
    if (!wanted) return;
    for (let side = this.step; side < SIDES; side += 1) this.side(wanted, side);
    this.step = SIDES + 1;
    this.blur();
    const { serial } = this;
    await this.measure(wanted);
    if (serial !== this.serial) return;
    this.blend(1);
    this.wanted = null;
  }

  dispose(): void {
    this.serial += 1;
    this.wanted = null;
    this.cube.dispose();
    this.next?.dispose();
    this.shown.dispose();
    this.generator.dispose();
    this.fade.geometry.dispose();
    this.fade.material.dispose();
  }

  private side({ show, eye }: Surroundings, side: number): void {
    const { renderer, cameras, cube } = this;
    cameras.position.copy(eye);
    cameras.updateMatrixWorld(true);
    this.aside(() => {
      renderer.setRenderTarget(cube, side);
      renderer.clear();
      show((scene) => { renderer.render(scene, cameras.children[side] as PerspectiveCamera); });
    });
  }

  private blur(): void {
    this.aside(() => { this.next = this.generator.fromCubemap(this.cube.texture, this.next); });
  }

  private blend(share: number): void {
    const { renderer, fade, shown, cameras } = this;
    Object.assign(fade.material.uniforms, { room: { value: this.next!.texture }, gain: { value: this.gain ?? 1 }, share: { value: share } });
    this.aside(() => {
      const { autoClear } = renderer;
      renderer.autoClear = false;
      renderer.setRenderTarget(shown);
      renderer.render(fade, cameras.children[0] as PerspectiveCamera);
      renderer.autoClear = autoClear;
    });
  }

  /** The card answers when it has time; nobody waits for it. */
  private async measure({ level }: Surroundings): Promise<void> {
    const { serial } = this;
    const pixels = new Uint16Array(SMALL.width * SMALL.height * 4);
    let mean = NaN;
    try {
      await this.renderer.readRenderTargetPixelsAsync(this.next!, 0, SMALL.y, SMALL.width, SMALL.height, pixels);
      mean = meanLight(pixels);
    } catch { /* The card is gone. The picture is made again when it comes back. */ }
    if (serial === this.serial) this.gain = gainFor(level, mean);
  }

  private aside(draw: () => void): void {
    const { renderer } = this;
    const before = renderer.getRenderTarget();
    const { enabled } = renderer.xr;
    renderer.xr.enabled = false;
    try { draw(); } finally {
      renderer.setRenderTarget(before);
      renderer.xr.enabled = enabled;
    }
  }
}
