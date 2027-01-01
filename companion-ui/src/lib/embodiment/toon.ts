import { Color, MeshStandardMaterial, type IUniform, type Material } from 'three';
import { projectIris } from './iris.js';

/**
 * The painted look of anime figures, laid over the physical materials. Her textures, the shadow and the
 * lights of the room stay what they are; only the answer of a surface to them changes. Light ends in a
 * soft step instead of a long gradient, shade takes on a colour of its own instead of turning grey,
 * edges catch the light from behind, hair shines in a band and eyes keep their sparkle in any light.
 */

type Rgb = readonly [number, number, number];

interface Paint {
  /** What shade does to the colour of the surface. */
  readonly shade: Rgb;
  /** Where the light ends, as the cosine of its angle, and how soft the step is. */
  readonly edge: readonly [number, number];
  /** Share of the light step to keep on a portrait material, alongside its rounded shading. */
  readonly portraitStep?: number;
  /** How far beyond the step each colour still reaches: blood lets red light through skin. */
  readonly bleed?: Rgb;
  /** Light along the edge of the figure. */
  readonly rim: number;
  /** What is left of the reflections of the physical material. */
  readonly gloss: number;
  /** Below 1 the dark parts of the texture come closer to the bright ones, as in a drawing. */
  readonly lift?: number;
  readonly extra?: 'HAIR' | 'EYE';
}

const PLAIN: Paint = { shade: [0.86, 0.84, 0.9], edge: [0.1, 0.3], rim: 0.35, gloss: 0.8 };
const PAINTS: Readonly<Record<string, Paint>> = {
  skin: { shade: [0.97, 0.91, 0.91], edge: [0.05, 0.38], bleed: [1.22, 1, 0.95], rim: 0.3, gloss: 0.7, portraitStep: 0.18 },
  hair: { shade: [0.74, 0.78, 1], edge: [0.12, 0.3], rim: 0.36, gloss: 0.12, lift: 0.88, extra: 'HAIR', portraitStep: 0.47 },
  fur: { shade: [0.9, 0.88, 0.97], edge: [0.05, 0.4], rim: 0.4, gloss: 0.4, lift: 0.7, portraitStep: 0.55 },
  cloth: { shade: [0.92, 0.84, 0.82], edge: [0.12, 0.32], rim: 0.3, gloss: 0.6 },
  metal: { shade: [1, 1, 1], edge: [0.1, 0.4], rim: 0, gloss: 1.3 },
  eye: { shade: [1, 1, 1], edge: [-0.4, 0.6], rim: 0, gloss: 0.35, extra: 'EYE', portraitStep: 1 },
  teeth: { shade: [0.94, 0.88, 0.9], edge: [0, 0.5], rim: 0, gloss: 0.6 },
};

/** One light after the other: first as the physical material sees it, then painted. */
const LIGHT = /* glsl */`
uniform float painted;
uniform float stepWeight;
uniform vec3 shade;
uniform vec2 edge;
uniform vec3 bleed;
uniform float gloss;
uniform float lift;
uniform float rim;
uniform vec3 rimColor;
/** Follows folds and strands only in part: a step would turn every stitch of a weave on or off. */
vec3 broadNormal;
void RE_Direct_Painted( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
	ReflectedLight photo = ReflectedLight( vec3( 0.0 ), vec3( 0.0 ), vec3( 0.0 ), vec3( 0.0 ) );
	RE_Direct_Physical( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, photo );
	vec3 lit = smoothstep( edge.x - edge.y * bleed, edge.x + edge.y * bleed, vec3( dot( broadNormal, directLight.direction ) ) );
	reflectedLight.directDiffuse += mix( photo.directDiffuse, lit * directLight.color * BRDF_Lambert( material.diffuseColor ), painted * stepWeight );
	reflectedLight.directSpecular += photo.directSpecular * mix( 1.0, gloss, painted );
}
#undef RE_Direct
#define RE_Direct RE_Direct_Painted
`;

