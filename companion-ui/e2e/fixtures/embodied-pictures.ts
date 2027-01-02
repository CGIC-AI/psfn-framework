import { PerspectiveCamera, Vector3, type Camera, type Object3D } from 'three';
import { LocalController, StageActions } from '../../src/lib/embodiment/actions/index.js';
import { createEmbodimentStage } from '../../src/lib/embodiment/index.js';
import { motionsOf, openAvatar } from '../../src/lib/embodiment/sidecars/index.js';
import type { Standing } from '../../src/lib/embodiment/world/place.js';
import { STUDIO } from '../../src/lib/embodiment/world/studio.js';

/** The sample figure in her room, with everything fixed that could make one picture different from the next. */
const SAMPLE = '../../../packages/embodiment/sample/';
const ADDRESSES = import.meta.glob<string>('../../../packages/embodiment/sample/**/*.{json,vrm,vrma,glb}', { eager: true, query: '?url', import: 'default' });
const SEED = 7;
const BONES = ['head', 'leftHand', 'rightHand', 'leftFoot', 'rightFoot', 'hips'] as const;
export type Landmark = typeof BONES[number] | 'cup';
/** In shares of the picture, from its left and upper edge; `depth` is how far it is from the camera, in metres. */
export interface Projected { readonly x: number; readonly y: number; readonly depth: number }

export interface Wanted {
  /** Where she comes in. */
  readonly start?: Standing;
  readonly seat?: string;
  readonly garments?: readonly string[];
}

async function open({ start = { x: 0, z: 0, yaw: 0 }, seat, garments = [] }: Wanted) {
  const avatar = await openAvatar(async path => (await fetch(ADDRESSES[SAMPLE + path]!)).arrayBuffer());
  const canvas = document.querySelector('canvas')!;
  // Cloth is simulated in a worker, whose answers come when they come. Everything else of the best quality is there.
  const stage = createEmbodimentStage(canvas, { quality: 'ultra', features: { physics: false }, seed: SEED });
  stage.setLight('day');
  stage.setLook('natural');
  stage.setShot('full');
  await stage.load({ data: avatar.model, avatar, motions: await motionsOf(avatar) });
  await stage.wardrobe!.wear({ garments, shape: {} });
  await stage.setScene(STUDIO, { start, ...seat === undefined ? {} : { seat } });

  let seen: { readonly camera: Camera; readonly scene: Object3D } | null = null;
  const hooked = new WeakSet();
  stage.watch({
    begin({ renderer, scene }) {
      if (hooked.has(renderer)) return;
      hooked.add(renderer);
      const { render } = renderer;
      renderer.render = (drawn, camera) => {
        if (drawn === scene && camera instanceof PerspectiveCamera) seen = { camera, scene };
        render.call(renderer, drawn, camera);
      };
    },
    end: () => undefined,
  });
  const project = (at: Vector3): Projected => {
    const { camera } = seen!;
    const depth = -at.clone().applyMatrix4(camera.matrixWorldInverse).z;
    at.project(camera);
    return { x: (at.x + 1) / 2, y: (1 - at.y) / 2, depth };
  };
  const actions = new StageActions(stage, { caption: () => undefined });
  const session = actions.connect(() => undefined);
  const local = new LocalController(actions.scheduler, () => undefined);
  return {
    stage,
    ask(words: string) { local.enter(words); },
    busy: () => session.state().claimed.length > 0,
    landmarks(): Record<Landmark, Projected> {
      const { scene } = seen!;
      const bones = Object.fromEntries(BONES.map(name => [name, project(scene.getObjectByName(name)!.getWorldPosition(new Vector3()))]));
      return { ...bones, cup: project(new Vector3(...stage.room!.place('cup')!.p)) } as Record<Landmark, Projected>;
    },
    /** What was drawn, and by what. */
    facts() {
      const gl = canvas.getContext('webgl2')!;
      const named = gl.getExtension('WEBGL_debug_renderer_info');
      const { seed, steps, level, profile } = stage.stats!;
      return { seed, steps, level, profile, renderer: String(gl.getParameter(named ? named.UNMASKED_RENDERER_WEBGL : gl.RENDERER)), ratio: devicePixelRatio };
    },
  };
}

declare global { interface Window { pictures: { readonly open: typeof open } } }
window.pictures = { open };
