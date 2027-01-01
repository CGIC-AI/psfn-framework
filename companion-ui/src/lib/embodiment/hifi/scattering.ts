import { Mesh, MeshStandardMaterial, type Material, type Object3D } from 'three';
import { extend, swap } from './program.js';
import { measureShape } from './shape.js';

/**
 * What light does inside of her: it wanders through skin and comes out redder beside where it went in,
 * shines through ears, strands and loose cloth from behind, and bends on its way into an eye. The natural
 * look gets all of it. The painted one keeps its own steps of light and only takes what shines through.
 */

/** Runs once for every lamp. `lampColor` is its light before any shadow, `lampSeen` the share that arrives. */
export const INSIDE = /* glsl */`
vec3 lampColor;
float lampSeen;
/** Metres of her between the lamp and the far side of this place. Negative where nobody knows. */
float lampDeep;
/** The normal of the form alone, without the weave or the pores on it. */
vec3 formNormal;
#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
float depthInside( sampler2D depths, vec4 place ) {
  vec3 at = place.xyz / place.w;
  if ( ! inPicture( at ) ) return - 1.0;
  float turn = grain( gl_FragCoord.xy ) * 6.2831853, sum = 0.0;
  for ( int index = 0; index < 5; index ++ ) {
    vec2 way = disc( index, 5.0, turn ) * 0.004;
    sum += max( 0.0, at.z - unpackRGBAToDepth( textureLod( depths, at.xy + way / lampSpan.x, 0.0 ) ) );
  }
  return sum * 0.2 * lampSpan.y;
}
#endif
/** What is left of light from behind after that way, for three colours. It leaves on all sides, a little more straight ahead. */
vec3 shineThrough( vec3 thirst, vec3 normal, vec3 eye, vec3 lamp ) {
  if ( lampDeep < 0.0 ) return vec3( 0.0 );
  float away = smoothstep( - 0.25, 0.7, - dot( normal, lamp ) );
  return exp( - thirst * lampDeep ) * away * ( 0.6 + 0.9 * pow( saturate( dot( - eye, lamp ) ), 4.0 ) ) * lampColor;
}
`;

const SKIN = /* glsl */`
varying float vBend;
/** Light around a round body whose inside passes it on: a sharp cosine, blurred on the sphere (Hill and Pettineo). */
vec3 around( vec3 cosine, vec3 spread ) {
  vec3 sharp = 1.0 / max( spread * spread, vec3( 0.002 ) );
  vec3 once = exp( - sharp ), twice = once * once, small = 1.0 / sharp;
  vec3 scale = 1.0 + 2.0 * twice - small, bias = ( once - twice ) * small - twice;
  vec3 x = sqrt( max( 1.0 - scale, 0.0 ) ), x0 = 0.36 * cosine, x1 = x / 1.44, n = x0 + x1;
  vec3 soft = mix( saturate( cosine ), n * n / max( x, vec3( 1e-4 ) ), lessThanEqual( abs( x0 ), x1 ) );
  return scale * soft + bias;
}
void litSkin( const in IncidentLight lamp, const in vec3 eye, const in vec3 normal, const in PhysicalMaterial material, inout ReflectedLight light ) {
  // Red goes furthest and so sees the least of the pores.
  vec3 cosine = vec3( dot( normalize( mix( normal, formNormal, 0.8 ) ), lamp.direction ), dot( normalize( mix( normal, formNormal, 0.45 ) ), lamp.direction ), dot( normalize( mix( normal, formNormal, 0.25 ) ), lamp.direction ) );
  vec3 spread = min( vec3( 0.0052, 0.0026, 0.0016 ) * min( vBend, 110.0 ) + vec3( 0.1, 0.045, 0.03 ), vec3( 0.75, 0.5, 0.4 ) );
  // The edge of a shadow is such a border too: red reaches into it.
  vec3 border = pow( vec3( lampSeen ), vec3( 0.62, 0.95, 1.08 ) );
  light.directDiffuse += lampColor * border * around( cosine, spread ) * BRDF_Lambert( material.diffuseColor );
  PhysicalMaterial film = material;
  // Two films: oil, which shines, and the horn below it, which only gleams.
  film.roughness = clamp( material.roughness * 0.72, 0.18, 1.0 );
  vec3 oil = BRDF_GGX( lamp.direction, eye, normal, film );
  film.roughness = clamp( material.roughness * 1.25, 0.3, 1.0 );
  vec3 horn = BRDF_GGX( lamp.direction, eye, normal, film );
  light.directSpecular += saturate( dot( normal, lamp.direction ) ) * lamp.color * mix( horn, oil, 0.4 );
}
`;

