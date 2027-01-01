import { AmbientLight, BasicShadowMap, Color, DirectionalLight, HemisphereLight, Mesh, PerspectiveCamera, PlaneGeometry, MeshStandardMaterial, Scene, Vector3, WebGLRenderer, type Material } from 'three';
import { RenderTarget, WebGPURenderer } from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MToonMaterialLoaderPlugin, VRMLoaderPlugin, type VRM, type VRMHumanBoneName } from '@pixiv/three-vrm';
import { MToonNodeMaterial } from '@pixiv/three-vrm/nodes';
import { modelBuffer } from '../../../../companion-ui/src/lib/embodiment/model-fixture.js';

/** How a picture is made: as the stage does, or with WebGPU and, where that is not to be had, as the stage does. */
type Wanted = 'webgl' | 'webgpu';
/**
 * The sample as it comes, or the same sample dressed in cartoon materials with outlines, a skirt full of holes and a
 * jumper one can see through. The sample itself has none of those, and other people's avatars do.
 */
type Look = 'sample' | 'cartoon';
interface View { readonly pose: { readonly turns: Readonly<Record<string, readonly [number, number, number, number]>>; readonly hips: readonly [number, number, number] }; readonly faces: Readonly<Record<string, number>>; readonly close: boolean; readonly from: number; /** Nothing throws a shadow. */ readonly flat?: boolean }

/** Rows of 512 pixels come back from WebGPU without filling. */
const SIZE = { width: 512, height: 640 } as const;

interface Json {
  materials: Record<string, unknown>[]; images: object[]; textures: object[]; extensionsUsed: string[];
}
/** A board of 16 by 16 fields of which every other one is missing. */
function holes(): string {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 256;
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#7a5cc0';
  for (let at = 0; at < 256; at += 1) if ((at + (at >> 4)) % 2) context.fillRect(at % 16 * 16, (at >> 4) * 16, 16, 16);
  return canvas.toDataURL('image/png');
}
function cartoon(json: Json): void {
  json.extensionsUsed.push('VRMC_materials_mtoon');
  json.images.push({ uri: holes() });
  json.textures.push({ source: json.images.length - 1 });
  const board = json.textures.length - 1;
  for (const material of json.materials) {
    const outlined = ['Skin', 'Hair', 'Jumper', 'Skirt', 'Boots', 'Tights'].includes(material.name as string);
    material.extensions = { VRMC_materials_mtoon: {
      specVersion: '1.0', shadeColorFactor: [0.55, 0.42, 0.5], shadingToonyFactor: 0.9, shadingShiftFactor: -0.1, giEqualizationFactor: 0.9,
      parametricRimColorFactor: [0.25, 0.25, 0.3], parametricRimFresnelPowerFactor: 4, rimLightingMixFactor: 1,
      ...outlined && { outlineWidthMode: 'worldCoordinates', outlineWidthFactor: 0.002, outlineColorFactor: [0.12, 0.06, 0.1], outlineLightingMixFactor: 0 },
    } };
    if (material.name === 'Skirt') Object.assign(material, { alphaMode: 'MASK', alphaCutoff: 0.5, pbrMetallicRoughness: { baseColorTexture: { index: board }, metallicFactor: 0 } });
    if (material.name === 'Jumper') Object.assign(material, { alphaMode: 'BLEND', pbrMetallicRoughness: { baseColorFactor: [0.5, 0.7, 0.9, 0.5], metallicFactor: 0 } });
  }
}

async function figure(look: Look, nodes: boolean): Promise<VRM> {
  const file = new Uint8Array(await (await fetch('/sample/figure.vrm')).arrayBuffer());
  const size = new DataView(file.buffer).getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(file.subarray(20, 20 + size))) as Json;
  if (look === 'cartoon') cartoon(json);
  const loader = new GLTFLoader();
  loader.register(parser => new VRMLoaderPlugin(parser, nodes ? { mtoonMaterialPlugin: new MToonMaterialLoaderPlugin(parser, { materialType: MToonNodeMaterial }) } : {}));
  const { userData } = await loader.parseAsync(modelBuffer(json, file.slice(28 + size)), '');
  const vrm = userData.vrm as VRM;
  vrm.scene.traverse((object) => { object.frustumCulled = false; if (object instanceof Mesh) object.castShadow = object.receiveShadow = true; });
  return vrm;
}

