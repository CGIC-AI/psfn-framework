import { Matrix3, Vector2, Vector4, type DepthTexture, type IUniform, type Material, type Texture, type WebGLProgramParametersWithUniforms } from 'three';

/** What the shaders of the `ultra` quality share. Every value changes in place, so none needs another program. */
export interface Shared {
  /** The depth seen from the key and from the strongest rim, compared by the graphics card itself. */
  readonly keyShadow: IUniform<DepthTexture | null>;
  readonly rimShadow: IUniform<DepthTexture | null>;
  /** Turns a direction in the room into one as the lamp sees it. */
  readonly keyAxes: IUniform<Matrix3>;
  readonly rimAxes: IUniform<Matrix3>;
  /** How wide and how deep the picture is that a lamp takes of her, in metres, and the size of one of its pixels. */
  readonly lampSpan: IUniform<Vector4>;
  /** Width of each lamp for every metre it is away: what makes a shadow soft. */
  readonly lampWidth: IUniform<Vector2>;
  /** How many looks for what throws a shadow, and how many to find its edge. */
  readonly seeks: IUniform<number>;
  readonly tries: IUniform<number>;
  /** How open every place of her is to its surroundings, and how far away it is. */
  readonly air: IUniform<Texture | null>;
  readonly airSize: IUniform<Vector2>;
  /** 0 where nobody has measured it for this picture; then every place is as open as she usually is. */
  readonly airShare: IUniform<number>;
}

export function createShared(): Shared {
  return {
    keyShadow: { value: null }, rimShadow: { value: null }, keyAxes: { value: new Matrix3() }, rimAxes: { value: new Matrix3() },
    lampSpan: { value: new Vector4(1, 1, 1, 0) }, lampWidth: { value: new Vector2(0.08, 0.08) }, seeks: { value: 12 }, tries: { value: 24 },
    air: { value: null }, airSize: { value: new Vector2(1, 1) }, airShare: { value: 0 },
  };
}

type Edit = (shader: WebGLProgramParametersWithUniforms) => void;

/** Lets a material go through one more change of its shader, after those it already has. */
export function extend(material: Material, key: string, edit: Edit): void {
  // three's own default leans on `this`, so both are called as the methods they are.
  const before = material.onBeforeCompile;
  const named = material.customProgramCacheKey;
  // Without a name of its own the default key is the text of onBeforeCompile, which would be this wrapper for everybody.
  const own = Object.hasOwn(material, 'customProgramCacheKey') ? null : before.toString();
  material.customProgramCacheKey = () => `${own ?? named.call(material)} | ${key}`;
  material.onBeforeCompile = (shader, renderer) => {
    before.call(material, shader, renderer);
    edit(shader);
  };
}

/** Like `replace`, but a text that is not there is a mistake, not a silent loss of a feature. */
export function swap(source: string, part: string, next: string): string {
  if (!source.includes(part)) throw new Error(`The shader has changed: "${part.slice(0, 60)}" is gone.`);
  return source.replace(part, () => next);
}

/** Chance that is the same for a pixel in every picture: its grain does not crawl, and neighbours differ as much as they can. */
export const GRAIN = /* glsl */`
float grain( vec2 at ) { return fract( 52.9829189 * fract( dot( at, vec2( 0.06711056, 0.00583715 ) ) ) ); }
/** The mean of a pixel and its neighbours, which the card works out together anyway: a quarter of the grain. */
float quiet( float value ) {
  vec2 odd = vec2( ivec2( gl_FragCoord.xy ) & 1 ) - 0.5;
  return clamp( value - dFdx( value ) * odd.x - dFdy( value ) * odd.y, 0.0, 1.0 );
}
/** Whether a lamp sees this place. Asked this way round it is also false where a mesh without normals has no place at all. */
bool inPicture( vec3 at ) { return all( greaterThan( at, vec3( 0.0 ) ) ) && all( lessThan( at, vec3( 1.0 ) ) ); }
vec2 disc( int index, float count, float turn ) {
  float angle = float( index ) * 2.39996323 + turn;
  return sqrt( ( float( index ) + 0.5 ) / count ) * vec2( cos( angle ), sin( angle ) );
}
`;
