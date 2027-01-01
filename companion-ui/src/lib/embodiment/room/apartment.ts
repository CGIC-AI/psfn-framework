import {
  Box3, Color, DoubleSide, FrontSide, Group, LinearFilter, LinearMipmapLinearFilter, Matrix4, Mesh, NoColorSpace, PlaneGeometry,
  Quaternion, ShaderMaterial, SRGBColorSpace, Texture, Vector2, Vector3, Vector4, type BufferGeometry, type Camera, type IUniform, type Material,
} from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { STAGE_LIGHTS, type Daylight, type StageLight } from '../scene.js';

export interface Apartment {
  /** Everything of the room, in metres around her. */
  readonly root: Group;
  setLight(light: Daylight): void;
  /** Called before a picture is drawn: hides what stands between the camera and her. True if something changed. */
  look(camera: Camera, dt: number): boolean;
  /** Shows the whole room while `draw` runs, as somebody at `eye` sees it who stands in it. */
  whole(draw: () => void, eye: Vector3): void;
  dispose(): void;
}

type Rgb = readonly [number, number, number];

/** The baked parts of the light. Each picture holds light alone, without the colour of what it falls on. */
const PARTS = {
  sky: new URL('./light-sky.webp', import.meta.url),
  highSun: new URL('./light-high-sun.webp', import.meta.url),
  lowSun: new URL('./light-low-sun.webp', import.meta.url),
  lamp: new URL('./light-lamp.webp', import.meta.url),
  pendant: new URL('./light-pendant.webp', import.meta.url),
} as const;
type Part = keyof typeof PARTS;
const PART_NAMES = Object.keys(PARTS) as Part[];
const SURFACE = new URL('./surface.webp', import.meta.url);
const SHAPES = new URL('./apartment.glb', import.meta.url);

/** What a mood takes of every part of the light, and what is outside the window. */
interface Mood {
  readonly parts: Readonly<Record<Part, Rgb>>;
  readonly outside: Readonly<Record<(typeof OUTSIDE)[number], Rgb>>;
}

/** The view, from top to bottom. `sun` glows around the place where it stands, `lit` is the light in far windows. */
const OUTSIDE = ['zenith', 'horizon', 'sun', 'cloud', 'far', 'near', 'trees', 'lit'] as const;

const NONE: Rgb = [0, 0, 0];
const MOODS: Readonly<Record<StageLight, Mood>> = {
  day: {
    parts: { sky: [2.72, 2.86, 3.06], highSun: [1.55, 1.44, 1.28], lowSun: NONE, lamp: NONE, pendant: NONE },
    outside: {
      zenith: [0.3, 0.58, 0.95], horizon: [0.84, 0.93, 1], sun: [0.1, 0.09, 0.06], cloud: [1, 1, 1],
      far: [0.7, 0.8, 0.92], near: [0.62, 0.7, 0.8], trees: [0.42, 0.55, 0.42], lit: NONE,
    },
  },
  sunset: {
    parts: { sky: [1.55, 1.28, 1.36], highSun: NONE, lowSun: [1.45, 0.9, 0.6], lamp: NONE, pendant: NONE },
    outside: {
      zenith: [0.36, 0.38, 0.68], horizon: [1, 0.62, 0.44], sun: [0.45, 0.22, 0.08], cloud: [1, 0.68, 0.56],
      far: [0.8, 0.5, 0.5], near: [0.46, 0.31, 0.42], trees: [0.24, 0.18, 0.24], lit: [0.9, 0.6, 0.34],
    },
  },
  evening: {
    parts: { sky: [0.46, 0.52, 0.74], highSun: NONE, lowSun: NONE, lamp: [0.59, 0.44, 0.288], pendant: [2.6, 1.92, 1.27] },
    outside: {
      zenith: [0.03, 0.07, 0.24], horizon: [0.24, 0.31, 0.56], sun: [0.18, 0.08, 0.06], cloud: [0.2, 0.24, 0.45],
      far: [0.12, 0.17, 0.35], near: [0.045, 0.07, 0.17], trees: [0.014, 0.026, 0.055], lit: [1, 0.68, 0.34],
    },
  },
  night: {
    parts: { sky: [0.1, 0.135, 0.25], highSun: NONE, lowSun: NONE, lamp: [0.6, 0.445, 0.29], pendant: [1.05, 0.8, 0.54] },
    outside: {
      zenith: [0.005, 0.009, 0.032], horizon: [0.04, 0.05, 0.115], sun: NONE, cloud: [0.03, 0.036, 0.075],
      far: [0.022, 0.03, 0.07], near: [0.008, 0.012, 0.032], trees: [0.003, 0.005, 0.012], lit: [0.95, 0.6, 0.28],
    },
  },
};

