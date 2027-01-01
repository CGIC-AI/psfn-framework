import {
  CanvasTexture, Color, CustomToneMapping, DirectionalLight, Group, HemisphereLight, Mesh, MeshBasicMaterial,
  MeshPhysicalMaterial, MeshStandardMaterial, MultiplyBlending, PCFShadowMap, PlaneGeometry, PMREMGenerator, Scene,
  ShaderChunk, ShadowMaterial, SRGBColorSpace, Texture, Vector3, type Material, type Object3D, type WebGLRenderer,
  type WebGLRenderTarget,
} from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import type { Backdrop } from './backdrop.js';
import { smoothstep } from './ease.js';
import type { Figure } from './framing.js';
import type { Hifi, Lamps } from './hifi/index.js';
import { mixRigs, rigFor, type LightRig } from './light.js';
import { STAGE_LIGHTS, type Daylight, type StageBackdrop, type StageLight, type StageLook } from './scene.js';
import { createPaintBox, paint } from './toon.js';

/**
 * The neutral curve by Khronos, which keeps colours as they are and only rolls off highlights, without
 * its toe. The toe removes the haze a bright room leaves on every surface. This room is dim, so there it
 * would only turn blush, lips and dark cloth too strong. Three offers this chunk for one's own curve.
 */
ShaderChunk.tonemapping_pars_fragment = ShaderChunk.tonemapping_pars_fragment.replace(
  'vec3 CustomToneMapping( vec3 color ) { return color; }',
  `vec3 CustomToneMapping( vec3 color ) {
	color *= toneMappingExposure;
	float peak = max( color.r, max( color.g, color.b ) );
	if ( peak < 0.76 ) return color;
	float rolled = 1.0 - 0.0576 / ( peak - 0.52 );
	return mix( color * rolled / peak, vec3( rolled ), 1.0 - 1.0 / ( 0.15 * ( peak - rolled ) + 1.0 ) );
}`,
);

const CHANGE_SECONDS = 0.9;

/** What only darkens a floor lies exactly on it. Where that floor is drawn in the same picture it has to win. */
const ON_THE_FLOOR = { polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4 } as const;

/** What decides about the light on her. */
interface Setting {
  readonly look: StageLook;
  readonly backdrop: StageBackdrop;
  readonly light: StageLight;
}

