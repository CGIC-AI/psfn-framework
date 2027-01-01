import type { Material } from 'three';

type Shader = Parameters<Material['onBeforeCompile']>[0];

// The authored primitive faces +Z in bind space. Its _PSFN_IRIS attribute
// gives positions relative to the iris in units of its three radii. W is
// the depth / width ratio, signed by eye. The bone moves the eye and the
// lens together, so glances need no CPU updates or extra transparent shell.
const VARYINGS = /* glsl */`
varying vec4 irisPoint;
varying vec3 irisView;
`;

const VIEW = /* glsl */`
mat3 eyeFrame = mat3( modelViewMatrix );
#ifdef USE_SKINNING
    eyeFrame *= mat3( skinMatrix );
#endif
irisPoint = _psfn_iris;
irisView = ( isOrthographic ? vec3( 0., 0., 1. ) : -mvPosition.xyz ) * eyeFrame;
`;

const PROJECTION = /* glsl */`
#define PROJECTED_IRIS
uniform float irisRadius;
vec2 irisUv() {
    // Closest point on this viewing ray to the centre of a shallow
    // ellipsoid. Rotate the projected disc into texture coordinates.
    vec3 view = irisView;
    view.z /= max( abs( irisPoint.w ), 0.01 );
    vec3 ray = normalize( view );
    vec3 disc = irisPoint.xyz - ray * dot( ray, irisPoint.xyz );
    vec3 front = vec3( 0., 0., 1. );
    // The pupil appears slightly nearer the surface than the limbus.
    disc -= 0.24 * max( 1.0 - length( disc ), 0.0 ) * ( front - ray.z * ray );
    disc -= ( front + ray ) * ( disc.z / max( 1.0 + ray.z, 0.05 ) );
    float r = length( disc.xy );
    vec2 uv = disc.xy * vec2( 1., -1. ) * ( 1.0 + 0.044 * r * r ) / 1.044;
    uv.x += sign( irisPoint.w ) * 0.025 * max( 1.0 - r, 0.0 );
    // Lookups outside the disc stay in the surrounding white. Tiling
    // off the edge of the image would draw a second pupil at a glance.
    return vec2( 0.5 ) + irisRadius * uv / max( 1.0, length( uv ) / 1.2 );
}

float irisReflection( vec2 sampleUv, vec3 view, vec3 normal ) {
    // Keep the corneal return inside the limbus. At a grazing angle
    // the reflection on the globe would slide onto the white. Follow
    // the curve of the projected lens there, with a softer falloff.
    vec2 disc = ( sampleUv - 0.5 ) / irisRadius;
    vec2 tilt = normalize( irisView ).xy * vec2( 1., -1. );
    vec3 mirrored = reflect( -view, normal );
    float glint = smoothstep( 0.975, 0.988, dot( mirrored, normalize( vec3( -0.24, 0.36, 0.9 ) ) ) );
    glint += 0.44 * smoothstep( 0.992, 0.997, dot( mirrored, normalize( vec3( 0.23, -0.1, 0.96 ) ) ) );
    vec2 spot = disc - ( vec2( -0.14, -0.25 ) + 0.32 * tilt );
    spot.x *= 1.0 - 0.37 * abs( tilt.x );
    float key = 1.14 * ( 1.0 - smoothstep( 0.07, 0.18, length( spot ) ) );
    return ( 1.0 - smoothstep( 0.8, 0.98, length( disc ) ) ) *
        mix( glint, key, smoothstep( 0.05, 0.37, length( tilt ) ) );
}
`;

/** Share the optical projection across pigment and gloss, in either lighting mode. */
export function projectIris(shader: Shader, radius: number): void {
  shader.uniforms.irisRadius = { value: radius };
  shader.vertexShader = shader.vertexShader
    .replace('#include <uv_pars_vertex>', `#include <uv_pars_vertex>\nattribute vec4 _psfn_iris;\n${VARYINGS}`)
    .replace('#include <project_vertex>', `#include <project_vertex>\n${VIEW}`);
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <uv_pars_fragment>', `#include <uv_pars_fragment>\n${VARYINGS}\n${PROJECTION}`)
    .replace('#include <map_fragment>', 'vec2 irisSample = irisUv();\n#define vMapUv irisSample\n#include <map_fragment>\n#undef vMapUv')
    .replace('#include <roughnessmap_fragment>', '#define vRoughnessMapUv irisSample\n#include <roughnessmap_fragment>\n#undef vRoughnessMapUv');
}