/** How bright a shade looks next to the light it gives. */
const GLOW = { lamp: 2.6, pendant: 0.5 } as const;

type Side = 'left' | 'right' | 'back' | 'front';
type Pair = readonly [number, number];

/** What the shapes file tells about the room besides its shapes. A window is: from, to along its wall, bottom, top. */
interface Plan {
  /** The light a full texel of every picture stands for, and how much its colours are exaggerated. */
  readonly light: Readonly<Record<Part, number>>;
  readonly vivid: number;
  readonly walls: Readonly<Record<Side | 'high', number>>;
  readonly reveal: number;
  readonly windows: Readonly<Record<'back' | 'left', readonly [number, number, number, number]>>;
  readonly lamps: Readonly<Record<'lamp' | 'pendant', Rgb>>;
  /** Where the light of a place on the floor is kept: a start, the way for a metre of x, and for one of z, which counts less from `knee` on. */
  readonly floor: {
    readonly light: readonly [Pair, Pair, Pair];
    readonly knee: number;
    readonly sparse: number;
    /** Where the boards end at each wall, and where the floor in front of it is free. */
    readonly edge: Readonly<Record<Side, number>>;
    readonly clear: Readonly<Record<Side, number>>;
  };
}

/** Chance without sines, so that every graphics card draws the same city. */
const chance = /* glsl */`
float chance( vec2 p ) {
  vec3 q = fract( p.xyx * 0.1031 );
  q += dot( q, q.yzx + 33.33 );
  return fract( ( q.x + q.y ) * q.z );
}`;

/** Breaks the last step of a gradient into grain that nobody sees. Only for the screen; a float target needs none. */
const finish = /* glsl */`
#include <tonemapping_fragment>
#include <colorspace_fragment>
#ifdef TONE_MAPPING
  gl_FragColor.rgb += ( chance( gl_FragCoord.xy ) + chance( gl_FragCoord.yx + 71.0 ) - 1.0 ) / 255.0;
#endif`;

const vertex = /* glsl */`
attribute vec2 uv1;
attribute vec4 color;
varying vec2 vSurface;
varying vec2 vLight;
varying vec4 vTint;
#ifdef FLOOR
uniform mat4 toRoom;
uniform vec3 eye;
varying vec3 vPlace;
varying vec3 vRay;
#endif
void main() {
  vSurface = uv;
  vLight = uv1;
  // Colours are stored as square roots, as light is.
  vTint = vec4( color.rgb * color.rgb, color.a );
  gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
#ifdef FLOOR
  vPlace = ( toRoom * ( modelMatrix * vec4( position, 1.0 ) ) ).xyz;
  vRay = vPlace - eye;
#endif
}`;