const HAIR = /* glsl */`
vec3 strandWay;
float strandTone;
float ridge( float sine, float width ) { return exp( - sine * sine / ( width * width ) ); }
void litHair( const in IncidentLight lamp, const in vec3 eye, const in vec3 normal, const in PhysicalMaterial material, inout ReflectedLight light ) {
  float cosine = dot( normal, lamp.direction );
  // Between strands light goes around the head a little further than around a solid one.
  light.directDiffuse += lamp.color * pow2( saturate( ( cosine + 0.3 ) / 1.3 ) ) * 1.1 * BRDF_Lambert( material.diffuseColor );
  vec3 halfway = normalize( lamp.direction + eye );
  float shift = ( strandTone - 0.5 ) * 0.16;
  // The scales of a strand lie like tiles. They send the first light back towards the tip, and what has been inside towards the root.
  float first = ridge( dot( normalize( strandWay + normal * ( shift - 0.07 ) ), halfway ), 0.15 );
  float second = ridge( dot( normalize( strandWay + normal * ( shift + 0.16 ) ), halfway ), 0.27 );
  float front = smoothstep( - 0.1, 0.5, cosine );
  float skim = 0.35 + 0.65 * pow( 1.0 - saturate( dot( eye, halfway ) ), 3.0 );
  light.directSpecular += lamp.color * front * ( first * skim * 0.3 + second * 0.16 * sqrt( max( material.diffuseColor, 0.0 ) ) * ( 0.6 + 0.8 * strandTone ) );
}
`;

const CLOTH = /* glsl */`
/** Loose fibres stand off the surface and catch light at its edge. */
vec3 fuzz( vec3 normal, vec3 eye, vec3 lamp, vec3 body ) {
  float nl = saturate( dot( normal, lamp ) ), nv = saturate( dot( normal, eye ) );
  float sine = sqrt( max( 1.0 - pow2( dot( normal, normalize( lamp + eye ) ) ), 0.0078 ) );
  return mix( vec3( dot( body, vec3( 0.333 ) ) ), body, 0.6 ) * nl * sine * sine * sine * 0.8 / ( 4.0 * ( nl + nv - nl * nv ) + 0.05 );
}
`;

/** How far a picture on the iris moves when the light bends on its way in. It lies a little behind the cornea. */
const EYE_PARTS = /* glsl */`
varying vec3 vGaze;
float irisShare;
/** Shift of the texture for a step along the surface, from how both change towards the next pixel. */
vec2 shiftOf( vec3 way, vec3 place, vec2 at ) {
  vec3 px = dFdx( place ), py = dFdy( place );
  vec2 ux = dFdx( at ), uy = dFdy( at );
  vec3 up = cross( px, py );
  float size = dot( up, up );
  if ( size < 1e-20 ) return vec2( 0.0 );
  return ( ux * dot( cross( way, py ), up ) + uy * dot( cross( px, way ), up ) ) / size;
}
`;
const EYE_LOOK = /* glsl */`
#if defined( USE_MAP ) && ! defined( FLAT_SHADED )
  vec4 sampledDiffuseColor = texture2D( map, vMapUv );
  // The white lies on top. Only what is dark or has a colour is behind glass.
  float white = min( sampledDiffuseColor.r, min( sampledDiffuseColor.g, sampledDiffuseColor.b ) );
  irisShare = ( 1.0 - smoothstep( 0.2, 0.5, white ) ) * step( 0.5, dot( vGaze, vGaze ) );
  if ( irisShare > 0.0 ) {
    vec3 gaze = normalize( vGaze ), eye = normalize( vViewPosition );
    vec3 bent = refract( - eye, normalize( mix( gaze, normalize( vNormal ), 0.5 ) ), 1.0 / 1.376 );
    vec3 aside = bent - gaze * dot( bent, gaze );
    vec2 shift = shiftOf( aside / max( - dot( bent, gaze ), 0.4 ) * 0.0021 * irisShare, - vViewPosition, vMapUv );
    vec4 deeper = texture2D( map, vMapUv + clamp( shift, - 0.06, 0.06 ) );
    // Never fetch the white from beside the iris.
    sampledDiffuseColor = mix( sampledDiffuseColor, deeper, 1.0 - smoothstep( 0.3, 0.55, min( deeper.r, min( deeper.g, deeper.b ) ) ) );
  }
  diffuseColor *= sampledDiffuseColor;
#else
  #include <map_fragment>
#endif
`;
const EYE = /* glsl */`
/** The cornea gathers light on the far side of the iris, where it glows. */
vec3 caustic( vec3 lamp, vec3 normal, vec3 body ) {
  if ( irisShare <= 0.0 ) return vec3( 0.0 );
  vec3 gaze = normalize( vGaze );
  vec3 out_ = normal - gaze * dot( normal, gaze ), side = lamp - gaze * dot( lamp, gaze );
  float far = saturate( - dot( out_, side ) / max( length( side ), 0.05 ) * 3.5 );
  float colored = smoothstep( 0.08, 0.35, max( body.r, max( body.g, body.b ) ) - min( body.r, min( body.g, body.b ) ) );
  return body * colored * irisShare * smoothstep( 0.0, 0.5, dot( gaze, lamp ) ) * far * lampColor * mix( 1.0, lampSeen, 0.6 );
}
`;

