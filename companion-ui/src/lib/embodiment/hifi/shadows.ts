import {
  DepthTexture, LessEqualCompare, LinearFilter, Matrix4, NearestFilter, UnsignedIntType, Vector3, WebGLRenderTarget,
  type DirectionalLight, type IUniform, type Matrix3, type ShadowMaterial,
} from 'three';
import { extend, GRAIN, swap, type Shared } from './program.js';

/**
 * Shadows that are sharp where something touches and soften with the distance, as under a lamp that has a
 * size. Every pixel first looks for what stands between it and the lamp, and then how much of the lamp is covered.
 */

/** The offset along the surface and towards the lamp, in metres. Small: a larger one would let light in under the chin. */
const LIFT = 0.0016;
const BIAS = 0.0009;

/** Needs `lampSpan`, `seeks` and `tries`. Lengths are metres until they are looked up. */
export const SOFT_SHADOW = /* glsl */`
uniform highp sampler2DShadow keyShadow;
uniform highp sampler2DShadow rimShadow;
uniform mat3 keyAxes;
uniform mat3 rimAxes;
uniform vec2 lampWidth;
uniform int seeks;
uniform int tries;
/** How much of the lamp reaches this place. \`facing\` is its normal as the lamp sees it. */
float softShadow( sampler2D depths, highp sampler2DShadow shadows, vec4 place, vec3 facing, float width, float strength, float pierced ) {
  vec3 at = place.xyz / place.w;
  if ( strength <= 0.0 || ! inPicture( at ) ) return 1.0;
  // The surface goes on beside this place: without its slope, every wide shadow would fall on its own ground.
  vec2 slope = clamp( facing.xy / max( facing.z, 0.15 ), - 4.0, 4.0 );
  float steep = length( slope );
  at.z -= ( ${BIAS} + 0.0004 * steep + pierced ) / lampSpan.y;
  float turn = grain( gl_FragCoord.xy ) * 6.2831853;
  float reach = min( width * 0.9, 0.11 );
  float found = 0.0, gap = 0.0;
  for ( int index = 0; index < seeks; index ++ ) {
    // Close to the axis they are dense: what is near covers the lamp only from there.
    float out_ = ( float( index ) + 0.5 ) / float( seeks ), angle = float( index ) * 2.39996323 + turn;
    vec2 way = vec2( cos( angle ), sin( angle ) ) * out_ * out_ * reach;
    float front = unpackRGBAToDepth( textureLod( depths, at.xy + way / lampSpan.x, 0.0 ) );
    float behind = ( at.z - front ) * lampSpan.y + dot( slope, way );
    // Only what stands in the cone from here to the lamp can cover it.
    float counts = smoothstep( 0.0, 0.003, behind ) * smoothstep( 0.6, 1.0, ( behind * width + lampSpan.z * 2.0 ) / length( way ) );
    found += counts;
    gap += counts * behind;
  }
  if ( found <= 0.01 ) return 1.0;
  float soft = clamp( gap / found * width, lampSpan.z * 1.3, reach );
  float light = 0.0;
  for ( int index = 0; index < tries; index ++ ) {
    vec2 way = disc( index, float( tries ), turn ) * soft;
    light += textureLod( shadows, vec3( at.xy + way / lampSpan.x, at.z + min( dot( slope, way ), 0.02 ) / lampSpan.y ), 0.0 );
  }
  // Where only a few rays meet something it is a matter of chance, which would show as grain.
  return mix( 1.0, light / float( tries ), strength * smoothstep( 0.0, 1.6, found ) );
}
`;

/** The lamp `index` of the loop over all lamps: 0 is the key, 1 the strongest rim. */
export const seen = (index: 'UNROLLED_LOOP_INDEX', depths: string, place: string, strength: string, facing: string, pierced: string): string => /* glsl */`
#if ${index} == 0
  softShadow( ${depths}, keyShadow, ${place}, keyAxes * ${facing}, lampWidth.x, ${strength}, ${pierced} )
#else
  softShadow( ${depths}, rimShadow, ${place}, rimAxes * ${facing}, lampWidth.y, ${strength}, ${pierced} )
#endif
`;

/** What a shadow map looks like that the card can compare by itself: four soft looks for the price of one. */
function shadowMap(size: number): WebGLRenderTarget {
  const depthTexture = new DepthTexture(size, size, UnsignedIntType);
  depthTexture.compareFunction = LessEqualCompare;
  depthTexture.minFilter = depthTexture.magFilter = LinearFilter;
  // Nobody may ever draw into it, as for a rim without a shadow. It still has to be there, or the card draws nothing at all.
  depthTexture.needsUpdate = true;
  return new WebGLRenderTarget(size, size, { minFilter: NearestFilter, magFilter: NearestFilter, depthTexture });
}

const turned = new Matrix4();
const origin = new Vector3();
const UP = new Vector3(0, 1, 0);

/** The turn of the camera a directional light takes its shadow with. */
export function lampAxes(from: Vector3, axes: Matrix3): void {
  axes.setFromMatrix4(turned.lookAt(from, origin, UP)).transpose();
}