const fragment = /* glsl */`
uniform sampler2D surface;
${PART_NAMES.map(name => `uniform sampler2D ${name}Map; uniform vec3 ${name};`).join('\n')}
uniform vec3 glow;
uniform float seen, vivid;
varying vec2 vSurface;
varying vec2 vLight;
varying vec4 vTint;
${chance}
vec3 part( sampler2D map, vec3 tint, vec2 at ) {
  if ( tint.r + tint.g + tint.b == 0.0 ) return vec3( 0.0 );
  vec3 root = texture2D( map, at ).rgb;
  // Its colour is stored stronger than it is, which leaves less of the coding error here.
  root = mix( vec3( dot( root, vec3( 0.299, 0.587, 0.114 ) ) ), root, vivid );
  return root * root * tint;
}
#ifdef FLOOR
uniform vec3 horizon, lampGlow, pendantGlow, lampAt, pendantAt;
uniform vec4 windowBack, windowLeft, within;
uniform vec2 walls, floorLight[ 3 ], floorKnee;
varying vec3 vPlace;
varying vec3 vRay;
/** Where the light of this place is kept. Outside of the part that counts it is the light at its edge. */
vec2 lightAt() {
  vec2 at = clamp( vPlace.xz, within.xy, within.zw );
  return floorLight[ 0 ] + at.x * floorLight[ 1 ] + ( min( at.y, floorKnee.x ) + max( at.y - floorKnee.x, 0.0 ) * floorKnee.y ) * floorLight[ 2 ];
}
/** A window with soft edges: from, to, bottom, top. */
float pane( vec2 at, vec4 edge, vec2 blur ) {
  vec2 inside = smoothstep( edge.xz - blur, edge.xz + blur, at ) - smoothstep( edge.yw - blur, edge.yw + blur, at );
  return inside.x * inside.y;
}
float bulb( vec3 at, vec3 ray, float size ) {
  vec3 way = at - vPlace;
  float along = max( dot( way, ray ), 0.0 ), wide = size + 0.13 * along;
  vec3 miss = way - ray * along;
  return size / wide * exp( - dot( miss, miss ) / ( wide * wide ) );
}
/** Windows and lamps in the oiled wood: hardly there from above, a soft gleam at a low angle. */
vec3 gleam() {
  vec3 ray = normalize( vRay );
  float mirror = 0.03 + 0.42 * pow( 1.0 + ray.y, 5.0 );
  ray.y = - ray.y;
  vec2 far = max( ( walls - vPlace.zx ) / min( ray.zx, - 0.001 ), 0.0 );
  // Only what goes towards a wall can meet its window.
  vec2 meets = step( ray.zx, vec2( - 0.001 ) );
  float panes = meets.x * pane( vPlace.xy + ray.xy * far.x, windowBack, vec2( 0.09, 0.2 ) * ( 0.4 + far.x ) )
    + meets.y * pane( vPlace.zy + ray.zy * far.y, windowLeft, vec2( 0.09, 0.2 ) * ( 0.4 + far.y ) );
  return mirror * ( horizon * panes * 2.0 + lampGlow * bulb( lampAt, ray, 0.17 ) * 3.0 + pendantGlow * bulb( pendantAt, ray, 0.2 ) * 3.0 );
}
#endif
void main() {
#ifdef FLOOR
  vec2 at = lightAt();
#else
  vec2 at = vLight;
#endif
  vec3 light = ${PART_NAMES.map(name => `part( ${name}Map, ${name}, at )`).join(' + ')};
  vec3 body = texture2D( surface, vSurface ).rgb * vTint.rgb;
#ifdef SHEER
  gl_FragColor = vec4( body * light, vTint.a * seen );
#else
  gl_FragColor = vec4( body * light + glow * vTint.a, seen );
#endif
#ifdef FLOOR
  gl_FragColor.rgb += gleam();
#endif
  ${finish}
}`;

const outsideVertex = /* glsl */`
varying vec3 vRay;
void main() {
  vec4 place = modelMatrix * vec4( position, 1.0 );
  vRay = place.xyz - cameraPosition;
  gl_Position = projectionMatrix * viewMatrix * place;
}`;

