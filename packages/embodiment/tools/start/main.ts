import { createEmbodimentStage } from '../../../../companion-ui/src/lib/embodiment/index.js';
import { motionsOf, openAvatar } from '../../../../companion-ui/src/lib/embodiment/sidecars/index.js';
import { STUDIO } from '../../../../companion-ui/src/lib/embodiment/world/studio.js';

const TURNED = -38 * Math.PI / 180;

/** She stands before her bench, turned a little so that her tail is seen, waves and is glad. */
async function welcome(): Promise<void> {
  const stage = createEmbodimentStage(document.querySelector('canvas')!, { quality: 'high', seed: 5 });
  const avatar = await openAvatar(async path => (await fetch(`/sample/${path}`)).arrayBuffer());
  await stage.load({ data: avatar.model, avatar, motions: await motionsOf(avatar) });
  await stage.setScene({ ...STUDIO, objects: STUDIO.objects.filter(({ id }) => id === 'bench') }, { start: { x: 0, z: 0, yaw: TURNED } });
  stage.setLook('natural');
  stage.setShot('full');
  await new Promise((resolve) => { setTimeout(resolve, 2500); });
  stage.act({ id: 'welcome', timestamp: new Date().toISOString(), provenance: 'chosen', expression: 'joy', intensity: 0.9, gesture: 'wave', holdMs: 8000 });
  await new Promise((resolve) => { setTimeout(resolve, 1400); });
}
Object.assign(window, { welcome: welcome() });
