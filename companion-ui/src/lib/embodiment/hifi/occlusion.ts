import {
  DepthTexture, HalfFloatType, Mesh, MeshNormalMaterial, NearestFilter, UnsignedIntType, Vector2, Vector4, WebGLRenderTarget,
  type Material, type MeshStandardMaterial, type Object3D, type PerspectiveCamera, type WebGLRenderer,
} from 'three';
import { screenSheet } from '../backdrop.js';
import { GRAIN, swap, type Shared } from './program.js';

/**
 * How much of its surroundings every place of her sees. It is measured before she is drawn, from a small
 * picture of her depth, so that each material can take it from the light that comes from everywhere and
 * leave the lamps alone. Whoever looks it up compares depths, so hair in front of a wall keeps clean edges.
 */

/** As far as something can still take light away, in metres. */
const REACH = 0.24;
/** More than what is measured. It sees only what the camera sees, and nothing of what stands outside of her. */
const STRENGTH = 1.9;
/** How open she is on average. Where nobody measures, she loses her creases, but does not become brighter all over. */
const USUAL = 0.8;

/** Fetches the four measured places around a pixel and trusts those that are as far away as it is itself. */
export const LOOK_UP_AIR = /* glsl */`
uniform sampler2D air;
uniform vec2 airSize;
uniform float airShare;
float openness( float away ) {
  if ( airShare <= 0.0 ) return ${USUAL.toFixed(4)};
  vec2 at = gl_FragCoord.xy / airSize * vec2( textureSize( air, 0 ) ) - 0.5;
  ivec2 first = ivec2( floor( at ) ), last = textureSize( air, 0 ) - 1;
  vec2 part = fract( at );
  vec2 sum = vec2( 0.0 );
  for ( int index = 0; index < 4; index ++ ) {
    ivec2 corner = ivec2( index & 1, index >> 1 );
    vec2 place = texelFetch( air, clamp( first + corner, ivec2( 0 ), last ), 0 ).rg;
    vec2 near = mix( 1.0 - part, part, vec2( corner ) );
    float weight = ( near.x * near.y + 0.01 ) / ( 0.002 + abs( place.g - away ) );
    sum += vec2( place.r, 1.0 ) * weight;
  }
  return mix( 1.0, pow( sum.x / sum.y, ${STRENGTH} ), airShare );
}
/** Pale surfaces throw light into their own creases, in their own colour (Jimenez and others, 2016). In full it makes skin look sore. */
vec3 openColors( float open, vec3 body ) {
  body = mix( vec3( dot( body, vec3( 0.333 ) ) ), body, 0.45 );
  vec3 a = 2.0404 * body - 0.3324, b = - 4.7951 * body + 0.6417, c = 2.7552 * body + 0.6903;
  return max( vec3( open ), ( ( open * a + b ) * open + c ) * open );
}
`;

const PLACES = /* glsl */`
uniform highp sampler2D depths;
uniform vec4 lens;
uniform vec2 range;
varying vec2 vAt;
float awayAt( float depth ) { return range.x * range.y / ( range.y - depth * ( range.y - range.x ) ); }
`;

