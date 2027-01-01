import {
  MeshStandardMaterial, ShaderChunk, Vector3,
  type DirectionalLight, type HemisphereLight, type Material, type Object3D, type PerspectiveCamera, type Scene, type ShadowMaterial, type WebGLRenderer,
} from 'three';
import type { Backdrop } from '../backdrop.js';
import type { HifiFeatures } from '../hifi.js';
import type { LightRig } from '../light.js';
import type { Daylight } from '../scene.js';
import { LOOK_UP_AIR, Occlusion } from './occlusion.js';
import { PhotoStudio } from './photo-studio.js';
import { createShared, extend, GRAIN, swap } from './program.js';
import { RoomLight } from './room-light.js';
import { INSIDE, letLightIn } from './scattering.js';
import { seen, SOFT_SHADOW, SoftShadows } from './shadows.js';

/** The lamps of the stage and everything about them that this quality takes over. */
export interface Lamps {
  readonly scene: Scene;
  readonly key: DirectionalLight;
  readonly rims: readonly DirectionalLight[];
  readonly around: HemisphereLight;
  readonly ground: ShadowMaterial;
}

/** How a surface takes shadows. */
interface Body {
  /** Metres that light gets into it before anything in it throws a shadow. */
  readonly pierced: number;
  /** Share of the openness it does not care about: between hairs there is air. */
  readonly airy: number;
  /** Share of a lamp that stays in a shadow, in the natural and in the painted look. It keeps a face open under its hair. */
  readonly kept: readonly [natural: number, painted: number];
}
const SOLID: Body = { pierced: 0, airy: 0, kept: [0, 0.18] };
const BODIES: Readonly<Record<string, Body>> = {
  skin: { pierced: 0, airy: 0.1, kept: [0.14, 0.45] },
  eye: { pierced: 0, airy: 0.3, kept: [0.3, 0.5] },
  hair: { pierced: 0.003, airy: 0.2, kept: [0.05, 0.25] },
  fur: { pierced: 0.022, airy: 0.6, kept: [0.1, 0.25] },
};

/** Share of the surrounding light that stays hand-made. It keeps a face open where a room has only one bright side. */
const HAND_MADE = 0.36;
/** What the small test room of three.js adds on top of the light from above and below, as mean radiance. */
const TEST_ROOM = 0.05;
/** Creases swallow part of the light around her; the whole picture shall not become darker by that. */
const LOST = 1.3;
/** A room shines mostly from one side and softer shadows cover more of her than the old ones. This makes up for both. */
const OPEN = 1.5;
const FADE_SECONDS = 0.5;

/** Everything the `ultra` quality draws differently. Loaded only when somebody asks for it. */
export class Hifi {
  private readonly shared = createShared();
  private readonly shadows: SoftShadows | null;
  private readonly occlusion: Occlusion | null;
  private readonly room: RoomLight | null;
  private studio: PhotoStudio | null = null;
  private readonly eye = new Vector3(0, 1.1, 0);

  constructor(private readonly renderer: WebGLRenderer, private readonly features: HifiFeatures, private readonly lamps: Lamps) {
    const { key, rims, ground, scene, around } = lamps;
    this.shadows = features.softShadows ? new SoftShadows(this.shared, key, rims, renderer.capabilities.maxTextureSize) : null;
    this.shadows?.ground(ground);
    this.occlusion = features.occlusion ? new Occlusion(renderer, this.shared) : null;
    this.room = features.roomLight ? new RoomLight(renderer) : null;
    if (!this.room) return;
    scene.environment = this.room.texture;
    scene.environmentIntensity = 1;
    around.intensity = HAND_MADE;
  }

  /** Whether the room is the light around her. */
  get roomLit(): boolean { return this.room !== null; }

  /** Whether the shadow maps are looked after here. */
  get shading(): boolean { return this.shadows !== null; }

  /** Changes the materials of a figure, after the stage has dressed it. */
  dress(root: Object3D, materials: readonly Material[], roles: Readonly<Record<string, string>>): void {
    const standard = materials.filter(material => material instanceof MeshStandardMaterial);
    for (const material of standard) {
      this.refine(material, BODIES[roles[material.name] ?? ''] ?? SOLID);
      // The side towards the lamp, not the far one as three.js prefers: from it follows how thick she is.
      material.shadowSide = material.side;
    }
    if (this.features.scattering) letLightIn(root, roles);
    this.occlusion?.add(standard);
  }

  /** She stands here now. True if that is so far from where the room was seen from that it looks different. */
  fit(eye: Vector3, reach: number, far: number): boolean {
    const moved = this.eye.distanceTo(eye) > 0.35;
    if (moved) this.eye.copy(eye);
    this.shared.lampSpan.value.set(reach * 2, far, reach * 2 / this.lamps.key.shadow.mapSize.x, 0);
    this.shadows?.fit(reach, far);
    return moved;
  }

  /** The lamps have been moved. */
  light(painted: number): void { this.shadows?.light(painted); }