/** What can draw a scene and say when the graphics card is done with it. */
interface Painter {
  readonly canvas: HTMLCanvasElement;
  readonly with: 'webgpu' | 'webgl2';
  readonly facts: Readonly<Record<string, unknown>>;
  readonly nodes: boolean;
  /** Translates all programs before the first picture. */
  ready: (scene: Scene, camera: PerspectiveCamera) => Promise<void>;
  draw: (scene: Scene, camera: PerspectiveCamera) => void;
  done: () => Promise<void>;
  /** The last picture, row by row from above. */
  read: () => Promise<ImageData>;
  dispose: () => void;
}

const canvasOf = (): HTMLCanvasElement => { const canvas = Object.assign(document.createElement('canvas'), SIZE); document.body.replaceChildren(canvas); return canvas; };

function webgl(): Painter {
  const canvas = canvasOf();
  const renderer = new WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = BasicShadowMap;
  const gl = renderer.getContext();
  const names = gl.getExtension('WEBGL_debug_renderer_info');
  const pixel = new Uint8Array(4);
  return {
    canvas, with: 'webgl2', nodes: false, facts: { card: names ? gl.getParameter(names.UNMASKED_RENDERER_WEBGL) as string : null },
    ready: async (scene, camera) => { await renderer.compileAsync(scene, camera); },
    draw(scene, camera) { renderer.render(scene, camera); },
    // Reading a pixel back waits for the picture; `finish` alone does not in every browser.
    done() { gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel); return Promise.resolve(); },
    read: () => Promise.resolve(copyOf(canvas)),
    dispose() { renderer.dispose(); renderer.forceContextLoss(); },
  };
}

function copyOf(canvas: HTMLCanvasElement): ImageData {
  const copy = Object.assign(document.createElement('canvas'), SIZE).getContext('2d', { willReadFrequently: true })!;
  copy.drawImage(canvas, 0, 0);
  return copy.getImageData(0, 0, SIZE.width, SIZE.height);
}

interface GpuBackend { readonly isWebGPUBackend?: boolean; readonly device?: GPUDevice }
async function webgpu(): Promise<Painter> {
  if (!('gpu' in navigator)) throw new Error('This browser has no WebGPU.');
  // The first question can take the graphics process down, which then starts again.
  let adapter = await navigator.gpu.requestAdapter().catch(() => null);
  for (let again = 0; !adapter && again < 4; again += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 500); });
    adapter = await navigator.gpu.requestAdapter().catch(() => null);
  }
  if (!adapter) throw new Error('WebGPU found no graphics card.');
  const canvas = canvasOf();
  const renderer = new WebGPURenderer({ canvas, antialias: true });
  await renderer.init();
  const { isWebGPUBackend, device } = renderer.backend as unknown as GpuBackend;
  // The renderer changes to a WebGL 2 of its own without a word. That would be neither of the two to compare.
  if (!isWebGPUBackend || !device) { renderer.dispose(); throw new Error('The WebGPU renderer fell back by itself.'); }
  const lost: string[] = [];
  device.addEventListener('uncapturederror', ({ error }) => { lost.push(error.message); });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = BasicShadowMap;
  renderer.setSize(SIZE.width, SIZE.height, false);
  // Headless browsers show nothing of a WebGPU canvas on some systems, though the card has drawn it. So the finished picture goes
  // into a texture of its own, which can be read everywhere.
  const shows = document.createElement('canvas');
  const proof = shows.getContext('webgpu')!;
  proof.configure({ device, format: navigator.gpu.getPreferredCanvasFormat() });
  const encoder = device.createCommandEncoder();
  encoder.beginRenderPass({ colorAttachments: [{ view: proof.getCurrentTexture().createView(), clearValue: [1, 1, 1, 1], loadOp: 'clear', storeOp: 'store' }] }).end();
  device.queue.submit([encoder.finish()]);
  const canvasShows = copyOf(shows).data[3] === 255;
  const target = new RenderTarget(SIZE.width, SIZE.height);
  renderer.setOutputRenderTarget(target);
  const { vendor, architecture, description, isFallbackAdapter } = adapter.info;
  return {
    canvas, with: 'webgpu', nodes: true, facts: { card: { vendor, architecture, description, isFallbackAdapter }, canvasShows, errors: lost },
    ready: async (scene, camera) => { await renderer.compileAsync(scene, camera); },
    draw(scene, camera) { renderer.render(scene, camera); },
    done: () => device.queue.onSubmittedWorkDone(),
    async read() {
      const pixels = await renderer.readRenderTargetPixelsAsync(target, 0, 0, SIZE.width, SIZE.height);
      return new ImageData(Uint8ClampedArray.from(pixels as Uint8Array).slice(0, SIZE.width * SIZE.height * 4), SIZE.width, SIZE.height);
    },
    dispose() { target.dispose(); renderer.dispose(); },
  };
}

