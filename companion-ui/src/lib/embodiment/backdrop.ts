import {
  Color, Mesh, PlaneGeometry, Scene, ShaderMaterial, SRGBColorSpace, Texture, Vector2,
  type Object3D, type PerspectiveCamera, type Vector3,
} from 'three';
import { STAGE_LIGHTS, type Daylight, type StageLight } from './scene.js';

/** What stands behind her. It is drawn by itself, before her, so that it can lie softly out of focus. */
export interface Backdrop {
  readonly scene: Scene;
  /** Whatever has a place around her; it is put where she stands. */
  readonly ground: Object3D | null;
  /** The ground is a floor her shadow can fall on. */
  readonly solid: boolean;
  /** Metres from her to what is mostly seen of it. Nothing to see at all is 0. */
  readonly depth: number;
  setLight(light: Daylight): void;
  /** Called before a picture is taken; true if it looks different from there now. */
  look(camera: PerspectiveCamera, dt: number): boolean;
  /** Shows all of it while `draw` runs, also what stands between the camera and her, as seen from `eye`. */
  whole?(draw: () => void, eye: Vector3): void;
  dispose(): void;
}

const SCREEN_VERTEX = /* glsl */`
varying vec2 vAt;
void main() {
  vAt = position.xy * 0.5 + 0.5;
  gl_Position = vec4( position.xy, 1.0, 1.0 );
}`;

/** A sheet that always fills the whole picture, behind everything else in it. */
export function screenSheet(uniforms: ShaderMaterial['uniforms'], fragmentShader: string): Mesh<PlaneGeometry, ShaderMaterial> {
  const sheet = new Mesh(new PlaneGeometry(2, 2), new ShaderMaterial({ uniforms, vertexShader: SCREEN_VERTEX, fragmentShader, depthTest: false, depthWrite: false }));
  sheet.frustumCulled = false;
  sheet.renderOrder = -1;
  return sheet;
}

/** The glow on the wall, its dark edge, and the pool of light on the floor. */
const WALLS: Readonly<Record<StageLight, { readonly glow: string; readonly edge: string; readonly floor: string }>> = {
  day: { glow: '#4c505c', edge: '#22252d', floor: '#78767b' },
  sunset: { glow: '#7a5058', edge: '#2b1f2c', floor: '#94756f' },
  evening: { glow: '#3d4668', edge: '#161a29', floor: '#6c6a7c' },
  night: { glow: '#272e4d', edge: '#0c0e19', floor: '#454a63' },
};

/** The photo studio: a dark wall that glows behind her, and a pool of light on the floor. */
export function createStudioWall(): Backdrop {
  const scene = new Scene();
  const [glow, edge, floor] = [new Color(), new Color(), new Color()];
  // Colours are mixed as a screen shows them; in linear light the glow would look like a lamp.
  const wall = screenSheet({ glow: { value: glow }, edge: { value: edge } }, /* glsl */`
uniform vec3 glow;
uniform vec3 edge;
varying vec2 vAt;
void main() {
  float share = min( 1.0, length( ( vAt - vec2( 0.5, 0.58 ) ) * 2.0 ) );
  gl_FragColor = sRGBTransferEOTF( vec4( mix( glow, edge, share ), 1.0 ) );
}`);
  const pool = new Mesh(new PlaneGeometry(4, 4), new ShaderMaterial({
    uniforms: { floor: { value: floor } },
    transparent: true,
    depthWrite: false,
    vertexShader: /* glsl */`
varying vec2 vAt;
void main() {
  vAt = uv * 2.0 - 1.0;
  gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
}`,
    fragmentShader: /* glsl */`
uniform vec3 floor;
varying vec2 vAt;
void main() { gl_FragColor = vec4( floor, pow( max( 0.0, 1.0 - length( vAt ) ), 3.0 ) ); }`,
  }));
  pool.rotation.x = -Math.PI / 2;
  scene.add(wall, pool);
  const tone = (color: Color, part: 'glow' | 'edge' | 'floor', light: Daylight): Color => STAGE_LIGHTS.reduce(
    (sum, time) => sum.add(new Color(WALLS[time][part]).convertLinearToSRGB().multiplyScalar(light[time])), color.setRGB(0, 0, 0),
  );
  return {
    scene, ground: pool, solid: false, depth: 0,
    setLight(light) {
      tone(glow, 'glow', light);
      tone(edge, 'edge', light);
      tone(floor, 'floor', light).convertSRGBToLinear();
    },
    look: () => false,
    dispose() { for (const { geometry, material } of [wall, pool]) { geometry.dispose(); material.dispose(); } },
  };
}

/** A picture of the person's own. It keeps its light, and fills the screen whatever shape that has. */
export function createOwnPicture(image: ImageBitmap): Backdrop {
  const scene = new Scene();
  const texture = new Texture(image);
  texture.colorSpace = SRGBColorSpace;
  // An image bitmap cannot be turned over while it is handed to the graphics card.
  texture.flipY = false;
  texture.needsUpdate = true;
  const fit = new Vector2(1, 1);
  const sheet = screenSheet({ picture: { value: texture }, fit: { value: fit } }, /* glsl */`
uniform sampler2D picture;
uniform vec2 fit;
varying vec2 vAt;
void main() {
  vec3 light = texture2D( picture, vec2( vAt.x - 0.5, 0.5 - vAt.y ) * fit + 0.5 ).rgb;
  // The tone curve of the stage would grey its whites, so it gets that much light back.
  float peak = min( 0.95, max( light.r, max( light.g, light.b ) ) );
  gl_FragColor = vec4( peak < 0.76 ? light : light * ( 0.52 + 0.0576 / ( 1.0 - peak ) ) / peak, 1.0 );
}`);
  scene.add(sheet);
  return {
    scene, ground: null, solid: false, depth: 2.6,
    setLight() { /* Its light is in the picture. */ },
    look({ aspect }) {
      const wide = image.width / image.height / aspect;
      const [x, y] = [Math.min(1, 1 / wide), Math.min(1, wide)];
      if (fit.x === x && fit.y === y) return false;
      fit.set(x, y);
      return true;
    },
    dispose() {
      sheet.geometry.dispose();
      sheet.material.dispose();
      texture.dispose();
      image.close();
    },
  };
}