const FINISH = /* glsl */`
if ( painted > 0.0 ) {
	vec3 up = normalize( viewMatrix[ 1 ].xyz );
	float grazing = 1.0 - saturate( dot( normal, geometryViewDir ) );
	vec3 paint = rimColor * rim * smoothstep( 0.5, 0.95, grazing ) * ( 0.55 + 0.45 * dot( normal, up ) ) * ( 0.35 + 0.65 * diffuseColor.rgb );
	#ifdef PAINT_HAIR
		// The second tangent follows a lock, including its bends and the
		// rotation of the head. Plain meshes can still use the slope.
		#if defined( USE_TANGENT ) && ! defined( FLAT_SHADED )
			vec3 along = normalize( vBitangent );
		#else
			vec3 along = normalize( up - broadNormal * dot( up, broadNormal ) + 1e-4 );
		#endif
		vec3 halfway = normalize( geometryViewDir + normalize( up * 0.9 + directionalLights[ 0 ].direction * 0.5 ) );
		// A narrow warm reflection and the broader cool return from within
		// the fibre. Let both die away in the creases between locks.
		float strand = dot( diffuseColor.rgb, vec3( 0.333 ) );
		float split = ( strand - 0.65 ) * 0.32;
		float first = dot( normalize( along + normal * ( 0.06 + split ) ), halfway );
		float second = dot( normalize( along + normal * ( -0.17 + split ) ), halfway );
		float cover = smoothstep( 0.04, 0.65, dot( nonPerturbedNormal, halfway ) ) * smoothstep( 0.08, 0.68, strand );
		vec3 silk = vec3( 1.0, 0.96, 0.90 ) * 0.44 * pow( saturate( 1.0 - first * first ), 72.0 );
		silk += vec3( 0.60, 0.71, 1.0 ) * 0.19 * pow( saturate( 1.0 - second * second ), 19.0 );
		paint += cover * silk * mix( rimColor, vec3( 1.0 ), 0.6 );
	#endif
	#ifdef PAINT_EYE
		// The iris has colour, the white around it has none.
		float iris = smoothstep( 0.12, 0.4, max( diffuseColor.r, max( diffuseColor.g, diffuseColor.b ) ) - min( diffuseColor.r, min( diffuseColor.g, diffuseColor.b ) ) );
		paint += diffuseColor.rgb * iris * 0.35;
		#ifndef PROJECTED_IRIS
			// Plain eye maps use colour to distinguish the iris from the white.
			float glass = 1.0 - smoothstep( 0.3, 0.55, min( diffuseColor.r, min( diffuseColor.g, diffuseColor.b ) ) );
			vec3 mirrored = reflect( - geometryViewDir, nonPerturbedNormal );
			paint += glass * smoothstep( 0.972, 0.984, dot( mirrored, normalize( vec3( -0.26, 0.4, 0.88 ) ) ) );
			paint += glass * 0.5 * smoothstep( 0.99, 0.995, dot( mirrored, normalize( vec3( 0.3, -0.22, 0.92 ) ) ) );
		#endif
	#endif
	outgoingLight += paint * painted;
}
#ifdef PROJECTED_IRIS
	outgoingLight += mix( 0.68, 1.0, painted ) * irisReflection( irisSample, geometryViewDir, nonPerturbedNormal );
#endif
`;

/** What all materials of the stage share: how far the painted look is on, and the light behind her. */
export interface PaintBox {
  readonly painted: IUniform<number>;
  readonly rimColor: IUniform<Color>;
}

export function createPaintBox(): PaintBox {
  return { painted: { value: 1 }, rimColor: { value: new Color(1, 1, 1) } };
}

/** Layer the painted look over the material. An authored iris also works in Natural mode. */
export function paint(material: Material, role: string | undefined, box: PaintBox, irisCoordinates = false): void {
  if (!(material instanceof MeshStandardMaterial)) return;
  const { shade, edge, bleed = [1, 1, 1], rim, gloss, lift = 1, extra, portraitStep = 0.2 } =
    role && Object.hasOwn(PAINTS, role) ? PAINTS[role]! : PLAIN;
  const portrait = material.userData.psfnShading === 'portrait';
  const radius: unknown = material.userData.psfnIrisRadius;
  const iris = role === 'eye' && irisCoordinates && material.map && typeof radius === 'number'
    && radius > 0 && radius <= 0.4 ? radius : 0;
  // Keep the soft reflections in skin. A little less room light in the
  // shadows leaves the direction of the key visible on skin and fabric.
  const bounce = new Color(...shade);
  if (portrait && (role === 'skin' || role === 'cloth')) bounce.multiplyScalar(0.89);
  const own: Record<string, IUniform> = {
    stepWeight: { value: iris ? 0.28 : portrait ? portraitStep : 1 },
    gloss: { value: portrait && role === 'skin' ? 0.94 : gloss },
    shade: { value: bounce }, edge: { value: [...edge] }, bleed: { value: [...bleed] }, rim: { value: rim }, lift: { value: lift },
  };
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, own, box);
    if (iris) projectIris(shader, iris);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <lights_physical_pars_fragment>', `#include <lights_physical_pars_fragment>\n${LIGHT}`)
      .replace('#include <lights_physical_fragment>', `diffuseColor.rgb = mix( diffuseColor.rgb, pow( max( diffuseColor.rgb, 0.0 ), vec3( lift ) ), painted );\n#include <lights_physical_fragment>\n\tbroadNormal = normalize( mix( nonPerturbedNormal, normal, 0.35 ) );`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>\n\treflectedLight.indirectDiffuse *= mix( vec3( 1.0 ), shade, painted );\n\treflectedLight.indirectSpecular *= mix( 1.0, gloss, painted );\n\t#ifdef USE_CLEARCOAT\n\t\tclearcoatSpecularIndirect *= mix( 1.0, gloss, painted );\n\t#endif`)
      .replace('#include <opaque_fragment>', `${extra ? `#define PAINT_${extra}\n` : ''}${FINISH}\n#include <opaque_fragment>`);
  };
  material.customProgramCacheKey = () => `painted ${extra ?? ''}${iris ? ' iris' : ''}`;
}