/** Ground-truth ambient occlusion: how far the horizon is open along a few lines through every place. */
const MEASURE = /* glsl */`
uniform sampler2D normals;
uniform vec2 size;
uniform int lines;
${PLACES}${GRAIN}
vec3 placeAt( vec2 at ) {
  float away = awayAt( textureLod( depths, at, 0.0 ).r );
  return vec3( ( at * 2.0 - 1.0 + lens.zw ) * lens.xy * away, - away );
}
void main() {
  float depth = textureLod( depths, vAt, 0.0 ).r;
  if ( depth >= 1.0 ) { gl_FragColor = vec4( 1.0, 1000.0, 0.0, 1.0 ); return; }
  vec3 here = placeAt( vAt );
  vec3 normal = normalize( textureLod( normals, vAt, 0.0 ).xyz * 2.0 - 1.0 );
  vec3 eye = normalize( - here );
  // Half floats hold depth in steps of a millimetre or two, hence the small step off the surface.
  here += normal * 0.0012;
  float wide = min( ${REACH} / ( lens.y * - here.z ) * 0.5, 0.25 );
  float turn = grain( gl_FragCoord.xy ), start = fract( turn * 7.13 + 0.37 );
  float open = 0.0;
  for ( int line = 0; line < lines; line ++ ) {
    float angle = ( float( line ) + turn ) * 3.14159265 / float( lines );
    vec2 along = vec2( cos( angle ), sin( angle ) );
    vec3 flat_ = vec3( along, 0.0 );
    vec3 tangent = flat_ - dot( flat_, eye ) * eye;
    vec3 axis = normalize( cross( flat_, eye ) );
    vec3 bent = normal - axis * dot( normal, axis );
    float much = length( bent );
    float tilt = sign( dot( tangent, bent ) ) * acos( clamp( dot( bent, eye ) / max( much, 1e-4 ), - 1.0, 1.0 ) );
    vec2 horizon = vec2( - 1.0 );
    for ( int side = 0; side < 2; side ++ ) {
      float way = side == 0 ? 1.0 : - 1.0;
      for ( int index = 0; index < 6; index ++ ) {
        float far = ( float( index ) + start ) / 6.0;
        far = far * far + 1.5 / ( wide * size.y );
        vec3 there = placeAt( vAt + way * along * wide * far * vec2( size.y / size.x, 1.0 ) ) - here;
        float distance_ = max( length( there ), 1e-5 );
        // What is far in front does not belong to the same crease. It fades out instead of throwing a halo.
        float counts = clamp( 1.6 - distance_ / ${REACH} * 1.6, 0.0, 1.0 );
        float high = mix( - 1.0, dot( there, eye ) / distance_, counts );
        // A strand is thin: behind it the horizon opens again.
        horizon[ side ] = high > horizon[ side ] ? high : mix( horizon[ side ], high, 0.12 );
      }
    }
    vec2 ends = vec2( - acos( clamp( horizon.y, - 1.0, 1.0 ) ), acos( clamp( horizon.x, - 1.0, 1.0 ) ) );
    ends = tilt + clamp( ends - tilt, - 1.5707963, 1.5707963 );
    vec2 arcs = - cos( 2.0 * ends - tilt ) + cos( tilt ) + 2.0 * ends * sin( tilt );
    open += much * 0.25 * ( arcs.x + arcs.y );
  }
  gl_FragColor = vec4( clamp( open / float( lines ), 0.0, 1.0 ), - here.z, 0.0, 1.0 );
}`;

/** Takes the grain out, but never across an edge. */
const CALM = /* glsl */`
uniform sampler2D air;
uniform ivec2 way;
varying vec2 vAt;
void main() {
  ivec2 at = ivec2( gl_FragCoord.xy ), last = textureSize( air, 0 ) - 1;
  vec2 here = texelFetch( air, at, 0 ).rg;
  vec2 sum = vec2( here.r, 1.0 );
  if ( here.g < 999.0 ) for ( int index = - 3; index <= 3; index ++ ) {
    if ( index == 0 ) continue;
    vec2 there = texelFetch( air, clamp( at + way * index, ivec2( 0 ), last ), 0 ).rg;
    float weight = exp( - float( index * index ) / 9.0 ) * max( 0.0, 1.0 - abs( there.g - here.g ) / ( 0.004 + 0.003 * float( abs( index ) ) ) );
    sum += vec2( there.r, 1.0 ) * weight;
  }
  gl_FragColor = vec4( sum.x / sum.y, here.g, 0.0, 1.0 );
}`;

/** Draws the normal of a material, and leaves out what its picture leaves out: fur and lace are mostly holes. */
function shapeOf(source: MeshStandardMaterial): MeshNormalMaterial {
  const shape = new MeshNormalMaterial({ side: source.side, flatShading: source.flatShading });
  const { map, alphaTest } = source;
  if (!map || alphaTest <= 0) return shape;
  shape.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, { leaf: { value: map }, cut: { value: alphaTest } });
    shader.vertexShader = swap(swap(shader.vertexShader, 'void main() {', 'varying vec2 vLeaf;\nvoid main() {\n\tvLeaf = uv;'), '#define NORMAL', '#define NORMAL\n#define LEAF');
    shader.fragmentShader = swap(shader.fragmentShader, 'void main() {', 'uniform sampler2D leaf;\nuniform float cut;\nvarying vec2 vLeaf;\nvoid main() {\n\tif ( texture2D( leaf, vLeaf ).a < cut ) discard;');
  };
  shape.customProgramCacheKey = () => 'leaf';
  return shape;
}

