import { LocalController, StageActions } from '../../src/lib/embodiment/actions/index.js';
import { firstSnapshot, idling, livedIn, resume, stateOf, type World } from '../../src/lib/embodiment/documents/index.js';
import { createEmbodimentStage, type StageOptions } from '../../src/lib/embodiment/index.js';
import { motionsOf, openAvatar } from '../../src/lib/embodiment/sidecars/index.js';
import { WorldStore, type Assets } from '../../src/lib/embodiment/storage/index.js';
import { STUDIO } from '../../src/lib/embodiment/world/studio.js';

/** The sample figure in the room that comes with the engine, as a page would put her there, with everything saved on this device. */
const SAMPLE = '../../../packages/embodiment/sample/';
const ADDRESSES = import.meta.glob<string>('../../../packages/embodiment/sample/**/*.{json,vrm,vrma,glb}', { eager: true, query: '?url', import: 'default' });
const ID = 'home';

const avatar = openAvatar(async path => (await fetch(ADDRESSES[SAMPLE + path]!)).arrayBuffer());

async function firstWorld(): Promise<{ readonly world: World; readonly assets: Assets }> {
  const { manifest, file } = await avatar;
  const files = manifest.files.map(({ path, sha256 }) => ({ path, sha256, data: file(path) }));
  return {
    world: {
      avatar: manifest, scene: STUDIO, poses: new Map(), clips: [], snapshot: firstSnapshot(manifest.id, STUDIO),
      files: files.map(({ path, sha256, data }) => ({ ownerKind: 'avatar', ownerId: manifest.id, path, sha256, bytes: data.byteLength, mayShare: true })),
    },
    assets: new Map(files.map(({ sha256, data }) => [sha256, data])),
  };
}

const fixture = {
  /** Comes back to the world that was saved, or begins one. Without simulated cloth a slow machine keeps up with her clock. */
  async open(options: StageOptions = { quality: 'light' }) {
    const store = await WorldStore.open();
    const opened = await store.load(ID);
    const { world: kept, assets } = opened.state === 'ready' ? opened.saved : await firstWorld();
    let world = opened.state === 'ready' ? { ...kept, snapshot: resume(kept.snapshot, opened.saved.savedAt, Date.now()).snapshot } : kept;
    const writer = await store.write(opened.state === 'ready' ? opened.saved : { id: ID, revision: 0 });

    const canvas = document.querySelector('canvas')!;
    const stage = createEmbodimentStage(canvas, options);
    stage.setShot('full');
    const package_ = await avatar;
    await stage.load({ data: package_.model, avatar: package_, motions: motionsOf(package_) });
    await stage.setScene(world.scene);
    await stage.restore(stateOf(world));

    const results: string[] = [];
    const said: string[] = [];
    const actions = new StageActions(stage, { caption: () => undefined });
    const session = actions.connect((result) => { results.push([result.id, result.status, 'reason' in result ? result.reason : ''].join(' ').trim()); });
    return {
      canvas, stage, actions, session, results, said, known: opened.state,
      local: new LocalController(actions.scheduler, (line) => { said.push(line); }),
      async save() {
        world = idling(livedIn(world, stage.snapshot()!), stage.idle, Date.now() + 3_600_000);
        return writer.save(world, assets);
      },
      async close() {
        actions.dispose();
        stage.dispose();
        await writer.release();
        store.close();
      },
    };
  },
};

declare global { interface Window { embodied: typeof fixture } }
window.embodied = fixture;
