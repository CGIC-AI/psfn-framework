import {
  CanvasTexture, Color, CustomToneMapping, DirectionalLight, Group, HemisphereLight, Mesh, MeshBasicMaterial,
  MeshPhysicalMaterial, MeshStandardMaterial, MultiplyBlending, PCFShadowMap, PlaneGeometry, PMREMGenerator, Scene,
  ShaderChunk, SRGBColorSpace, Texture, type Material, type Object3D, type Vector3, type WebGLRenderer,
  type WebGLRenderTarget,
} from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import type { Figure } from './framing.js';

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

/**
 * A small photo studio. Most of the light comes softly from everywhere, as it does from large panels
 * and a pale floor; a key adds the shadow, a fill near the camera keeps a face open, and two rims lift
 * pale hair off a dark wall. The levels were fitted to reference renders of a physically based studio.
 */
const LIGHTS = [
  { from: [1.5, 2.3, 2.1], color: [1, 0.95, 0.9], intensity: 0.35 },
  { from: [0, 0.6, 3], color: [1, 0.97, 0.95], intensity: 0.9 },
  { from: [-1.5, 2.2, -1.7], color: [0.95, 0.97, 1], intensity: 0.7 },
  { from: [1.9, 1.7, -1.5], color: [1, 0.93, 0.87], intensity: 1.2 },
] as const;
const AROUND = { above: [0.45, 0.44, 0.435], below: [0.9, 0.873, 0.855] } as const;
const WALL = { glow: '#4c505c', edge: '#22252d' };
const FLOOR = '#78767b';

/** A round gradient drawn once; used for the wall, the pool of light on the floor and the foot shadows. */
function gradient(width: number, height: number, centre: readonly [number, number], stops: readonly [number, string][]): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (context) {
    const fill = context.createRadialGradient(centre[0] * width, centre[1] * height, 0, centre[0] * width, centre[1] * height, Math.max(width, height) * 0.5);
    for (const [at, color] of stops) fill.addColorStop(at, color);
    context.fillStyle = fill;
    context.fillRect(0, 0, width, height);
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

export class Studio {
  readonly scene = new Scene();
  private readonly rig = new Group();
  private readonly key: DirectionalLight;
  /** The pool of light on the floor and the dimness close under a body. */
  private readonly floor = new Group();
  private readonly soles: readonly Mesh<PlaneGeometry, MeshBasicMaterial>[];
  private readonly textures: readonly Texture[];
  private environment: WebGLRenderTarget | null = null;

  constructor(private readonly renderer: WebGLRenderer) {
    renderer.toneMapping = CustomToneMapping;
    renderer.toneMappingExposure = 1;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFShadowMap;
    const lights = LIGHTS.map(({ from: [x, y, z], color: [r, g, b], intensity }) => {
      const light = new DirectionalLight(new Color(r, g, b), intensity);
      light.position.set(x, y, z);
      this.rig.add(light, light.target);
      return light;
    });
    this.key = lights[0]!;
    this.key.castShadow = true;
    this.key.shadow.bias = -0.0004;
    this.key.shadow.normalBias = 0.012;
    this.key.shadow.radius = 5;
    const wall = gradient(512, 512, [0.5, 0.42], [[0, WALL.glow], [1, WALL.edge]]);
    const pool = gradient(256, 256, [0.5, 0.5], [[0, '#ffffff'], [0.3, '#9c9c9c'], [0.65, '#303030'], [1, '#000000']]);
    const dim = gradient(128, 128, [0.5, 0.5], [[0, '#3c3c42'], [0.35, '#74747a'], [0.7, '#c8c8cc'], [1, '#ffffff']]);
    this.textures = [wall, pool, dim];
    // Sheets this close together are told apart by their order alone: shadows go over the light.
    const shade = (width: number, depth: number, opacity: number): Mesh<PlaneGeometry, MeshBasicMaterial> => flat(width, depth, 2, new MeshBasicMaterial({
      map: dim, opacity, blending: MultiplyBlending, premultipliedAlpha: true, transparent: true, depthWrite: false, toneMapped: false,
    }));
    this.floor.add(
      flat(4, 4, 1, new MeshBasicMaterial({ color: FLOOR, alphaMap: pool, transparent: true, depthWrite: false, toneMapped: false })),
      shade(0.7, 0.5, 0.4),
    );
    this.soles = [0, 1].map(() => shade(0.24, 0.42, 1));
    this.scene.background = wall;
    this.scene.environmentIntensity = 0.12;
    this.scene.add(this.rig, new HemisphereLight(new Color(...AROUND.above), new Color(...AROUND.below), 1), this.floor, ...this.soles);
    this.restore();
  }

  /** Surrounding light lives only on the graphics card, so it has to be drawn again after a lost context. */
  restore(): void {
    this.environment?.dispose();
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
    }
    return [...materials];
  }

  /** Moves lights and floor to the figure that now stands in the studio. */
  fit({ x, z, floor, crown }: Figure): void {
    const height = crown - floor;
    this.rig.position.set(x, floor + height * 0.66, z);
    this.floor.position.set(x, floor, z);
    const reach = height * 0.62;
    const { camera } = this.key.shadow;
    Object.assign(camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 0.1, far: height * 4 });
    camera.updateProjectionMatrix();
  }

  /** The soft shadows under her soles; they fade as a foot leaves the ground. */
  ground(feet: readonly Vector3[], floor: number): void {
    this.soles.forEach((sole, index) => {
      const foot = feet[index];
      sole.visible = foot !== undefined;
      if (!foot) return;
      sole.position.set(foot.x, floor + 0.003, foot.z);
      sole.material.opacity = Math.max(0, 1 - Math.max(0, foot.y - floor - 0.09) / 0.18);
    });
  }

  setShadowSize(size: number): void {
    const { shadow } = this.key;
    if (shadow.mapSize.x === size) return;
    shadow.mapSize.set(size, size);
    shadow.map?.dispose();
    shadow.map = null;
  }

  dispose(): void {
    this.environment?.dispose();
    this.key.dispose();
    for (const texture of this.textures) texture.dispose();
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
