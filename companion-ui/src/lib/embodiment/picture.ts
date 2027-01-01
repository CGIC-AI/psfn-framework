import { HalfFloatType, Matrix4, Vector2, WebGLRenderTarget, type Object3D, type PerspectiveCamera, type Scene, type Vector3, type WebGLRenderer } from 'three';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { screenSheet, type Backdrop } from './backdrop.js';
import { smoothstep } from './ease.js';
import { PICTURE_SLOPE } from './framing.js';
import type { Hifi } from './hifi/index.js';

/** The opening of the lens, in metres: a portrait lens, not wide open. */
const APERTURE = 0.03;
/** Samples that make a soft disc out of a point, and about how many pixels wide it is where that happens. */
const TAPS = 48;
const DISC = 20;
/** Lines of the picture behind her: the softer it is, the fewer it needs. */
const LINES = [240, 340, 480, 680, 960, 1360] as const;
const CHANGE_SECONDS = 0.7;
const GLOW = { strength: 0.16, radius: 0.55, threshold: 1 } as const;

const target = (samples: number): WebGLRenderTarget => new WebGLRenderTarget(1, 1, { type: HalfFloatType, samples });

/** One finished picture of what is behind her. */
class Behind {
  readonly sharp = target(4);
  readonly soft = target(0);
  shown = this.soft;

  dispose(): void { this.sharp.dispose(); this.soft.dispose(); }
}

/**
 * How a picture is made: first what stands behind her, out of focus as a lens would show it, then she
 * over it, so that her hair keeps clean edges. On a strong device the brightest spots then glow a little.
 *
 * What is behind her is drawn again only when the camera or the light has moved. While she just stands
 * and talks it costs nothing.
 */
export class Picture {
  private behind = new Behind();
  /** The one before, while the new one fades in over it. */
  private leaving: Behind | null = null;
  private arrived = CHANGE_SECONDS;
  private stale = true;
  private shown = false;
  private readonly seen = new Matrix4();
  /** Only the `ultra` quality has this, and somebody to look at. */
  hifi: Hifi | null = null;
  root: Object3D | null = null;
  private readonly size = new Vector2();
  private readonly lens = screenSheet({ sharp: { value: null }, reach: { value: new Vector2() } }, /* glsl */`
uniform sampler2D sharp;
uniform vec2 reach;
varying vec2 vAt;
void main() {
  vec4 sum = vec4( 0.0 );
  for ( int index = 0; index < ${TAPS}; index ++ ) {
    float turn = float( index ) * 2.39996323;
    vec2 place = sqrt( ( float( index ) + 0.5 ) / ${TAPS}.0 ) * vec2( cos( turn ), sin( turn ) );
    vec3 light = texture2D( sharp, vAt + reach * place ).rgb;
    // Bright spots stay bright discs, as they do behind real glass.
    sum += vec4( light, 1.0 ) * ( 0.4 + dot( light, vec3( 0.333 ) ) );
  }
  gl_FragColor = vec4( sum.rgb / sum.a, 1.0 );
}`);
  private readonly wall = screenSheet({ now: { value: null }, before: { value: null }, share: { value: 1 } }, /* glsl */`
uniform sampler2D now;
uniform sampler2D before;
uniform float share;
varying vec2 vAt;
void main() {
  vec3 light = texture2D( now, vAt ).rgb;
  if ( share < 1.0 ) light = mix( texture2D( before, vAt ).rgb, light, share );
  gl_FragColor = vec4( light, 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  // Breaks up the steps of a slow gradient.
  gl_FragColor.rgb += ( fract( sin( dot( gl_FragCoord.xy, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 ) - 0.5 ) / 255.0;
}`);
  /** Only on a strong device: light brighter than white is kept until the end. */
  private readonly film: { readonly sheet: WebGLRenderTarget; readonly glow: UnrealBloomPass; readonly output: OutputPass } | null = null;

  constructor(private readonly renderer: WebGLRenderer, private readonly scene: Scene, private backdrop: Backdrop, rich: boolean) {
    scene.add(this.wall);
    if (!rich) return;
    this.film = { sheet: target(4), glow: new UnrealBloomPass(new Vector2(1, 1), GLOW.strength, GLOW.radius, GLOW.threshold), output: new OutputPass() };
    this.film.output.renderToScreen = true;
    // A single broken pixel would spread over the whole picture.
    const bright = this.film.glow.materialHighPassFilter;
    bright.fragmentShader = bright.fragmentShader.replace('texture2D( tDiffuse, vUv )', 'clamp( texture2D( tDiffuse, vUv ), 0.0, 32.0 )');
  }

  /** Something else stands behind her from now on. It fades in, unless nobody has seen anything yet. */
  change(backdrop: Backdrop): void {
    this.backdrop = backdrop;
    this.stale = true;
    if (!this.shown) return;
    this.leaving?.dispose();
    this.leaving = this.behind;
    this.behind = new Behind();
    this.arrived = 0;
  }

  /** The light behind her has changed, or the graphics card has forgotten everything. */
  refresh(): void { this.stale = true; }