/** Sky, city and treetops, drawn by direction alone: far things do not move when somebody walks around her. */
const outsideFragment = /* glsl */`
uniform vec3 ${OUTSIDE.join(', ')};
varying vec3 vRay;
${chance}
float noise( vec2 p ) {
  vec2 i = floor( p ), f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  return mix( mix( chance( i ), chance( i + vec2( 1.0, 0.0 ) ), f.x ), mix( chance( i + vec2( 0.0, 1.0 ) ), chance( i + 1.0 ), f.x ), f.y );
}
float billows( vec2 p ) {
  return 0.52 * noise( p ) + 0.27 * noise( p * 2.1 + 5.0 ) + 0.14 * noise( p * 4.3 + 11.0 ) + 0.07 * noise( p * 8.7 + 23.0 );
}
vec3 sky( vec2 at ) {
  vec3 color = mix( horizon, zenith, pow( clamp( at.y * 1.9, 0.0, 1.0 ), 0.6 ) );
  color += sun * exp( - 9.0 * ( pow( at.x + 0.75, 2.0 ) * 0.3 + pow( at.y - 0.04, 2.0 ) * 3.0 ) );
  vec2 p = vec2( at.x * 7.0, at.y * 21.0 );
  float body = billows( p );
  // Bright where there is less cloud above, a little darker below.
  float top = clamp( 0.7 + 2.2 * ( body - billows( p + vec2( - 0.2, 0.45 ) ) ), 0.0, 1.0 );
  // None behind the houses, or a bright piece of one would stand in a gap between two roofs.
  return mix( color, mix( mix( color, cloud, 0.45 ), cloud, top ), smoothstep( 0.47, 0.66, body ) * smoothstep( 0.05, 0.13, at.y ) * 0.9 );
}
/** One row of houses in front of what is behind it, with windows where there is light. */
vec3 row( vec2 at, float width, float base, float rise, float seed, vec3 wall, vec3 behind, float windows ) {
  float place = at.x / width + seed * 17.0, house = floor( place ), across = fract( place );
  float luck = chance( vec2( house, seed ) ), other = chance( vec2( seed * 5.0, house ) );
  float high = base + rise * luck * luck;
  // Some have a smaller storey on their roof.
  high += width * 0.14 * step( 0.5, other ) * step( abs( across - 0.3 - 0.4 * luck ), 0.17 );
  float edge = fwidth( at.y ) * 0.75 + 0.0004;
  float columns = floor( 7.0 + 6.0 * other );
  vec2 cell = vec2( across, ( high - at.y ) / width * 0.66 ) * columns;
  vec2 grid = abs( fract( cell ) - 0.5 );
  // Too far away to tell windows apart, they melt into a faint shine.
  float fine = clamp( 1.7 - fwidth( cell.y ) * 1.8, 0.0, 1.0 );
  float pick = chance( floor( cell ) + vec2( house * 7.0, seed * 31.0 ) );
  float glass = step( grid.x, 0.25 ) * step( grid.y, 0.27 );
  float shine = mix( 0.045, glass * step( 0.78, pick ) * ( 0.3 + 0.7 * fract( pick * 37.0 ) ), fine );
  vec3 color = wall * ( 0.94 + 0.12 * other ) * ( 1.0 - 0.06 * glass * fine ) * ( 1.0 - lit.r * windows * shine ) + lit * windows * shine;
  return mix( behind, color, 1.0 - smoothstep( high - edge, high + edge, at.y ) );
}
/** A row of round treetops, brighter where the sky falls on them. */
vec3 grove( vec2 at, float width, float base, float seed, vec3 green, vec3 behind ) {
  float place = at.x / width + seed * 7.3, first = floor( place ) - 1.0;
  float ragged = 0.22 * noise( at * 95.0 ) + 0.12 * noise( at * 210.0 );
  vec3 color = behind;
  for ( float i = 0.0; i < 3.0; i ++ ) {
    float luck = chance( vec2( first + i, seed * 3.0 ) );
    vec2 way = vec2( place - first - i - 0.5 - 0.3 * ( luck - 0.5 ), ( at.y - base ) / width - 0.5 * luck ) / ( 0.62 + 0.3 * luck );
    float inside = 1.0 - smoothstep( 0.86, 0.94, length( vec2( way.x, max( way.y, 0.0 ) ) ) + ragged - 0.1 );
    float bright = 0.8 + 0.3 * clamp( way.y + 0.4 - 0.3 * way.x, 0.0, 1.0 ) + 0.35 * ( ragged - 0.17 );
    color = mix( color, green * bright * ( 0.94 + 0.12 * luck ), inside );
  }
  return color;
}
void main() {
  vec3 ray = normalize( vRay );
  vec2 at = vec2( atan( ray.x, - ray.z ), ray.y );
  vec3 color = sky( at );
  color = row( at, 0.019, 0.006, 0.034, 1.0, mix( far, horizon, 0.6 ), color, 0.3 );
  color = row( at, 0.027, - 0.008, 0.042, 2.0, mix( far, horizon, 0.3 ), color, 0.5 );
  color = row( at, 0.038, - 0.028, 0.044, 3.0, far, color, 0.7 );
  color = row( at, 0.054, - 0.058, 0.05, 4.0, mix( far, near, 0.45 ), color, 0.85 );
  color = row( at, 0.076, - 0.1, 0.056, 5.0, near, color, 1.0 );
  color = grove( at, 0.05, - 0.112, 1.0, mix( trees, near, 0.45 ), color );
  color = grove( at, 0.064, - 0.142, 2.0, mix( trees, near, 0.15 ), color );
  color = grove( at, 0.085, - 0.19, 3.0, trees, color );
  gl_FragColor = vec4( color, 1.0 );
  ${finish}
}`;