/** A figure in front of a wall, and who draws her. */
class Stand {
  readonly scene = new Scene();
  readonly camera = new PerspectiveCamera(24, SIZE.width / SIZE.height, 0.1, 20);
  private readonly key: DirectionalLight;
  private constructor(readonly painter: Painter, readonly vrm: VRM) {
    const key = this.key = new DirectionalLight('#fff4e6', 2.4);
    key.position.set(1.2, 2.2, 2);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.bias = -0.002;
    Object.assign(key.shadow.camera, { left: -1, right: 1, top: 2, bottom: -1, near: 0.1, far: 8 });
    const back = new DirectionalLight('#dfe8ff', 1.2);
    back.position.set(-1.5, 1.5, -2);
    const floor = new Mesh(new PlaneGeometry(6, 6), new MeshStandardMaterial({ color: '#b9b2a8', roughness: 0.9 }));
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    this.scene.background = new Color('#cfd4d8');
    this.scene.add(key, back, new HemisphereLight('#ffffff', '#8a7f78', 1.1), new AmbientLight('#ffffff', 0.3), floor, vrm.scene);
  }

  static async open(painter: Painter, look: Look): Promise<Stand> {
    const stand = new Stand(painter, await figure(look, painter.nodes));
    stand.take({ pose: { turns: {}, hips: stand.vrm.humanoid.normalizedRestPose.hips!.position! }, faces: {}, close: false, from: 0 });
    await painter.ready(stand.scene, stand.camera);
    return stand;
  }

  take({ pose, faces, close, from, flat }: View): void {
    this.key.castShadow = !flat;
    const { vrm, camera } = this;
    vrm.humanoid.resetNormalizedPose();
    for (const [name, turn] of Object.entries(pose.turns)) vrm.humanoid.getNormalizedBoneNode(name as VRMHumanBoneName)?.quaternion.set(...turn);
    vrm.humanoid.getNormalizedBoneNode('hips')!.position.set(...pose.hips);
    vrm.expressionManager?.resetValues();
    for (const [name, value] of Object.entries(faces)) vrm.expressionManager?.setValue(name, value);
    vrm.springBoneManager?.reset();
    for (let step = 0; step < 90; step += 1) vrm.update(1 / 60);
    vrm.scene.updateMatrixWorld(true);
    const at = vrm.humanoid.getRawBoneNode(close ? 'head' : 'hips')!.getWorldPosition(new Vector3());
    if (close) at.y += 0.07; else at.set(0, 0.72, 0);
    const turned = from * Math.PI / 180;
    camera.position.set(Math.sin(turned), 0.1, Math.cos(turned)).multiplyScalar(close ? 1.1 : 4.2).add(at);
    camera.lookAt(at);
    camera.updateMatrixWorld();
  }

  async picture(): Promise<ImageData> {
    const { painter, scene, camera } = this;
    await turn();
    await turn();
    painter.draw(scene, camera);
    return painter.read();
  }

  dispose(): void {
    this.vrm.scene.traverse((object) => { if (object instanceof Mesh) { object.geometry.dispose(); for (const one of [object.material].flat() as Material[]) one.dispose(); } });
    this.painter.dispose();
  }
}

/** The WebGPU renderer moves skeletons once for each picture of the browser. A second pose within one of them would be drawn like the first. */
const turn = (): Promise<unknown> => new Promise((resolve) => { requestAnimationFrame(resolve); });