  /** Moves a change on; true while the picture is not what it was. */
  advance(camera: PerspectiveCamera, dt: number): boolean {
    camera.updateMatrixWorld();
    if (this.backdrop.look(camera, dt)) this.stale = true;
    if (!this.leaving) return this.stale;
    this.arrived += dt;
    if (this.arrived >= CHANGE_SECONDS) {
      this.leaving.dispose();
      this.leaving = null;
    }
    return true;
  }

  /** `distance` is how far away she stands: that is where the lens is sharp. */
  draw(camera: PerspectiveCamera, distance: number, glowing: boolean, background = camera): void {
    const { renderer, scene, film, size, wall: { material: { uniforms } } } = this;
    const { width, height } = renderer.getDrawingBufferSize(size);
    this.shown = true;
    if (this.stale || this.moved(background, height)) this.drawBehind(background, distance, height);
    uniforms.now!.value = this.behind.shown.texture;
    uniforms.before!.value = this.leaving?.shown.texture ?? null;
    uniforms.share!.value = this.leaving ? smoothstep(this.arrived / CHANGE_SECONDS) : 1;
    if (!film) { this.hifi?.before(this.root, camera); renderer.render(scene, camera); return; }
    const { sheet, glow, output } = film;
    if (sheet.width !== width || sheet.height !== height) { sheet.setSize(width, height); glow.setSize(width, height); }
    renderer.setRenderTarget(sheet);
    this.hifi?.before(this.root, camera);
    renderer.render(scene, camera);
    if (glowing) glow.render(renderer, sheet, sheet, 0, false);
    output.render(renderer, sheet, sheet, 0, false);
  }

  /** Leave the space around her transparent for the headset compositor. */
  drawPassthrough(camera: PerspectiveCamera): void {
    this.wall.visible = false;
    if (this.renderer.xr.isPresenting) this.hifi?.plain(); else this.hifi?.before(this.root, camera);
    try { this.renderer.render(this.scene, camera); }
    finally { this.wall.visible = true; }
  }

  /**
   * For somebody who stands in the room with her: a place that is built around her is drawn first, sharp and whole as it
   * is seen from `eye`, and she into the same depth. Both eyes at once, right into what the renderer draws on.
   */
  drawAround(camera: PerspectiveCamera, eye: Vector3): void {
    const { renderer, backdrop } = this;
    if (backdrop.solid) {
      const draw = (): void => { renderer.render(backdrop.scene, camera); };
      if (backdrop.whole) backdrop.whole(draw, eye); else draw();
      renderer.autoClear = false;
    }
    try { this.drawPassthrough(camera); } finally { renderer.autoClear = true; }
  }

  /** Shaders differ between canvas and film, so they have to be prepared for the one they will draw on. */
  compile(scene: Scene, camera: PerspectiveCamera, behind = false): void {
    const { renderer } = this;
    renderer.setRenderTarget(behind ? this.behind.sharp : this.film?.sheet ?? null);
    renderer.compile(scene, camera);
    renderer.setRenderTarget(null);
  }

  dispose(): void {
    this.behind.dispose();
    this.leaving?.dispose();
    for (const { geometry, material } of [this.lens, this.wall]) { geometry.dispose(); material.dispose(); }
    this.wall.removeFromParent();
    this.film?.sheet.dispose();
    this.film?.glow.dispose();
    this.film?.output.dispose();
  }

  /** Less than that nobody can see in a picture that is out of focus. */
  private moved({ projectionMatrix, matrixWorldInverse }: PerspectiveCamera, height: number): boolean {
    const now = new Matrix4().multiplyMatrices(projectionMatrix, matrixWorldInverse);
    const step = Math.max(...now.elements.map((value, index) => Math.abs(value - this.seen.elements[index]!)));
    return step > 0.25 / height;
  }

  private drawBehind(camera: PerspectiveCamera, distance: number, height: number): void {
    const { renderer, behind, backdrop: { scene, depth }, lens } = this;
    // Width of the disc that a far point becomes, as a share of the height of the picture.
    const disc = APERTURE * camera.zoom / (distance * PICTURE_SLOPE) * depth / (distance + depth);
    const wanted = depth === 0 ? 0 : Math.min(height, DISC / disc);
    const lines = LINES.find(one => one >= wanted) ?? LINES.at(-1)!;
    const soft = disc * lines > 2;
    behind.sharp.setSize(Math.max(1, Math.round(lines * camera.aspect)), lines);
    renderer.setRenderTarget(behind.sharp);
    renderer.render(scene, camera);
    if (soft) {
      behind.soft.setSize(behind.sharp.width, behind.sharp.height);
      lens.material.uniforms.sharp!.value = behind.sharp.texture;
      (lens.material.uniforms.reach!.value as Vector2).set(disc / 2 / camera.aspect, disc / 2);
      renderer.setRenderTarget(behind.soft);
      renderer.render(lens, camera);
    }
    renderer.setRenderTarget(null);
    behind.shown = soft ? behind.soft : behind.sharp;
    this.seen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.stale = false;
  }
}
