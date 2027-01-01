import { Sprite, Vector3, WebGLRenderer, type Object3D } from 'three';
import { createStudioWall } from '../../src/lib/embodiment/backdrop.js';
import { Companion } from '../../src/lib/embodiment/companion.js';
import type { SpatialControl } from '../../src/lib/embodiment/editing/types.js';
import { createCarrying, createGrabbing, createImmersive, type Grabbing } from '../../src/lib/embodiment/immersive/index.js';
import { FakeHeadset } from '../../src/lib/embodiment/immersive/headset-fixture.js';
import { layOut, WIDE } from '../../src/lib/embodiment/immersive/panel-layout.js';
import { loadModel } from '../../src/lib/embodiment/load-model.js';
import { Picture } from '../../src/lib/embodiment/picture.js';
import { FIRST_SCENE } from '../../src/lib/embodiment/scene.js';
import { motionsOf, openAvatar } from '../../src/lib/embodiment/sidecars/index.js';
import { Studio } from '../../src/lib/embodiment/studio.js';
import { View } from '../../src/lib/embodiment/view.js';
import * as World from '../../src/lib/embodiment/world/index.js';
import { STUDIO } from '../../src/lib/embodiment/world/studio.js';

/**
 * As much of a stage as a headset needs: the sample figure in her room, a flat picture that goes on by itself, and the
 * headset made of script that takes the canvas over and gives it back.
 */
const SAMPLE = '../../../packages/embodiment/sample/';
const ADDRESSES = import.meta.glob<string>('../../../packages/embodiment/sample/**/*.{json,vrm,vrma,glb}', { eager: true, query: '?url', import: 'default' });

/** Counts who waits for the next picture of the page, from the beginning on. */
const waiting = new Set<number>();
const { requestAnimationFrame: ask, cancelAnimationFrame: cancel } = window;
window.requestAnimationFrame = (callback) => {
  const handle = ask.call(window, (time) => { waiting.delete(handle); callback(time); });
  waiting.add(handle);
  return handle;
};
window.cancelAnimationFrame = (handle) => { waiting.delete(handle); cancel.call(window, handle); };