/** What each kind of surface adds. Everything else she wears counts as cloth; metal and teeth stay solid. */
const KINDS: Readonly<Record<string, string>> = {
  skin: `
  float real = 1.0 - painted;
  if ( real > 0.0 ) {
    ReflectedLight deep = ReflectedLight( vec3( 0.0 ), vec3( 0.0 ), vec3( 0.0 ), vec3( 0.0 ) );
    litSkin( directLight, geometryViewDir, geometryNormal, material, deep );
    own.directDiffuse = mix( own.directDiffuse, deep.directDiffuse, real );
    own.directSpecular = mix( own.directSpecular, deep.directSpecular, real );
  }
  own.directDiffuse += shineThrough( vec3( 130.0, 330.0, 420.0 ), geometryNormal, geometryViewDir, directLight.direction ) * vec3( 1.0, 0.5, 0.36 ) * BRDF_Lambert( material.diffuseColor ) * 1.4;`,
  hair: `
  float real = 1.0 - painted;
  if ( real > 0.0 ) {
    ReflectedLight deep = ReflectedLight( vec3( 0.0 ), vec3( 0.0 ), vec3( 0.0 ), vec3( 0.0 ) );
    litHair( directLight, geometryViewDir, geometryNormal, material, deep );
    own.directDiffuse = mix( own.directDiffuse, deep.directDiffuse, real );
    own.directSpecular = mix( own.directSpecular, deep.directSpecular, real );
  }
  own.directDiffuse += shineThrough( vec3( 62.0, 72.0, 80.0 ), geometryNormal, geometryViewDir, directLight.direction ) * BRDF_Lambert( material.diffuseColor ) * ( 0.8 + 1.2 * strandTone );`,
  fur: `
  own.directDiffuse += shineThrough( vec3( 90.0, 145.0, 165.0 ), broadNormal, geometryViewDir, directLight.direction ) * vec3( 1.0, 0.84, 0.77 ) * BRDF_Lambert( material.diffuseColor ) * 1.5;
  own.directDiffuse += directLight.color * fuzz( geometryNormal, geometryViewDir, directLight.direction, material.diffuseColor ) * 0.3;`,
  cloth: `
  own.directDiffuse += directLight.color * fuzz( broadNormal, geometryViewDir, directLight.direction, material.diffuseColor ) * mix( 0.45, 0.25, painted );
  own.directDiffuse += shineThrough( vec3( 230.0, 260.0, 290.0 ), broadNormal, geometryViewDir, directLight.direction ) * BRDF_Lambert( material.diffuseColor ) * 0.6;`,
  eye: `
  own.directDiffuse += caustic( directLight.direction, formNormal, material.diffuseColor ) * mix( 0.9, 0.5, painted );
  // The key is a window or a lampshade, not a point. It makes the eye look alive, also under her hair. The painted look has sparkles of its own.
  if ( lampDeep >= 0.0 ) own.directSpecular += ( 1.0 - painted ) * lampColor * ( 0.4 + 0.6 * lampSeen ) * irisShare * 0.3
    * smoothstep( 0.984, 0.991, dot( reflect( - geometryViewDir, formNormal ), directLight.direction ) );`,
};
const PARTS: Readonly<Record<string, string>> = { skin: SKIN, hair: HAIR, fur: CLOTH, cloth: CLOTH, eye: EYE };

