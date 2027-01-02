import { createEmbodimentStage } from '../../../../companion-ui/src/lib/embodiment/index.js';
import { motionsOf, openAvatar } from '../../../../companion-ui/src/lib/embodiment/sidecars/index.js';
import { STUDIO } from '../../../../companion-ui/src/lib/embodiment/world/studio.js';

/** The sample as it stands on the first page of the app a moment after it has come, so that the living picture can take the place of this one. */
async function welcome(): Promise<void> {
  const stage = createEmbodimentStage(document.querySelector('canvas')!, { quality: 'high', seed: 5 });
  const avatar = await openAvatar(async path => (await fetch(`/sample/${path}`)).arrayBuffer());
  await stage.load({ data: avatar.model, avatar, motions: await motionsOf(avatar) });
  await stage.setScene(STUDIO);
  stage.setLight('day');
  stage.setLook('natural');
  stage.setShot('full');
  await new Promise((resolve) => { setTimeout(resolve, 2500); });
}
Object.assign(window, { welcome: welcome() });
