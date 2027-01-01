import { HalfFloatType, FloatType, LinearFilter, Mesh, NearestFilter, ShaderMaterial, SkinnedMesh, Texture, type Material, type Object3D, type Skeleton } from 'three';
import type { MeasureOptions, PictureMeasure, StageInsides, StageMeasures, StageMeasuring, StageWatcher } from './measures.js';
import type { EmbodimentStage } from './stage.js';

/** Questions to the graphics card that may be open at once. It answers a few pictures late. */
const OPEN = 8;
const MIPMAPS = 4 / 3;

interface TimerQueries { readonly TIME_ELAPSED_EXT: number; readonly GPU_DISJOINT_EXT: number }

/** Asks the graphics card how long it worked on a picture. Only few browsers let a page know. */
class GpuClock {
  ms: number | 'unavailable' | null = null;
  readonly losses: number;
  private readonly gl: WebGL2RenderingContext;
  private readonly names: TimerQueries | null;
  private readonly open: WebGLQuery[] = [];
  private asking: WebGLQuery | null = null;

  constructor({ renderer, losses }: StageInsides) {
    const gl = this.gl = renderer.getContext() as WebGL2RenderingContext;
    this.losses = losses;
    this.names = gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerQueries | null;
    if (!this.names) this.ms = 'unavailable';
  }

  begin(): void {
    const { gl, names, open } = this;
    if (!names) return;
    while (open[0] && gl.getQueryParameter(open[0], gl.QUERY_RESULT_AVAILABLE)) {
      const query = open.shift()!;
      // The card did something else in between, such as changing its speed.
      if (!gl.getParameter(names.GPU_DISJOINT_EXT)) this.ms = gl.getQueryParameter(query, gl.QUERY_RESULT) as number / 1e6;
      gl.deleteQuery(query);
    }
    if (open.length >= OPEN) return;
    this.asking = gl.createQuery();
    gl.beginQuery(names.TIME_ELAPSED_EXT, this.asking);
  }

  end(): void {
    if (!this.asking || !this.names) return;
    this.gl.endQuery(this.names.TIME_ELAPSED_EXT);
    this.open.push(this.asking);
    this.asking = null;
  }

  dispose(): void { for (const query of this.open.splice(0)) this.gl.deleteQuery(query); }
}

function sizeOf({ image, type, generateMipmaps, minFilter, mipmaps }: Texture): number {
  const { width = 0, height = 0 } = (image ?? {}) as { width?: number; height?: number };
  const bytes = type === HalfFloatType ? 8 : type === FloatType ? 16 : 4;
  const reduced = (generateMipmaps || (mipmaps?.length ?? 0) > 1) && minFilter !== LinearFilter && minFilter !== NearestFilter;
  return width * height * bytes * (reduced ? MIPMAPS : 1);
}

function texturesOf(material: Material): Texture[] {
  const uniforms = material instanceof ShaderMaterial ? Object.values(material.uniforms).map(({ value }) => value as unknown) : [];
  return [...Object.values(material) as unknown[], ...uniforms].filter(value => value instanceof Texture);
}

function look(scene: Object3D): { textures: Set<Texture>; skeletons: Set<Skeleton>; blended: number } {
  const [textures, skeletons] = [new Set<Texture>(), new Set<Skeleton>()];
  let blended = 0;
  scene.traverseVisible((object) => {
    if (!(object instanceof Mesh)) return;
    const materials = [object.material as Material | Material[]].flat();
    if (materials.some(({ transparent }) => transparent)) blended += 1;
    for (const texture of materials.flatMap(texturesOf)) textures.add(texture);
    if (!(object instanceof SkinnedMesh)) return;
    skeletons.add(object.skeleton);
    if (object.skeleton.boneTexture) textures.add(object.skeleton.boneTexture);
  });
  return { textures, skeletons, blended };
}

const heapNow = (): number | 'unavailable' => (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 'unavailable';
const most = (a: number | 'unavailable', b: number | 'unavailable'): number | 'unavailable' => (a === 'unavailable' ? b : b === 'unavailable' ? a : Math.max(a, b));

/** Measures a stage from outside. A page that shows her and asks for nothing needs none of this, so import it where it is used. */
export function measureStage(stage: EmbodimentStage, { queuedSpeech = () => null }: MeasureOptions = {}): StageMeasuring {
  let inside: StageInsides | null = null;
  let clock: GpuClock | null = null;
  let listener: ((picture: PictureMeasure) => void) | null = null;
  let peak: StageMeasures['peak'] = { textures: 0, heap: heapNow() };
  const watcher: StageWatcher = {
    begin(insides) {
      inside = insides;
      if (clock?.losses !== insides.losses) clock = new GpuClock(insides);
      clock.begin();
    },
    end(picture) {
      clock!.end();
      listener?.({ ...picture, gpuMs: clock!.ms });
    },
  };
  stage.watch(watcher);
  return {
    read() {
      const { stats } = stage;
      if (!stats) return null;
      const { textures, skeletons, blended } = inside ? look(inside.scene) : { textures: new Set<Texture>(), skeletons: new Set(), blended: 0 };
      const bytes = [...textures].reduce((sum, texture) => sum + sizeOf(texture), 0);
      const heap = heapNow();
      peak = { textures: Math.max(peak.textures, bytes), heap: most(peak.heap, heap) };
      return {
        ...stats, gpuMs: clock?.ms ?? null, compositorMs: 'unavailable', blended, heap, peak,
        textures: { count: textures.size, bytes, unseen: Math.max(0, stats.held.textures - textures.size) },
        views: inside?.renderer.xr.isPresenting ? 2 : 1, queuedSpeech: queuedSpeech(), skeletons: skeletons.size, bodies: inside?.bodies ?? null,
      };
    },
    record(next) { listener = next; },
    dispose() {
      stage.watch(null);
      clock?.dispose();
      inside = clock = listener = null;
    },
  };
}