const STRANDS = /* glsl */`
  strandTone = smoothstep( 0.2, 0.9, dot( diffuseColor.rgb, vec3( 0.333 ) ) );
  // Strands hang down over the head, unless the model knows better. At their tips it often does not.
  vec3 hanging = vec3( viewMatrix[ 0 ].y, viewMatrix[ 1 ].y, viewMatrix[ 2 ].y );
  strandWay = hanging - broadNormal * dot( hanging, broadNormal ) + 1e-4;
  #ifdef USE_ANISOTROPY
    if ( dot( material.anisotropyB, material.anisotropyB ) > 0.01 ) strandWay = material.anisotropyB;
  #endif
  strandWay = normalize( strandWay );
`;

/** Gives the surfaces of a figure what light does inside of them. */
export function letLightIn(root: Object3D, roles: Readonly<Record<string, string>>): void {
  const done = new Set<Material>();
  root.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    for (const material of [object.material].flat() as Material[]) {
      const role = roles[material.name] ?? 'cloth';
      measureShape(object.geometry, role);
      if (done.has(material) || !(material instanceof MeshStandardMaterial)) continue;
      done.add(material);
      if (KINDS[role]) enrich(material, role);
    }
  });
}

function enrich(material: Material, role: string): void {
  extend(material, `inside ${role}`, (shader) => {
    const { vertexShader } = shader;
    if (role === 'skin') shader.vertexShader = swap(vertexShader, 'void main() {', 'attribute float bend;\nvarying float vBend;\nvoid main() {\n\tvBend = bend;');
    if (role === 'eye') {
      shader.vertexShader = swap(swap(vertexShader, 'void main() {', 'attribute vec3 gaze;\nvarying vec3 vGaze;\nvoid main() {'), '#include <skinnormal_vertex>', `#include <skinnormal_vertex>
	#ifdef USE_SKINNING
		vGaze = normalMatrix * ( skinMatrix * vec4( gaze, 0.0 ) ).xyz;
	#else
		vGaze = normalMatrix * gaze;
	#endif`);
    }
    let fragment = swap(shader.fragmentShader, '#define RE_Direct RE_Direct_Painted', `#define RE_Direct RE_Direct_Painted
${PARTS[role]!}
void RE_Direct_Inside( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
  ReflectedLight own = ReflectedLight( vec3( 0.0 ), vec3( 0.0 ), vec3( 0.0 ), vec3( 0.0 ) );
  RE_Direct_Painted( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, own );${KINDS[role]!}
  reflectedLight.directDiffuse += own.directDiffuse;
  reflectedLight.directSpecular += own.directSpecular;
}
#undef RE_Direct
#define RE_Direct RE_Direct_Inside`);
    if (role === 'hair') fragment = swap(fragment, 'formNormal = nonPerturbedNormal;', `formNormal = nonPerturbedNormal;${STRANDS}`);
    if (role === 'eye') fragment = swap(swap(fragment, '#include <lights_physical_pars_fragment>', `${EYE_PARTS}#include <lights_physical_pars_fragment>`), '#include <map_fragment>', EYE_LOOK);
    // Under lids and lashes an eye mirrors less of the room than a free ball would, and a pupil has to stay dark.
    if (role === 'eye') fragment = swap(fragment, '#include <aomap_fragment>', '#include <aomap_fragment>\n\t#ifdef USE_CLEARCOAT\n\t\tclearcoatSpecularIndirect *= 0.6;\n\t#endif');
    shader.fragmentShader = fragment;
  });
}