/** Something that can stand in the way, and how much of it is there right now. */
interface Thing {
  readonly meshes: Mesh[];
  readonly box: Box3;
  /** How far a place is inside of the wall it hangs on. */
  readonly inside: ((place: Vector3) => number) | undefined;
  readonly seen: IUniform<number>;
}

/** She is this tall and this wide, with some air around her. */
const HER_HEIGHTS = [0.1, 0.75, 1.4] as const;
const CLEAR = { gone: 0.3, whole: 0.62 } as const;
const FADE_SECONDS = 0.13;
/** The lowest angle at which the floor is seen from her feet, in radians. */
const LOWEST = 0.026;

const mix = (from: number, to: number, share: number): number => from + (to - from) * share;
const ramp = (value: number, low: number, high: number): number => {
  const t = Math.min(1, Math.max(0, (value - low) / (high - low)));
  return t * t * (3 - 2 * t);
};

const ease = (now: number, goal: number, dt: number): number => {
  const next = goal + (now - goal) * Math.exp(-dt / FADE_SECONDS);
  return Math.abs(next - goal) < 0.004 ? goal : next;
};

async function loadTexture(url: URL, signal: AbortSignal | undefined): Promise<Texture> {
  const response = await fetch(url, signal ? { signal } : {});
  if (!response.ok) throw new Error(`The room could not be loaded (${response.status}).`);
  // The first row of the picture is the first row of the texture, as glTF wants it.
  const image = await createImageBitmap(await response.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
  const texture = new Texture(image);
  texture.flipY = false;
  texture.needsUpdate = true;
  return texture;
}

/** Files come as bundled assets, nothing else is fetched. */
export async function loadApartment(signal?: AbortSignal): Promise<Apartment> {
  const shapes = fetch(SHAPES, signal ? { signal } : {}).then(async (response) => {
    if (!response.ok) throw new Error(`The room could not be loaded (${response.status}).`);
    return new GLTFLoader().parseAsync(await response.arrayBuffer(), '');
  });
  const [gltf, surface, ...lights] = await Promise.all([shapes, loadTexture(SURFACE, signal), ...PART_NAMES.map(name => loadTexture(PARTS[name], signal))]);
  signal?.throwIfAborted();
  const { light: full, vivid, walls, reveal, windows, lamps, floor: ground } = gltf.scene.userData as Plan;
  surface.colorSpace = SRGBColorSpace;
  surface.generateMipmaps = true;
  surface.minFilter = LinearMipmapLinearFilter;
  surface.anisotropy = 4;

  const shared: Record<string, IUniform> = { surface: { value: surface }, vivid: { value: 1 / vivid } };
  /** What a lamp itself looks like; the floor lamp is on its own, everything else that shines goes with the pendant. */
  const glows = { lamp: { value: new Color() }, pendant: { value: new Color() } };
  PART_NAMES.forEach((name, index) => {
    const texture = lights[index]!;
    texture.colorSpace = NoColorSpace;
    texture.generateMipmaps = false;
    texture.minFilter = LinearFilter;
    shared[`${name}Map`] = { value: texture };
    shared[name] = { value: new Color(0, 0, 0) };
  });
  const outside: Record<string, IUniform<Color>> = Object.fromEntries(OUTSIDE.map(name => [name, { value: new Color() }]));
  const floorOnly = {
    horizon: outside.horizon!, lampGlow: glows.lamp, pendantGlow: glows.pendant,
    lampAt: { value: new Vector3(...lamps.lamp) }, pendantAt: { value: new Vector3(...lamps.pendant) },
    windowBack: { value: new Vector4(...windows.back) }, windowLeft: { value: new Vector4(...windows.left) },
    walls: { value: new Vector2(walls.back, walls.left) },
    floorLight: { value: ground.light.map(way => new Vector2(...way)) }, floorKnee: { value: new Vector2(ground.knee, ground.sparse) },
    /** The part of the floor that shows its own light: from x, from z, to x, to z. */
    within: { value: new Vector4() },
    toRoom: { value: new Matrix4() }, eye: { value: new Vector3() },
  };
  /** How far a place is inside of each wall. Things that hang on a wall leave with it. */
  const inside: Readonly<Record<Side | 'high', (place: Vector3) => number>> = {
    back: ({ z }) => z - walls.back, front: ({ z }) => walls.front - z,
    left: ({ x }) => x - walls.left, right: ({ x }) => walls.right - x, high: ({ y }) => walls.high - y,
  };

  const root = new Group();
  root.name = 'apartment';
  /** Everything hangs in here, so that the room can lean back when the camera dips under the floor. */
  const room = new Group();
  root.add(room);
  const things = new Map<string, Thing>();
  const materials: Material[] = [];
  const geometries: BufferGeometry[] = [];
  gltf.scene.updateMatrixWorld(true);
  const found: Mesh[] = [];
  gltf.scene.traverse((object) => { if (object instanceof Mesh) found.push(object as Mesh); });
  for (const mesh of found) {
    const sheer = mesh.name.endsWith('_sheer');
    const name = mesh.name.replace(/_sheer$/, '');
    const fixed = name === 'floor' || name === 'shell';
    const box = new Box3().setFromObject(mesh);
    let thing = things.get(name);
    if (!thing && !fixed) {
      thing = { meshes: [], box: box.clone(), inside: inside[mesh.userData.wall as Side], seen: { value: 1 } };
      things.set(name, thing);
    }
    const material = new ShaderMaterial({
      name: `room ${mesh.name}`,
      vertexShader: vertex,
      fragmentShader: fragment,
      uniforms: { ...shared, ...(name === 'floor' && floorOnly), glow: name === 'lamp' ? glows.lamp : glows.pendant, seen: thing?.seen ?? { value: 1 } },
      defines: { ...(sheer && { SHEER: '' }), ...(name === 'floor' && { FLOOR: '' }) },
      transparent: !fixed,
      depthWrite: !sheer,
      side: sheer ? DoubleSide : FrontSide,
    });
    (mesh.material as Material).dispose();
    mesh.material = material;
    mesh.renderOrder = fixed ? 0 : sheer ? 2 : 1;
    thing?.meshes.push(mesh);
    thing?.box.union(box);
    materials.push(material);
    geometries.push(mesh.geometry);
  }
  // Walls are seen from inside only, so somebody far away looks in through them. Out there the boards go on as their own mirror image.
  const boards = found.find(mesh => mesh.name === 'floor')!;
  const { edge, clear } = ground;
  const beyond: { readonly mesh: Mesh; readonly sides: readonly Side[] }[] = [];
  for (const across of ['left', undefined, 'right'] as const) {
    for (const along of ['back', undefined, 'front'] as const) {
      const sides = [across, along].filter(side => side !== undefined);
      if (!sides.length) continue;
      const mesh = boards.clone();
      if (across) { mesh.scale.x *= -1; mesh.position.x = 2 * edge[across]; }
      if (along) { mesh.scale.z *= -1; mesh.position.z = 2 * edge[along]; }
      beyond.push({ mesh, sides });
    }
  }
  room.add(...gltf.scene.children, ...beyond.map(({ mesh }) => mesh));

  const view = new ShaderMaterial({ name: 'room outside', vertexShader: outsideVertex, fragmentShader: outsideFragment, uniforms: outside });
  materials.push(view);
  for (const [name, [from, to, bottom, top]] of Object.entries(windows)) {
    // A little larger than its hole and just behind the frame, so that no gap shows from the side.
    const pane = new Mesh(new PlaneGeometry(to - from + 0.05, top - bottom + 0.05), view);
    const [along, high] = [(from + to) / 2, (bottom + top) / 2];
    if (name === 'back') pane.position.set(along, high, walls.back - reveal + 0.005);
    else pane.position.set(walls.left - reveal + 0.005, high, along);
    pane.rotation.y = name === 'back' ? 0 : Math.PI / 2;
    geometries.push(pane.geometry);
    room.add(pane);
  }

  const eye = new Vector3();
  const towards = new Vector3();
  const point = new Vector3();
  const lean = new Quaternion();
  /** How far each wall is out of the way. */
  const open: Record<Side, number> = { left: 0, right: 0, back: 0, front: 0 };
  let looked = false;

  /** How far a thing keeps from every line between the camera and her. */
  function clearance(thing: Thing): number {
    // Whatever hangs on a wall goes as soon as the camera comes near that wall from inside.
    let nearest = (thing.inside?.(eye) ?? Infinity) - 0.1;
    for (const height of HER_HEIGHTS) {
      towards.set(0, height, 0).sub(eye);
      const length = towards.length();
      // It stops short of her, or the things right behind her would count too.
      for (let step = 0; step <= 10; step += 1) {
        point.copy(eye).addScaledVector(towards, step / 10 * Math.max(0, 1 - 0.7 / length));
        nearest = Math.min(nearest, thing.box.distanceToPoint(point));
      }
    }
    return nearest;
  }

  return {
    root,
    setLight(light) {
      const blend = (color: Color, part: (mood: Mood) => Rgb, scale = 1): void => {
        color.setRGB(0, 0, 0);
        for (const time of STAGE_LIGHTS) color.add(new Color(...part(MOODS[time])).multiplyScalar(light[time] * scale));
      };
      for (const name of PART_NAMES) blend(shared[name]!.value as Color, ({ parts }) => parts[name], full[name]);
      for (const lamp of ['lamp', 'pendant'] as const) blend(glows[lamp].value, ({ parts }) => parts[lamp], GLOW[lamp]);
      for (const name of OUTSIDE) blend(outside[name]!.value, mood => mood.outside[name]);
    },
    look(camera, dt) {
      const step = looked ? dt : Infinity;
      looked = true;
      root.updateWorldMatrix(true, false);
      root.worldToLocal(eye.setFromMatrixPosition(camera.matrixWorld));
      let changed = false;
      for (const thing of things.values()) {
        const now = ease(thing.seen.value, ramp(clearance(thing), CLEAR.gone, CLEAR.whole), step);
        if (now === thing.seen.value) continue;
        thing.seen.value = now;
        for (const mesh of thing.meshes) mesh.visible = now > 0;
        changed = true;
      }
      for (const side of Object.keys(open) as Side[]) {
        const now = ease(open[side], inside[side](eye) < 0 ? 1 : 0, step);
        if (now !== open[side]) changed = true;
        open[side] = now;
      }
      for (const { mesh, sides } of beyond) mesh.visible = sides.some(side => inside[side](eye) < 0);
      const limit = (side: Side): number => mix(edge[side], clear[side], open[side]);
      floorOnly.within.value.set(limit('left'), limit('back'), limit('right'), limit('front'));
      // The lowest views of a narrow screen end a few centimetres under the floor, where nobody sees it.
      // The room leans back a little around her feet then, and she still stands on it.
      const under = LOWEST - Math.atan2(eye.y, Math.hypot(eye.x, eye.z));
      lean.setFromAxisAngle(point.set(eye.z, 0, -eye.x).normalize(), Math.max(0, under));
      if (!lean.equals(room.quaternion)) {
        room.quaternion.copy(lean);
        changed = true;
      }
      room.updateWorldMatrix(false, false);
      floorOnly.toRoom.value.copy(room.matrixWorld).invert();
      floorOnly.eye.value.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(floorOnly.toRoom.value);
      return changed;
    },
    whole(draw, from) {
      const { value: limits } = floorOnly.within;
      const [within, standing] = [limits.clone(), floorOnly.eye.value.clone()];
      const hidden = [...things.values()].map(({ seen, meshes }) => ({ seen, meshes, share: seen.value }));
      limits.set(edge.left, edge.back, edge.right, edge.front);
      floorOnly.eye.value.copy(from).applyMatrix4(floorOnly.toRoom.value);
      for (const { seen, meshes } of hidden) {
        seen.value = 1;
        for (const mesh of meshes) mesh.visible = true;
      }
      draw();
      limits.copy(within);
      floorOnly.eye.value.copy(standing);
      for (const { seen, meshes, share } of hidden) {
        seen.value = share;
        for (const mesh of meshes) mesh.visible = share > 0;
      }
    },
    dispose() {
      for (const material of materials) material.dispose();
      for (const geometry of geometries) geometry.dispose();
      for (const texture of [surface, ...lights]) {
        (texture.image as ImageBitmap).close();
        texture.dispose();
      }
      root.removeFromParent();
    },
  };
}