/** The dimness close under a body: a round gradient, drawn once. */
function dimness(size: number, stops: readonly [number, string][]): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d');
  if (context) {
    const fill = context.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    for (const [at, color] of stops) fill.addColorStop(at, color);
    context.fillStyle = fill;
    context.fillRect(0, 0, size, size);
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

/** The light on her, the ground under her feet, and what her materials make of both. */
export class Studio {
  readonly scene = new Scene();
  private readonly rig = new Group();
  private readonly lamps: readonly DirectionalLight[];
  private readonly key: DirectionalLight;
  private readonly around = new HemisphereLight();
  private readonly floor = new Group();
  /** The dimness around her feet, and close under each of them. */
  private readonly pool: Mesh<PlaneGeometry, MeshBasicMaterial>;
  private readonly soles: readonly Mesh<PlaneGeometry, MeshBasicMaterial>[];
  private readonly shadow: Mesh<PlaneGeometry, ShadowMaterial>;
  private readonly dim: Texture;
  private readonly paints = createPaintBox();

  /** How much the one who stands here blushes, 0 to 1. */
  set blush(value: number) { this.paints.blush.value = value; }

  private environment: WebGLRenderTarget | null = null;
  private setting: Setting;
  private behind: Backdrop;
  /** Somebody stands here. Before that nobody sees a change, so it needs no time. */
  private occupied = false;
  /** The light she stands in now, and a change of it that is under way. */
  private lit: { rig: LightRig; painted: number; behind: Daylight };
  /** Only the `ultra` quality has this. */
  private hifi: Hifi | null = null;
  private change: { readonly from: Studio['lit']; time: number } | null = null;

  constructor(private readonly renderer: WebGLRenderer, setting: Setting, behind: Backdrop) {
    renderer.toneMapping = CustomToneMapping;
    renderer.toneMappingExposure = 1;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFShadowMap;
    this.lamps = [0, 1, 2, 3].map(() => {
      const lamp = new DirectionalLight();
      this.rig.add(lamp, lamp.target);
      return lamp;
    });
    this.key = this.lamps[0]!;
    this.key.castShadow = true;
    this.key.shadow.bias = -0.0004;
    this.key.shadow.normalBias = 0.012;
    this.key.shadow.radius = 5;
    this.dim = dimness(128, [[0, '#3c3c42'], [0.35, '#74747a'], [0.7, '#c8c8cc'], [1, '#ffffff']]);
    // Sheets this close together are told apart by their order alone.
    const shade = (width: number, depth: number, opacity: number): Mesh<PlaneGeometry, MeshBasicMaterial> => flat(width, depth, 2, new MeshBasicMaterial({
      map: this.dim, opacity, blending: MultiplyBlending, premultipliedAlpha: true, transparent: true, depthWrite: false, toneMapped: false, ...ON_THE_FLOOR,
    }));
    this.shadow = flat(4, 4, 1, new ShadowMaterial({ opacity: 0.2, depthWrite: false, ...ON_THE_FLOOR }));
    this.shadow.receiveShadow = true;
    // Its picture of her ends somewhere; on the floor the shadow has to run out before.
    this.shadow.material.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader.replace('void main() {', 'varying vec2 vPlace;\nvoid main() {\n\tvPlace = position.xy;');
      shader.fragmentShader = shader.fragmentShader.replace('void main() {', 'varying vec2 vPlace;\nvoid main() {')
        .replace('opacity * ( 1.0 - getShadowMask() )', 'opacity * ( 1.0 - getShadowMask() ) * smoothstep( 1.0, 0.25, length( vPlace ) )');
    };
    this.pool = shade(0.7, 0.5, 0.4);
    this.floor.add(this.pool, this.shadow);
    this.soles = [0, 1].map(() => shade(0.24, 0.42, 1));
    this.scene.environmentIntensity = 0.12;
    this.scene.add(this.rig, this.around, this.floor, ...this.soles);
    this.setting = setting;
    this.behind = behind;
    this.lit = this.wanted();
    this.settle();
    behind.setLight(this.lit.behind);
    this.shine();
    this.restore();
  }

  /** Hands the lamps to the better light, before anybody stands in the old one. */
  enrich(make: (lamps: Lamps) => Hifi): Hifi {
    const [key, , ...rims] = this.lamps;
    this.hifi = make({ scene: this.scene, key: key!, rims, around: this.around, ground: this.shadow.material });
    this.shine();
    this.lookAround();
    return this.hifi;
  }

  /** Something else about the light, the look or the place. `behind` comes along when the place is new. */
  set(change: Partial<Setting>, behind = this.behind): void {
    this.setting = { ...this.setting, ...change };
    if (behind !== this.behind) {
      this.behind = behind;
      this.settle();
      // The new place starts in its own light; only the light on her still has a way to go.
      this.lit = { ...this.lit, behind: this.wanted().behind };
      behind.setLight(this.lit.behind);
    }
    this.change = { from: this.lit, time: this.occupied ? 0 : CHANGE_SECONDS };
    this.lookAround();
  }

  /** Moves a change of light on; true while it is under way. */
  advance(dt: number): boolean {
    const { change } = this;
    const around = this.hifi?.advance(dt) ?? false;
    if (!change) return around;
    change.time += dt;
    const share = smoothstep(change.time / CHANGE_SECONDS);
    const to = this.wanted();
    const mix = (start: number, end: number): number => start + (end - start) * share;
    const behind = Object.fromEntries(STAGE_LIGHTS.map(light => [light, mix(change.from.behind[light], to.behind[light])])) as Daylight;
    this.lit = { rig: mixRigs(change.from.rig, to.rig, share), painted: mix(change.from.painted, to.painted), behind };
    this.behind.setLight(behind);
    this.shine();
    if (change.time >= CHANGE_SECONDS) this.change = null;
    return true;
  }

  /** Puts her on this ground. On the pale floor of a room light comes from all sides, so little of the dimness is left. */
  private settle(): void {
    const { solid, ground } = this.behind;
    this.shadow.visible = solid;
    this.pool.material.opacity = solid ? 0.16 : 0.4;
    ground?.position.copy(this.floor.position);
  }

  /** The place as it will be when the change is over lights her, if this quality can do that. */
  private lookAround(): void {
    const { rig, behind } = this.wanted();
    this.hifi?.look(this.behind, rig, behind, () => this.lit.behind);
  }

  private wanted(): Studio['lit'] {
    const { look, backdrop, light } = this.setting;
    return { rig: rigFor(look, backdrop, light), painted: look === 'anime' ? 1 : 0, behind: { day: 0, sunset: 0, evening: 0, night: 0, [light]: 1 } };
  }

  private shine(): void {
    const { rig: { key, fill, rims, above, below }, painted } = this.lit;
    [key, fill, ...rims].forEach(({ from, color, intensity }, index) => {
      const lamp = this.lamps[index]!;
      lamp.position.set(...from);
      lamp.color.setRGB(...color);
      lamp.intensity = intensity;
    });
    this.around.color.setRGB(...above);
    this.around.groundColor.setRGB(...below);
    this.paints.painted.value = painted;
    this.paints.rimColor.value.setRGB(...rims[0].color);
    this.hifi?.light(painted);
  }

  /** Surrounding light lives only on the graphics card, so it has to be drawn again after a lost context. */
  restore(): void {
    this.environment?.dispose();
    if (this.hifi?.roomLit) { this.environment = null; this.lookAround(); return; }
    const generator = new PMREMGenerator(this.renderer);
    const room = new RoomEnvironment();
    this.environment = generator.fromScene(room, 0.04);
    room.dispose();
    generator.dispose();
    this.scene.environment = this.environment.texture;
  }

  /** Prepares a figure for this light and returns its materials. */
  dress(root: Object3D, roles: Readonly<Record<string, string>>): Material[] {
    const materials = new Set<Material>();
    root.traverse((object) => {
      if (!(object instanceof Mesh)) return;
      object.castShadow = object.receiveShadow = true;
      for (const material of [object.material].flat() as Material[]) materials.add(material);
    });
    const sharpest = Math.min(4, this.renderer.capabilities.getMaxAnisotropy());
    for (const material of materials) {
      // Cloth curves away from the eye, where a weave would swim without this.
      for (const value of Object.values(material)) if (value instanceof Texture) value.anisotropy = sharpest;
      // Fur and lace end inside a triangle; the graphics card smooths those edges only when it is asked to.
      material.alphaToCoverage = material.alphaTest > 0;
      const role = roles[material.name];
      // Baked creases darken a face more than the soft light of this room would.
      if (role === 'skin' && material instanceof MeshStandardMaterial) material.aoMapIntensity = 0.4;
      // Light wanders on between strands. Sheets of hair cannot do that, so they get a softer and paler answer.
      if (role === 'hair' && material instanceof MeshPhysicalMaterial) {
        material.color.multiply(new Color(1.15, 1.08, 1.05));
        material.roughness = Math.max(material.roughness, 0.45);
        material.specularIntensity *= 0.8;
      }
      paint(material, role, this.paints);
    }
    this.hifi?.dress(root, [...materials], roles);
    return [...materials];
  }

  /** Moves lights and floor to the figure that now stands here. */
  fit({ x, z, floor, crown }: Figure): void {
    const height = crown - floor;
    this.occupied = true;
    this.rig.position.set(x, floor + height * 0.66, z);
    this.floor.position.set(x, floor, z);
    this.behind.ground?.position.copy(this.floor.position);
    const reach = height * 0.62;
    const { camera } = this.key.shadow;
    Object.assign(camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 0.1, far: height * 4 });
    camera.updateProjectionMatrix();
    if (!this.hifi) return;
    if (this.hifi.fit(new Vector3(x, floor + height * 0.72, z), reach, height * 4)) this.lookAround();
  }

  /** The soft shadows under her soles, which point where she looks; they fade as a foot leaves the ground. */
  ground(feet: readonly Vector3[], floor: number, heading = 0): void {
    this.soles.forEach((sole, index) => {
      const foot = feet[index];
      sole.visible = foot !== undefined;
      if (!foot) return;
      sole.position.set(foot.x, floor + 0.003, foot.z);
      sole.rotation.z = heading;
      sole.material.opacity = (this.behind.solid ? 0.5 : 1) * Math.max(0, 1 - Math.max(0, foot.y - floor - 0.09) / 0.18);
    });
  }

  setShadowSize(size: number): void {
    if (this.hifi?.shading) return;
    const { shadow } = this.key;
    if (shadow.mapSize.x === size) return;
    shadow.mapSize.set(size, size);
    shadow.map?.dispose();
    shadow.map = null;
  }

  dispose(): void {
    this.environment?.dispose();
    this.hifi?.dispose();
    this.key.dispose();
    this.dim.dispose();
    for (const { geometry, material } of [...this.floor.children, ...this.soles] as Mesh<PlaneGeometry, Material>[]) {
      geometry.dispose();
      material.dispose();
    }
    this.scene.clear();
  }
}

/** A sheet lying on the ground. */
function flat<M extends Material>(width: number, depth: number, order: number, material: M): Mesh<PlaneGeometry, M> {
  const sheet = new Mesh(new PlaneGeometry(width, depth), material);
  sheet.rotation.x = -Math.PI / 2;
  sheet.renderOrder = order;
  return sheet;
}