/** A picture of one colour is none. */
const empty = ({ data }: ImageData): boolean => { for (let at = 4; at < data.length; at += 4) if (data[at] !== data[0] || data[at + 1] !== data[1]) return false; return true; };

let stand: Stand | null = null;
const kept = new Map<string, ImageData>();

const parity = {
  /**
   * Opens her with what is wanted and draws once. What does not get that far is thrown away, and WebGL 2 takes over.
   * `breaks` lets WebGPU fail after it has begun.
   */
  async open(wanted: Wanted, look: Look, breaks = false): Promise<{ readonly used: string; readonly why: string | null; readonly facts: object; readonly milliseconds: number }> {
    stand?.dispose();
    stand = null;
    const start = performance.now();
    let why: string | null = null;
    if (wanted === 'webgpu') {
      let painter: Painter | null = null;
      try {
        painter = await webgpu();
        if (breaks) throw new Error('Broken on purpose.');
        stand = await Stand.open(painter, look);
        if (empty(await stand.picture())) throw new Error('WebGPU drew nothing.');
      } catch (error) {
        why = error instanceof Error ? error.message : String(error);
        if (stand) stand.dispose(); else painter?.dispose();
        stand = null;
      }
    }
    stand ??= await Stand.open(webgl(), look);
    await stand.picture();
    return { used: stand.painter.with, why, facts: stand.painter.facts, milliseconds: performance.now() - start };
  },
  async draw(view: View, name: string): Promise<string> {
    stand!.take(view);
    const picture = await stand!.picture();
    kept.set(name, picture);
    const canvas = Object.assign(document.createElement('canvas'), SIZE);
    canvas.getContext('2d')!.putImageData(picture, 0, 0);
    return canvas.toDataURL('image/png');
  },
  /** How much two pictures differ: mean and share of pixels by more than 8 and 32 of 255, and the picture of the difference, four times as strong. */
  differ(one: string, other: string): { readonly mean: number; readonly over8: number; readonly over32: number; readonly worst: number; readonly image: string } {
    const [a, b] = [kept.get(one)!.data, kept.get(other)!.data];
    const canvas = Object.assign(document.createElement('canvas'), SIZE);
    const shown = new ImageData(SIZE.width, SIZE.height);
    let [sum, over8, over32, worst] = [0, 0, 0, 0];
    for (let at = 0; at < a.length; at += 4) {
      const most = Math.max(Math.abs(a[at]! - b[at]!), Math.abs(a[at + 1]! - b[at + 1]!), Math.abs(a[at + 2]! - b[at + 2]!));
      sum += most;
      if (most > 8) over8 += 1;
      if (most > 32) over32 += 1;
      worst = Math.max(worst, most);
      shown.data.fill(Math.min(255, most * 4), at, at + 3);
      shown.data[at + 3] = 255;
    }
    canvas.getContext('2d')!.putImageData(shown, 0, 0);
    const pixels = a.length / 4;
    return { mean: sum / pixels, over8: over8 / pixels, over32: over32 / pixels, worst, image: canvas.toDataURL('image/png') };
  },
  /** Milliseconds until the page may go on, and until the graphics card is done, one picture after the other while she turns her head. */
  async time(pictures: number): Promise<{ readonly page: readonly number[]; readonly done: readonly number[] }> {
    const { painter, scene, camera, vrm } = stand!;
    const [page, done]: [number[], number[]] = [[], []];
    for (let at = 0; at < pictures + 30; at += 1) {
      vrm.humanoid.getNormalizedBoneNode('head')!.rotation.y = Math.sin(at / 20) * 0.3;
      vrm.update(1 / 60);
      await turn();
      const start = performance.now();
      painter.draw(scene, camera);
      const drawn = performance.now();
      await painter.done();
      if (at >= 30) { page.push(drawn - start); done.push(performance.now() - start); }
    }
    return { page, done };
  },
  /** What she is drawn with. */
  materials(): readonly string[] {
    const names = new Set<string>();
    stand!.vrm.scene.traverse((object) => { if (object instanceof Mesh) for (const one of [object.material].flat() as Material[]) names.add(`${one.name}: ${one.type}`); });
    return [...names];
  },
  errors: (): readonly string[] => (stand!.painter.facts.errors as readonly string[] | undefined) ?? [],
};
export type Parity = typeof parity;
Object.assign(window, { parity });
