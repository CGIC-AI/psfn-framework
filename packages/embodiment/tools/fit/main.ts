import { AmbientLight, Color, DirectionalLight, HemisphereLight, MeshBasicMaterial, PerspectiveCamera, Scene, SkinnedMesh, Vector3, WebGLRenderer, type Material, type Mesh } from 'three';
import { loadModel } from '../../../../companion-ui/src/lib/embodiment/load-model.js';
import { openAvatar, type Outfit } from '../../../../companion-ui/src/lib/embodiment/sidecars/index.js';
import { FitCheck } from '../../../../companion-ui/src/lib/embodiment/wardrobe/fit.js';
import { Wardrobe } from '../../../../companion-ui/src/lib/embodiment/wardrobe/index.js';

/** Turns of her normalized bones by name, and where her hips are. */
interface Pose { readonly turns: Readonly<Record<string, readonly [number, number, number, number]>>; readonly hips: readonly [number, number, number] }

const canvas = document.querySelector('canvas')!;
const renderer = new WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
const scene = new Scene();
scene.background = new Color('#cfd4d8');
const key = new DirectionalLight('#fff4e6', 2.4);
key.position.set(1.2, 2.2, 2);
const back = new DirectionalLight('#dfe8ff', 1.2);
back.position.set(-1.5, 1.5, -2);
scene.add(key, back, new HemisphereLight('#ffffff', '#8a7f78', 1.1), new AmbientLight('#ffffff', 0.3));
const camera = new PerspectiveCamera(24, canvas.width / canvas.height, 0.1, 20);

async function begin() {
  const avatar = await openAvatar(async (path) => {
    const response = await fetch(`/sample/${path}`);
    if (!response.ok) throw new Error(`${path} could not be read.`);
    return response.arrayBuffer();
  });
  const { vrm } = await loadModel(avatar.model, new AbortController().signal);
  if (!vrm) throw new Error('The figure is no person.');
  scene.add(vrm.scene);
  const base = [...vrm.scene.children];
  const wardrobe = new Wardrobe(vrm, avatar, { dress: () => Promise.resolve(), refit(swap) { swap(); return Promise.resolve(); } });
  let checks: readonly { readonly name: string; readonly check: FitCheck }[] = [];

  function take(pose: Pose | null): void {
    vrm!.humanoid.resetNormalizedPose();
    for (const [name, turn] of Object.entries(pose?.turns ?? {})) vrm!.humanoid.getNormalizedBoneNode(name as 'hips')?.quaternion.set(...turn);
    if (pose) vrm!.humanoid.getNormalizedBoneNode('hips')!.position.set(...pose.hips);
    vrm!.springBoneManager?.reset();
    // Hair and skirt need a while to settle.
    for (let step = 0; step < 90; step += 1) vrm!.update(1 / 60);
    vrm!.scene.updateMatrixWorld(true);
  }

  return {
    async wear(outfit: Outfit) {
      await wardrobe.wear(outfit);
      take(null);
      const worn = outfit.garments.map(id => vrm.scene.getObjectByName(id)!);
      const clothes = base.filter(object => object instanceof SkinnedMesh && ['Jumper', 'Knit', 'Tights'].includes((object.material as Material).name));
      checks = [
        ...worn.map((garment, at) => ({ name: `own clothes below ${outfit.garments[at]!}`, check: new FitCheck(clothes, [garment]) })),
        ...(outfit.garments.includes('jacket') && outfit.garments.includes('dungarees') ? [{ name: 'dungarees below jacket', check: new FitCheck([vrm.scene.getObjectByName('dungarees')!], [vrm.scene.getObjectByName('jacket')!]) }] : []),
      ];
    },
    pose(pose: Pose) {
      take(pose);
      return checks.map(({ name, check }) => ({ name, ...check.measure() }));
    },
    /** Draws her from `way` degrees around her. `proof` paints what she wears below in red. */
    draw(way: number, close: boolean, proof: boolean): string {
      const angle = way * Math.PI / 180;
      const middle = vrm.humanoid.getRawBoneNode('hips')!.getWorldPosition(new Vector3());
      const at = new Vector3(0, close ? middle.y + 0.2 : 0.86, 0);
      camera.position.set(Math.sin(angle), 0.12, Math.cos(angle)).multiplyScalar(close ? 1.9 : 4.6).add(at);
      camera.lookAt(at);
      const painted: [Mesh, Material | Material[]][] = [];
      const red = new MeshBasicMaterial({ color: '#ff0000' });
      if (proof) for (const object of base) if (object instanceof SkinnedMesh && ['Jumper', 'Knit', 'Tights', 'Skirt'].includes((object.material as Material).name)) {
        painted.push([object, object.material as Material]);
        object.material = red;
      }
      renderer.render(scene, camera);
      for (const [mesh, material] of painted) mesh.material = material;
      red.dispose();
      return canvas.toDataURL('image/png');
    },
    counts() {
      renderer.render(scene, camera);
      const materials = new Set<Material>();
      scene.traverse((object) => { if ('material' in object) for (const one of [object.material].flat() as Material[]) materials.add(one); });
      const { memory: { geometries, textures }, programs } = renderer.info;
      return { geometries, textures, materials: materials.size, programs: programs?.length ?? 0 };
    },
  };
}
export type Fitting = Awaited<ReturnType<typeof begin>>;
Object.assign(window, { fitting: begin() });