/** How clearly one rim is the stronger one. While they swap neither throws a shadow, so that none jumps. */
export function rimShare(one: number, other: number): number {
  const most = Math.max(one, other);
  return most <= 0 ? 0 : Math.min(1, Math.abs(one - other) / (most * 0.12));
}

export class SoftShadows {
  private rim: DirectionalLight;
  private detail = 2;

  constructor(private readonly shared: Shared, private readonly key: DirectionalLight, private readonly rims: readonly DirectionalLight[], private readonly largest: number) {
    this.rim = rims[0]!;
    this.rim.castShadow = true;
    for (const { shadow } of [key, ...rims]) {
      shadow.bias = 0;
      shadow.normalBias = LIFT;
    }
  }

  /** The floor takes the same shadow. Its own shader has already been changed once, by the stage. */
  ground(material: ShadowMaterial): void {
    extend(material, 'soft', (shader) => {
      Object.assign(shader.uniforms, this.shared);
      shader.fragmentShader = swap(shader.fragmentShader, '#include <shadowmask_pars_fragment>', /* glsl */`
#if NUM_DIR_LIGHT_SHADOWS > 0
uniform vec4 lampSpan;
${GRAIN}${SOFT_SHADOW}
#endif
float groundShadow() {
#if NUM_DIR_LIGHT_SHADOWS > 1
  vec3 up = vec3( 0.0, 1.0, 0.0 );
  float front = softShadow( directionalShadowMap[ 0 ], keyShadow, vDirectionalShadowCoord[ 0 ], keyAxes * up, lampWidth.x, 1.0, 0.0 );
  float back = softShadow( directionalShadowMap[ 1 ], rimShadow, vDirectionalShadowCoord[ 1 ], rimAxes * up, lampWidth.y, directionalLightShadows[ 1 ].shadowIntensity, 0.0 );
  return front * mix( 1.0, back, 0.5 );
#else
  return 1.0;
#endif
}`).replace('getShadowMask()', 'groundShadow()');
    });
  }

  /** `reach` is how far the lamps see to each side, `far` how deep. */
  fit(reach: number, far: number): void {
    this.shared.lampSpan.value.set(reach * 2, far, reach * 2 / this.key.shadow.mapSize.x, 0);
    for (const { shadow: { camera } } of this.rims) {
      Object.assign(camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: this.key.shadow.camera.near, far: this.key.shadow.camera.far });
      camera.updateProjectionMatrix();
    }
  }

  /** The lamps have moved or changed. Drawn figures get a smaller lamp: their shadows are shapes, not haze. */
  light(painted: number): void {
    const [left, right] = this.rims as [DirectionalLight, DirectionalLight];
    const strongest = left.intensity >= right.intensity ? left : right;
    if (strongest !== this.rim) {
      strongest.shadow.map = this.rim.shadow.map;
      strongest.shadow.mapSize.copy(this.rim.shadow.mapSize);
      this.rim.shadow.map = null;
      this.rim.castShadow = false;
      strongest.castShadow = true;
      this.rim = strongest;
    }
    this.weigh();
    lampAxes(this.key.position, this.shared.keyAxes.value);
    lampAxes(this.rim.position, this.shared.rimAxes.value);
    this.shared.lampWidth.value.set(0.1 - 0.045 * painted, 0.08 - 0.03 * painted);
  }

  /** The rim only throws a shadow where it is clearly the stronger one, and on a card that can afford it. */
  private weigh(): void {
    const { rim: { shadow }, rims: [left, right], detail } = this;
    shadow.intensity = detail > 0 ? rimShare(left!.intensity, right!.intensity) : 0;
    shadow.autoUpdate = shadow.intensity > 0;
  }

  /** The maps are as large as the governor says; the picture of the rim needs no more than half of it. */
  resize(size: number, detail: number): void {
    const { shared } = this;
    this.detail = detail;
    this.weigh();
    shared.seeks.value = [8, 12, 16][detail]!;
    shared.tries.value = [8, 14, 24][detail]!;
    const adjust = (lamp: DirectionalLight, wanted: number, texture: IUniform<DepthTexture | null>): void => {
      const { shadow } = lamp;
      if (shadow.map && shadow.mapSize.x === wanted) return;
      shadow.map?.dispose();
      shadow.mapSize.set(wanted, wanted);
      shadow.map = shadowMap(wanted);
      texture.value = shadow.map.depthTexture;
      // A lamp that is switched off still needs a map that shades nothing.
      shadow.needsUpdate = true;
    };
    // A strand of hair before her face is a few millimetres wide, so the best picture is twice as fine.
    const fine = detail === 2 ? Math.min(size * 2, this.largest) : size;
    adjust(this.key, fine, shared.keyShadow);
    adjust(this.rim, size, shared.rimShadow);
    shared.lampSpan.value.z = shared.lampSpan.value.x / fine;
  }

  dispose(): void { for (const { shadow } of [this.key, ...this.rims]) shadow.map?.dispose(); }
}