  /** Another place or another light: `behind` is shown as `light` will be, although it is still on its way there. */
  look(behind: Backdrop, rig: LightRig, goal: Daylight, now: () => Daylight): void {
    const { room, eye } = this;
    if (!room) return;
    const brightness = ([red, green, blue]: readonly [number, number, number]): number => 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    const level = ((brightness(rig.above) + brightness(rig.below)) / 2 / Math.PI + TEST_ROOM) * (1 - HAND_MADE) * (this.occlusion ? LOST : 1) * OPEN;
    // A room has a floor to stand on, and a picture is at least a picture of a place. The bare wall is neither.
    if (!behind.ground || behind.solid) {
      room.look({ eye, level, show: (view) => {
        behind.setLight(goal);
        if (behind.whole) behind.whole(() => { view(behind.scene); }, eye); else view(behind.scene);
        behind.setLight(now());
      } });
      return;
    }
    this.studio ??= new PhotoStudio();
    const { studio } = this;
    room.look({ eye, level, show: (view) => { studio.light(rig, eye); view(studio.scene); } });
  }

  /** Moves the light of the room on; true while it changes. */
  advance(dt: number): boolean { return this.room?.advance(dt, FADE_SECONDS) ?? false; }

  /** Everything that has to exist before she is seen. */
  async ready(): Promise<void> { await this.room?.ready(); }

  /** Prepares programs that `compile` does not find, because no mesh wears them. */
  compile(root: Object3D, camera: PerspectiveCamera): void { this.occlusion?.compile(root, camera); }

  /** Right before she is drawn with this camera, onto whatever is being drawn on. */
  before(root: Object3D | null, camera: PerspectiveCamera): void {
    if (root && this.occlusion) this.occlusion.draw(root, camera);
  }

  /** Two eyes in a headset see two pictures; there nobody has measured anything. */
  plain(): void { this.shared.airShare.value = 0; }

  /** What a slow card can do without: 2 is everything. */
  setDetail(detail: number, shadow: number): void {
    this.shadows?.resize(shadow, detail);
    if (this.occlusion) this.occlusion.detail = detail;
  }

  dispose(): void {
    this.shadows?.dispose();
    this.occlusion?.dispose();
    this.room?.dispose();
    this.studio?.dispose();
  }

  /** Softer shadows, and less light from everywhere in creases. What light does inside comes on top of this. */
  private refine(material: Material, { pierced, airy, kept }: Body): void {
    const { softShadows, occlusion, scattering } = this.features;
    extend(material, `hifi ${softShadows} ${occlusion} ${scattering} ${pierced} ${airy} ${kept}`, (shader) => {
      Object.assign(shader.uniforms, this.shared);
      const shade = (depths: string, place: string): string => (softShadows
        ? `lampSeen = ${seen('UNROLLED_LOOP_INDEX', depths, place, 'directionalLightShadow.shadowIntensity', 'inverseTransformDirection( broadNormal, viewMatrix )', real(pierced))};`
        : LAMP_SHADOW.replace('directLight.color *=', 'lampSeen ='));
      // How deep a place lies is known only from a shadow map that was made for it, by SoftShadows.
      // A lamp without a shadow is a wide soft panel, so a crease takes some of it too.
      const wide = occlusion ? `
		#if ! defined( USE_SHADOWMAP ) || UNROLLED_LOOP_INDEX >= NUM_DIR_LIGHT_SHADOWS
			directLight.color *= mix( 1.0, openShare, 0.6 );
		#endif` : '';
      const lamps = swap(swap(ShaderChunk.lights_fragment_begin, 'getDirectionalLightInfo( directionalLight, directLight );', `getDirectionalLightInfo( directionalLight, directLight );
		lampColor = directLight.color; lampSeen = 1.0; lampDeep = - 1.0;${wide}`), LAMP_SHADOW, `
		if ( receiveShadow ) {
			${shade('directionalShadowMap[ i ]', 'vDirectionalShadowCoord[ i ]')}
			${scattering && softShadows ? 'lampDeep = directionalLightShadow.shadowIntensity < 0.01 ? - 1.0 : depthInside( directionalShadowMap[ i ], vDirectionalShadowCoord[ i ] );' : ''}
		}
		lampSeen = quiet( lampSeen );
		lampSeen = mix( lampSeen, 1.0, mix( ${real(kept[0])}, ${real(kept[1])}, painted ) );
		directLight.color *= lampSeen;`);
      let fragment = swap(shader.fragmentShader, '#include <lights_physical_pars_fragment>', `uniform vec4 lampSpan;
float openShare = 1.0;
${GRAIN}${INSIDE}
${softShadows ? `#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0\n${SOFT_SHADOW}\n#endif` : ''}
${occlusion ? LOOK_UP_AIR : ''}
#include <lights_physical_pars_fragment>`);
      fragment = swap(fragment, '#include <lights_fragment_begin>', `formNormal = nonPerturbedNormal;
	${occlusion ? `openShare = mix( openness( vViewPosition.z ), 1.0, ${real(airy)} );` : ''}
${lamps}`);
      if (occlusion) fragment = swap(fragment, '#include <aomap_fragment>', `#include <aomap_fragment>
	reflectedLight.indirectDiffuse *= openColors( openShare, material.diffuseColor );
	reflectedLight.indirectSpecular *= computeSpecularOcclusion( saturate( dot( geometryNormal, geometryViewDir ) ), openShare, material.roughness );
	#ifdef USE_SHEEN
		sheenSpecularIndirect *= openShare;
	#endif
	#ifdef USE_CLEARCOAT
		clearcoatSpecularIndirect *= 0.4 + 0.6 * openShare;
	#endif`);
      shader.fragmentShader = fragment;
    });
  }
}

const real = (value: number): string => value.toFixed(4);

const LAMP_SHADOW = 'directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;';