async function open() {
  const headset = new FakeHeadset().install();
  const canvas = document.querySelector('canvas')!;
  const avatar = await openAvatar(async path => (await fetch(ADDRESSES[SAMPLE + path]!)).arrayBuffer());
  const renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true });
  const wall = createStudioWall();
  const studio = new Studio(renderer, { ...FIRST_SCENE, backdrop: 'studio' }, wall);
  const picture = new Picture(renderer, studio.scene, wall, false);
  const view = new View(canvas);

  const { signal } = new AbortController();
  const model = await loadModel(avatar.model, signal);
  const vrm = model.vrm!;
  const roles = avatar.sidecars.body?.materials ?? {};
  const companion = await Companion.from(model, vrm, { roles });
  await companion.learn(motionsOf(avatar), signal);
  const { figure } = companion;
  studio.dress(model.gltf.scene, roles);
  studio.scene.add(model.gltf.scene);
  picture.root = model.gltf.scene;
  const room = new World.Room(STUDIO);
  const around = new World.RoomView(room);
  studio.dress(around.root, {});
  around.shade();
  studio.scene.add(around.root);
  companion.enter({ room, ...World });
  await companion.takeUp();
  studio.fit(figure);
  view.setShot('full', { top: 0, bottom: 0 });
  view.show(figure);

  let presenting = false;
  let posed = true;
  let offered: readonly SpatialControl[] = [];
  let last = 0;
  const resize = (): void => {
    renderer.setPixelRatio(1);
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
    view.resize(canvas.clientWidth / canvas.clientHeight);
  };
  const tick = (now: number): void => {
    if (presenting) return;
    requestAnimationFrame(tick);
    const elapsed = last === 0 ? 0 : (now - last) / 1000;
    last = now;
    view.advance(elapsed, companion.headMoved, null);
    picture.advance(view.camera, elapsed);
    companion.advance(elapsed, view.camera.position, false);
    around.follow();
    studio.ground(companion.feet(), 0);
    picture.draw(view.camera, view.distance, false);
  };

  const posing = companion.posing!;
  const ends: string[] = [];
  const touches: string[] = [];
  const real = createGrabbing({ posing, handle: effector => companion.handle(effector), size: companion.size });
  const grabbing: Grabbing = { ...real, letGo(effector, meant) { ends.push(`${effector} ${meant ? 'meant' : 'lost'}`); real.letGo(effector, meant); } };
  const things = createCarrying(() => room, () => companion.objects);
  const immersive = createImmersive({
    renderer, scene: studio.scene,
    refusal: () => null,
    standing: () => ({ at: new Vector3(companion.standing.x, 0, companion.standing.z), yaw: companion.standing.yaw }),
    room: () => room,
    floored: () => around.root.visible,
    advance(elapsed, eye) {
      companion.advance(elapsed, eye, false);
      around.follow();
      studio.ground(companion.feet(), 0);
    },
    draw(camera) { picture.drawPassthrough(camera); },
    grabbing: () => (posed ? grabbing : null),
    touchable: {
      region: ray => companion.touched(ray),
      begin(region, event) { touches.push(`${event.type} ${region}`); return true; },
      feel(ray) { companion.feel(ray); },
    },
    things: () => things,
    detail: () => ({ scale: 1, foveation: 0.5 }),
    paced: () => 0.5,
    pause: () => undefined,
    presenting(on) {
      presenting = on;
      last = 0;
      if (on) return;
      picture.refresh();
      resize();
      requestAnimationFrame(tick);
    },
    failed(error) { console.error(error); },
  }, { title: 'Sample room' });

  const status = document.querySelector('[role=status]')!;
  document.querySelector('button')!.addEventListener('click', () => {
    immersive.enter().then(() => { status.textContent = 'inside'; }, (error: Error) => { status.textContent = error.message; });
  });
  for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, (event) => { if (event instanceof PointerEvent && event.pointerId > 1_000_000) touches.push(type); });
  resize();
  // The graphics card learns everything once, also what the flat camera never sees, so that later counts show only what a visit left.
  const culled: Object3D[] = [];
  studio.scene.traverse((object) => { if (object.frustumCulled) culled.push(object); });
  for (const object of culled) object.frustumCulled = false;
  // All sprites of a page share one shape for good, and the handles are sprites.
  const sprite = new Sprite();
  studio.scene.add(sprite);
  picture.draw(view.camera, view.distance, false);
  sprite.removeFromParent();
  sprite.material.dispose();
  for (const object of culled) object.frustumCulled = true;
  requestAnimationFrame(tick);
  return {
    headset, immersive, companion, ends, touches,
    pose(on: boolean) { posed = on; },
    setPanel(controls: readonly SpatialControl[], caption: string) { offered = controls; immersive.setPanel({ controls, caption }); },
    /** Lets the right hand point at a button of the panel, or at its title. */
    pointAt(id: string) {
      const always = ['@recenter', '@pause', '@exit', '@cancel', '@nearer', '@further', ...(posed ? ['@pin'] : [])].map(one => ({ id: one, label: '', press: () => undefined }));
      const { title, buttons, high } = layOut(offered, always);
      const { x, y, wide, high: tall } = id === 'title' ? title : buttons.find(({ control }) => control.id === id)!.box;
      const sheet = rig().children.find(({ type }) => type === 'Group')!.children[0]!;
      headset.hands.right.pointAt(rig().worldToLocal(sheet.localToWorld(new Vector3((x + wide / 2) / WIDE - 0.5, 0.5 - (y + tall / 2) / high, 0))));
    },
    /** Where the person was put in the room, with the numbers of a matrix. */
    ground: () => rig().matrixWorld.toArray(),
    /** Where the cup is, and how the newest pin holds her. */
    cup: () => room.place('cup')!.p,
    pins: () => posing.held.filter(({ pinned }) => pinned).map(({ effector }) => effector),
    panel: () => rig().children.find(({ type }) => type === 'Group')!.position.toArray(),
    /** Where the headset is told that a place of the room is. */
    local: (place: Vector3) => rig().worldToLocal(place.clone()),
    pictures(count: number) { for (let at = 0; at < count; at += 1) headset.picture(); },
    /** Where her wrist and her ankles are. */
    limbs: () => ({ wrist: posing.place('rightHand').toArray(), feet: [posing.place('leftFoot').toArray(), posing.place('rightFoot').toArray()], held: posing.held.length }),
    /** Everything that could grow from one visit to the next, and what the flat page looks like. */
    count: () => ({
      session: headset.listeners.length, sessionFrames: headset.waiting, pageFrames: waiting.size, children: studio.scene.children.length,
      geometries: renderer.info.memory.geometries, textures: renderer.info.memory.textures, programs: renderer.info.programs!.length,
      camera: view.camera.position.toArray().map(one => Math.round(one * 100) / 100), lens: view.camera.fov, size: [canvas.width, canvas.height], presenting: renderer.xr.isPresenting, enabled: renderer.xr.enabled,
    }),
    /** How bright the picture of each eye is on average, and how much the two differ, from 0 to 255. */
    compare() {
      const { width, height, data } = headset.read();
      const half = width / 2;
      const sum = { left: 0, right: 0, apart: 0 };
      for (let row = 0; row < height; row += 1) for (let column = 0; column < half; column += 1) {
        const [left, right] = [data[(row * width + column) * 4]!, data[(row * width + column + half) * 4]!];
        sum.left += left; sum.right += right; sum.apart += Math.abs(left - right);
      }
      return { left: sum.left / half / height, right: sum.right / half / height, apart: sum.apart / half / height };
    },
    /** What both eyes see, as an address of a picture. */
    eyes() {
      const { width, height, data } = headset.read();
      const sheet = document.createElement('canvas');
      [sheet.width, sheet.height] = [width, height];
      const context = sheet.getContext('2d')!;
      const rows = new ImageData(width, height);
      for (let row = 0; row < height; row += 1) rows.data.set(data.subarray((height - 1 - row) * width * 4, (height - row) * width * 4), row * width * 4);
      context.putImageData(rows, 0, 0);
      return sheet.toDataURL();
    },
  };

  /** What goes along with the person. Only there while they are inside. */
  function rig() { return studio.scene.children.find(({ children }) => children.some(({ type }) => type === 'PerspectiveCamera'))!; }
}

const fixture = { open };
declare global { interface Window { immersed: typeof fixture } }
window.immersed = fixture;