export class Occlusion {
  private readonly shape = new WebGLRenderTarget(1, 1, {
    minFilter: NearestFilter, magFilter: NearestFilter, depthTexture: new DepthTexture(1, 1, UnsignedIntType),
  });
  private readonly raw = airTarget();
  private readonly calm = airTarget();
  private readonly measure = screenSheet({
    depths: { value: this.shape.depthTexture }, normals: { value: this.shape.texture }, lens: { value: new Vector4() }, range: { value: new Vector2() },
    size: { value: new Vector2() }, lines: { value: 3 },
  }, MEASURE);
  private readonly smooth = screenSheet({ air: { value: null }, way: { value: [1, 0] } }, CALM);
  private readonly shapes = new Map<Material, MeshNormalMaterial>();
  private readonly size = new Vector2();
  /** Less on a card that is slow. 0 leaves it out. */
  detail = 2;

  constructor(private readonly renderer: WebGLRenderer, private readonly shared: Shared) {}

  /** Prepares what a figure needs to be measured. */
  add(materials: Iterable<Material>): void {
    for (const material of materials) {
      if (this.shapes.has(material)) continue;
      const shape = shapeOf(material as MeshStandardMaterial);
      this.shapes.set(material, shape);
      material.addEventListener('dispose', () => { shape.dispose(); this.shapes.delete(material); });
    }
  }

  /** Measures her as this camera sees her. Everything that is not hers is as open as the sky. */
  draw(root: Object3D, camera: PerspectiveCamera): void {
    const { renderer, shape, raw, calm, shared, measure, smooth, size } = this;
    if (this.detail === 0) { shared.airShare.value = 0; return; }
    const before = renderer.getRenderTarget();
    if (before) size.set(before.width, before.height); else renderer.getDrawingBufferSize(size);
    shared.airSize.value.copy(size);
    const [width, height] = [Math.max(1, Math.ceil(size.x / 2)), Math.max(1, Math.ceil(size.y / 2))];
    for (const target of [shape, raw, calm]) target.setSize(width, height);
    const { elements } = camera.projectionMatrix;
    (measure.material.uniforms.lens!.value as Vector4).set(1 / elements[0]!, 1 / elements[5]!, elements[8]!, elements[9]!);
    (measure.material.uniforms.range!.value as Vector2).set(camera.near, camera.far);
    (measure.material.uniforms.size!.value as Vector2).set(width, height);
    measure.material.uniforms.lines!.value = this.detail === 2 ? 3 : 2;
    renderer.setRenderTarget(shape);
    renderer.clear();
    this.inShape(root, () => { renderer.render(root, camera); });
    this.pass(measure, raw, camera);
    for (const [from, to, way] of [[raw, calm, [1, 0]], [calm, raw, [0, 1]]] as const) {
      smooth.material.uniforms.air!.value = from.texture;
      smooth.material.uniforms.way!.value = way;
      this.pass(smooth, to, camera);
    }
    renderer.setRenderTarget(before);
    shared.air.value = raw.texture;
    shared.airShare.value = 1;
  }

  /** Every program of this, before the first picture needs it. */
  compile(root: Object3D, camera: PerspectiveCamera): void {
    const { renderer } = this;
    renderer.setRenderTarget(this.shape);
    this.inShape(root, () => { renderer.compile(root, camera); });
    renderer.setRenderTarget(this.raw);
    for (const sheet of [this.measure, this.smooth]) renderer.compile(sheet, camera);
    renderer.setRenderTarget(null);
  }

  dispose(): void {
    for (const target of [this.shape, this.raw, this.calm]) target.dispose();
    for (const shape of this.shapes.values()) shape.dispose();
    for (const { geometry, material } of [this.measure, this.smooth]) { geometry.dispose(); material.dispose(); }
  }

  private pass(sheet: ReturnType<typeof screenSheet>, target: WebGLRenderTarget, camera: PerspectiveCamera): void {
    this.renderer.setRenderTarget(target);
    this.renderer.render(sheet, camera);
  }

  /** Her materials are changed for a moment. Drawing her alone keeps floor, wall and lamps out of it. */
  private inShape(root: Object3D, draw: () => void): void {
    const worn: [Mesh, Material | Material[]][] = [];
    root.traverse((object) => {
      if (!(object instanceof Mesh)) return;
      const own = object.material as Material | Material[];
      const shaped = Array.isArray(own) ? own.map(one => this.shapes.get(one) ?? one) : this.shapes.get(own) ?? own;
      worn.push([object, own]);
      object.material = shaped;
    });
    try { draw(); } finally { for (const [mesh, material] of worn) mesh.material = material; }
  }
}

function airTarget(): WebGLRenderTarget {
  return new WebGLRenderTarget(1, 1, { type: HalfFloatType, minFilter: NearestFilter, magFilter: NearestFilter, depthBuffer: false });
}
