import { AnimationMixer, Raycaster, Texture, Vector2, Vector3, WebGLRenderer, type Object3D } from 'three';
import type { EmbodimentActionPayload, EmbodimentGesture } from './protocol.js';
import { createOwnPicture, createStudioWall, type Backdrop } from './backdrop.js';
import { Companion, measure, type StageMotion } from './companion.js';
import type { GestureState, Reaction, TurnState } from './director.js';
import type { KeepStroke } from './finger.js';
import type { Figure, StageInsets, StageShot } from './framing.js';
import { Hand } from './hand.js';
import { chooseFeatures, drawsRich, type HifiFeatures } from './hifi.js';
import type { Hifi } from './hifi/index.js';
import { LiveRoom, type LiveRoomState } from './live-room.js';
import type { PhotoPoseControls } from './photo-poses.js';
import type { RoomMode } from './room-modes.js';
import type { Stride } from './walk.js';
import { pause } from './ease.js';
import { loadModel } from './load-model.js';
import { AvatarModelError } from './model-file.js';
import type { MouthShape, SpeechSource } from './mouth.js';
import { Passthrough, type PassthroughState } from './passthrough.js';
import { QuickLook, type QuickLookState } from './quick-look.js';
import { Picture } from './picture.js';
import { chooseDeviceClass, PictureGovernor, readDevice, type DeviceClass, type QualityChoice } from './quality.js';
import { Handling } from './reach/handling.js';
import type { Held, ReachOptions } from './reach/posing.js';
import type { SavedPose } from './reach/saved-pose.js';
import type { Effector } from './reach/solver.js';
import { disposeScenes } from './resources.js';
import { guessRoles } from './roles.js';
import { FIRST_SCENE, type StageBackdrop, type StageFraming, type StageLight, type StageLook } from './scene.js';
import { Studio } from './studio.js';
import type { BodyRegion } from './touch.js';
import { View } from './view.js';

export interface StageModel {
  readonly data: File | ArrayBuffer;
  /** What each material is made of, by material name: skin, hair, cloth and so on. */
  readonly materialRoles?: Readonly<Record<string, string>> | undefined;
  /** Motions she needs from the first moment; more can follow with `addMotions`. */
  readonly motions?: readonly StageMotion[] | undefined;
}

export interface StageOptions {
  /** A compact avatar alone on an additive display. */
  readonly hud?: boolean;
  /** How much this device shall do; it cannot be changed later. */
  readonly quality?: QualityChoice;
  /** Parts to add or leave out, whatever the quality and the device say. */
  readonly features?: Partial<HifiFeatures>;
  /** False lets her hands and hair sink into her, to compare. */
  readonly contact?: boolean;
  /** She was touched. Says whether the stroke is hers; otherwise it turns the view. */
  readonly onTouch?: (region: BodyRegion, event: PointerEvent) => KeepStroke;
  /** The mouse is over another part of her, or over none any more. */
  readonly onHover?: (region: BodyRegion | null) => void;
  /** Another part of her is in the picture than before, or it has become a still one or a moving one. */
  readonly onFramed?: (framing: StageFraming) => void;
  /** The graphics card took the picture away (true) or gave it back (false). */
  readonly onInterrupted?: (interrupted: boolean) => void;
  /** Available only on devices that support immersive AR. */
  readonly onPassthrough?: (next: PassthroughState) => void;
  readonly onLiveRoom?: (next: LiveRoomState) => void;
  readonly onPhotoPoses?: (next: PhotoPoseControls | null) => void;
  readonly onQuickLook?: (next: QuickLookState) => void;
  /** The stage has stopped for good and waits to be disposed. */
  readonly onFailed?: (error: unknown) => void;
}

/** What the simulation costs, for a page that measures it. */
export interface StageStats { readonly points: number; readonly milliseconds: number }

/** What whoever stands on the stage can do right now. */
export interface StageAbilities {
  /** None while she keeps still. */
  readonly gestures: readonly EmbodimentGesture[];
  /** Whether parts of her can be led, which takes a figure with all of its limbs. */
  readonly poses: boolean;
}

export interface EmbodimentStage {
  /** Null while nothing is simulated. */
  readonly stats: StageStats | null;
  /** The kind of model that suits this device and the chosen quality. */
  readonly deviceClass: DeviceClass;
  /** Shows a model as soon as it can move fluently; the one before stays until then. */
  load: (model: StageModel, signal?: AbortSignal) => Promise<void>;
  addMotions: (motions: readonly StageMotion[], signal?: AbortSignal) => Promise<void>;
  setTurn: (turn: TurnState) => void;
  /** What she does, as the gateway sends it. False when it was a repeat or nobody stands here yet. */
  act: (action: EmbodimentActionPayload) => boolean;
  /** Null while nobody stands here that can do anything. */
  readonly abilities: StageAbilities | null;
  /** How her newest gesture is going: `playing` until she is back from it, and then `over`; `none` if something cut it short. */
  readonly gesture: GestureState;
  /** Steps of 1/60 s that whoever stands here has taken so far. They take none while nobody draws them. */
  readonly steps: number;
  /** Breaks a gesture off; she comes back from wherever it is. */
  dropGesture: () => void;
  /** Her first answer to a touch. False while she acts out something she chose herself. */
  react: (reaction: Reaction) => boolean;
  /** What she is heard saying: a Web Audio analyser on the sound, or a function that returns its loudness. */
  setSpeech: (source: SpeechSource | null) => void;
  /** The shape of her mouth at this moment, from timed cues, instead of what the sound makes of it. Null goes back to the sound. */
  setMouth: (shape: Readonly<MouthShape> | null) => void;
  /** What stands behind her; `own` is the picture of the person. The one before stays until this one can be seen. */
  setBackdrop: (backdrop: StageBackdrop, own?: Blob) => Promise<void>;
  setLight: (light: StageLight) => void;
  setLook: (look: StageLook) => void;
  /** `insets` are the parts of the canvas that the page covers with its own controls. */
  setShot: (shot: StageShot, insets?: StageInsets) => void;
  resetView: () => void;
  /** Enter from the button press or return to the regular camera. */
  togglePassthrough: () => void;
  /** A mode opens or changes the composition. A second press with no mode closes it. */
  toggleLiveRoom: (mode?: RoomMode) => void;
  closeLiveRoom: () => void;
  centerLiveRoom: () => void;
  turnInRoom: (direction: -1 | 0 | 1) => void;
  toggleRoomTracking: () => void;
  prepareQuickLook: () => void;
  setPaused: (paused: boolean) => void;
  /** Keeps one pose and changes only the face, ears and tail, as it does for people who prefer reduced motion. */
  setStill: (still: boolean) => void;
  /** Shows handles on her hands, feet, hips and head, by which the person can take and pin her. Not in a live room. */
  setPosing: (on: boolean) => void;
  /**
   * Brings a part of her to a place in the room, in metres, and keeps it there until null lets go of it. Call it again to
   * move the place. Her feet stand still meanwhile. False when somebody else holds that part, or nobody can be posed right now.
   */
  reach: (effector: Effector, target: readonly [x: number, y: number, z: number] | null, options?: ReachOptions) => boolean;
  /** Keeps a part of her where it is now, through everything else, or frees it. False when nobody can be posed. */
  pin: (effector: Effector, on: boolean) => boolean;
  /** What is held or pinned right now, and how much is missing to where it shall be. */
  readonly held: readonly Held[];
  /** How she holds herself right now, with her pins, as JSON; null when nobody can be posed. */
  pose: () => SavedPose | null;
  /** Lets her hold a saved pose instead of her motion; null gives her back to it and frees all pins. False, and no change, when the pose is broken or does not fit her. */
  takePose: (pose: SavedPose | null) => boolean;
  dispose: () => void;
}

/** Whoever stands on the stage right now. */
interface Performer {
  readonly root: Object3D;
  readonly figure: Figure;
  /** Null for a plain model, which can only be looked at. */
  readonly companion: Companion | null;
  readonly governor: PictureGovernor;
  advance: (dt: number, eye: Vector3, still: boolean, stride?: Stride) => void;
  dispose: () => void;
}

const MAX_PIXEL_RATIO = 2;
/** More pixels than the screen has are only drawn up to this many. */
const SPARE_PIXELS = 6_000_000;
/** A graphics context that has not come back by then will not. */
const GIVE_UP_MS = 10_000;
const NO_INSETS: StageInsets = { top: 0, bottom: 0 };
const ORIGIN: Readonly<Vector3> = new Vector3();

/**
 * A stage for one companion on a canvas of its own. It knows nothing about the page around it: feed
 * it bytes, the state of the conversation, her actions and her voice.
 */
export function createEmbodimentStage(canvas: HTMLCanvasElement, options: StageOptions = {}): EmbodimentStage {
  let renderer: WebGLRenderer;
  try {
    renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: options.hud ? 'low-power' : 'high-performance' });
  } catch {
    throw new AvatarModelError('3D rendering is unavailable on this device. You can still use sprites or chat.');
  }
  const life = new AbortController();
  const { signal: ended } = life;
  // Registered before the camera controls, so a touch on her can hold them back.
  canvas.addEventListener('pointerdown', touch, { signal: ended });
  const device = readDevice(renderer.capabilities.maxTextureSize);
  const deviceClass = chooseDeviceClass(options.quality ?? 'auto', device);
  const features = chooseFeatures(options.quality ?? 'auto', device, options.hud, options.features);
  const hifi = drawsRich(features) ? features : null;
  let behind: Backdrop = createStudioWall();
  let place = 0;
  const studio = new Studio(renderer, { ...FIRST_SCENE, backdrop: 'studio' }, behind);
  const picture = new Picture(renderer, studio.scene, behind, deviceClass === 'desktop');
  const handling = new Handling(canvas, {
    subject() {
      const companion = performer?.companion;
      const posing = companion?.posing;
      if (!companion || !posing || live.busy || live.view || passthrough.presenting || paused || lost) return null;
      return { posing, handle: effector => companion.handle(effector), size: companion.size };
    },
    camera: () => view.camera,
    cast: point => cast(point).ray,
    changed() { stale = true; },
    holding(on) { view.enabled = !on && !live.view; },
  });
  studio.scene.add(handling.handles.group);
  const view = new View(canvas);
  const lessMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let rich: Hifi | null = null;
  let performer: Performer | null = null;
  let turn: TurnState = 'idle';
  let speech: SpeechSource | null = null;
  let paused = false;
  let still = false;
  let lost = false;
  /** The picture has to be drawn again even if nothing moves. */
  let stale = true;
  /** How far the camera thinks that she has carried her head. */
  const headMoved = new Vector3();
  let frame = 0;
  let last = 0;
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  let working: Promise<unknown> = Promise.resolve();
  /** What `onFramed` has told last. */
  let framed: StageFraming | null = null;

  const hand = new Hand({
    settled() { view.turnable = false; },
    released() { performer?.companion?.feel(null); },
  });
  /** Where the mouse has gone since the last picture, and the part of her that it was over. */
  let mouse: PointerEvent | 'gone' | null = null;
  let hovered: BodyRegion | null = null;
  if (options.onHover) {
    canvas.addEventListener('pointermove', (event) => { if (event.pointerType === 'mouse' && event.buttons === 0) mouse = event; }, { signal: ended });
    canvas.addEventListener('pointerleave', (event) => { if (event.buttons === 0) mouse = 'gone'; }, { signal: ended });
  }
  function hover(companion: Companion | null): void {
    if (!mouse) return;
    const next = mouse === 'gone' || live.view || handling.pointed ? null : companion?.touched(cast(mouse).ray) ?? null;
    mouse = null;
    if (next !== hovered) options.onHover?.(hovered = next);
  }
  let headsetBusy = false;
  let floorTap: PointerEvent | null = null;
  let roomMode: RoomMode | undefined;
  const quickLook = new QuickLook(options.onQuickLook);

  function reportPoses(): void {
    const poses = performer?.companion?.poses;
    options.onPhotoPoses?.(poses ? {
      choices: poses.choices, selected: poses.selected, moment: poses.moment,
      choose(id, moment) {
        if (ended.aborted || poses !== performer?.companion?.poses) return;
        poses.choose(id, moment);
        quickLook.clear(true);
        stale = true;
        reportPoses();
      },
    } : null);
  }

  const live = new LiveRoom(canvas, next => {
    if (next.phase === 'active') letGo();
    view.enabled = next.phase !== 'active';
    if (next.phase !== 'active' || next.switching) floorTap = null;
    const poses = performer?.companion?.poses;
    if (next.phase !== 'opening' && !next.switching && roomMode !== next.mode) {
      const previous = roomMode;
      roomMode = next.mode;
      if (poses) {
        if (!next.mode || (previous && next.mode === 'live')) poses.choose('');
        else if (next.mode !== 'live' && (!previous || previous === 'live') && !poses.layer) poses.choose('portrait');
        quickLook.clear(true);
        reportPoses();
      }
    }
    stale = true;
    if (next.phase === 'ready') picture.refresh();
    options.onLiveRoom?.(next);
  });

  const passthrough = new Passthrough(renderer, (next) => {
    headsetBusy = next.phase !== 'ready';
    if (passthrough.presenting) letGo();
    options.onPassthrough?.(next);
    if (next.phase === 'ready' && wasPresenting) {
      picture.refresh();
      resize();
    } else if (passthrough.presenting) run();
    wasPresenting = passthrough.presenting;
  }, (elapsed, camera, eye) => {
    if (!performer || lost || paused) return;
    const calm = still || lessMotion.matches;
    reportFraming('full', calm);
    studio.advance(elapsed);
    performer.advance(elapsed, eye, calm);
    studio.ground(performer.companion?.feet() ?? [], performer.figure.floor);
    picture.drawPassthrough(camera);
  });
  let wasPresenting = false;

  const visible = (): boolean => !lost && canvas.clientWidth > 0 && canvas.clientHeight > 0;

  /** Draws only while somebody can see it. */
  function run(): void {
    cancelAnimationFrame(frame);
    last = 0;
    if (!passthrough.presenting && performer && !paused && !document.hidden && visible()) frame = requestAnimationFrame(tick);
  }

  function tick(now: number): void {
    frame = requestAnimationFrame(tick);
    if (options.hud && last && now - last < 1000 / 30 - 1) return;
    const elapsed = last === 0 ? 0 : (now - last) / 1000;
    last = now;
    step(elapsed);
  }

  function step(elapsed: number): void {
    try { if (performer) play(performer, elapsed); } catch (error) { fail(error); }
  }

  function reportFraming(shot: StageShot, calm: boolean): void {
    const drawn = calm ? 'still' : 'moving';
    if (shot !== framed?.shot || drawn !== framed.drawn) options.onFramed?.(framed = { shot, drawn });
  }

  function play(current: Performer, elapsed: number): void {
    const { companion, governor } = current;
    const calm = still || lessMotion.matches;
    // She moves under the finger, and the camera does too.
    if (hand.at) companion?.feel(cast(hand.at).ray);
    handling.lead();
    hover(companion);
    // A still picture is hardly ever drawn, so it needs no saving; and another size would empty it.
    if (!calm && governor.frame(elapsed)) sharpen(governor);
    const room = live.view;
    if (room) {
      if (room.measured && room.frameId === undefined) {
        renderer.clear();
        return;
      }
      const stride = room.advance(elapsed, calm);
      reportFraming(room.photo?.shot ?? 'full', calm);
      const relit = studio.advance(elapsed);
      current.advance(elapsed, room.camera.position, calm, stride);
      studio.ground(companion?.feet() ?? [], current.figure.floor);
      if (room.backdrop) {
        if (relit) picture.refresh();
        picture.advance(room.backdrop.camera, elapsed);
        picture.draw(room.camera, room.backdrop.distance, governor.step.glow, room.backdrop.camera);
      } else picture.drawPassthrough(room.camera);
      live.afterDraw();
      return;
    }
    const expressing = (): boolean => companion?.expressing ?? false;
    // A camera that went after her head would lead the finger that holds it.
    if (!handling.holding) headMoved.copy(companion?.headMoved ?? ORIGIN);
    const moved = view.advance(elapsed, headMoved, companion?.liftedHands() ?? null);
    reportFraming(view.visible, calm);
    const relit = studio.advance(elapsed);
    if (relit) picture.refresh();
    const changing = [moved, stale, !calm, companion?.posing?.active ?? false, expressing(), relit, picture.advance(view.camera, elapsed)];
    current.advance(elapsed, view.camera.position, calm);
    if (!changing.includes(true) && !expressing()) return;
    stale = false;
    handling.show();
    studio.ground(companion?.feet() ?? [], current.figure.floor);
    if (options.hud) picture.drawPassthrough(view.camera);
    else picture.draw(view.camera, view.distance, governor.step.glow);
  }

  function sharpen({ step: { pixels, shadow, rich: detail } }: PictureGovernor): void {
    const native = Math.min(devicePixelRatio || 1, MAX_PIXEL_RATIO);
    const spare = Math.sqrt(SPARE_PIXELS / Math.max(1, canvas.clientWidth * canvas.clientHeight));
    renderer.setPixelRatio(pixels <= 1 ? native * pixels : Math.max(native, Math.min(native * pixels, spare)));
    studio.setShadowSize(shadow);
    rich?.setDetail(detail, shadow);
  }

  function resize(): void {
    if (!passthrough.presenting && performer && visible()) {
      sharpen(performer.governor);
      renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
      const keyboard = Boolean(canvas.closest('.app-shell[data-covered]:not([data-live-room])'));
      view.resize(canvas.clientWidth / canvas.clientHeight, keyboard
        ? window.matchMedia('(orientation: landscape)').matches ? 'beside' : 'above'
        : undefined);
      live.view?.resize(canvas.clientWidth / canvas.clientHeight);
      // Resizing has emptied the canvas after this frame's drawing was done.
      stale = true;
      step(0);
    }
    run();
  }

  function fail(error: unknown): void {
    hand.release();
    handling.stop();
    live.close();
    void passthrough.leave();
    quickLook.clear();
    performer?.dispose();
    performer = null;
    picture.root = null;
    run();
    options.onFailed?.(error);
  }

  function cast(event: Pick<PointerEvent, 'clientX' | 'clientY'>): Raycaster {
    const camera = live.view?.camera ?? view.camera;
    const { left, top, width, height } = canvas.getBoundingClientRect();
    const caster = new Raycaster();
    caster.setFromCamera(new Vector2((event.clientX - left) / width * 2 - 1, 1 - (event.clientY - top) / height * 2), camera);
    return caster;
  }

  /** Nobody holds her any more, neither the person nor a program. Pins and a pose stay. */
  function letGo(): void {
    handling.stop();
    handling.handles.group.visible = false;
    performer?.companion?.posing?.stop();
  }

  function touch(event: PointerEvent): void {
    floorTap = null;
    if (handling.touch(event)) return;
    if (!performer || live.view?.photo || !event.isPrimary || event.button !== 0) return;
    const { companion } = performer;
    if (!live.view && (!companion || !options.onTouch)) return;
    const { ray } = cast(event);
    const region = live.view?.measured && live.view.frameId === undefined ? null : companion?.touched(ray);
    if (region) {
      const keep = options.onTouch?.(region, event) ?? false;
      view.turnable = keep !== true;
      // Where touch is not offered she does not feel it either.
      if (keep) {
        hand.touch(event, keep);
        companion?.feel(ray);
      }
    } else if (live.view) floorTap = event;
  }

  canvas.addEventListener('pointerup', event => {
    const down = floorTap;
    floorTap = null;
    if (!down || event.pointerId !== down.pointerId || Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) > 12) return;
    if (live.view?.measured) {
      const { left, top, width, height } = canvas.getBoundingClientRect();
      live.place((event.clientX - left) / width, (event.clientY - top) / height);
    } else live.view?.walkTo(cast(event).ray);
  }, { signal: ended });
  canvas.addEventListener('pointercancel', () => { floorTap = null; }, { signal: ended });

  async function prepare({ data, materialRoles: told = {}, motions = [] }: StageModel, signal: AbortSignal): Promise<Performer> {
    const model = await loadModel(data, signal);
    const root = model.gltf.scene;
    const materialRoles = Object.keys(told).length > 0 ? told : guessRoles(root);
    let companion: Companion | null = null;
    const mixer = new AnimationMixer(root);
    const dispose = (): void => {
      companion?.dispose();
      mixer.stopAllAction();
      mixer.uncacheRoot(root);
      disposeScenes(model.gltf.scenes);
    };
    try {
      if (model.vrm) {
        companion = await Companion.from(model, model.vrm, { roles: materialRoles, physics: features.physics, contact: options.contact !== false });
        await companion.learn(motions, signal);
      } else if (model.gltf.animations[0]) mixer.clipAction(model.gltf.animations[0]).play();
      const figure = companion?.figure ?? measure(root, null);
      await warmUp(root, materialRoles, signal);
      return {
        root, companion, figure, dispose,
        governor: new PictureGovernor(deviceClass),
        advance(dt, eye, calm, stride) {
          if (companion) {
            companion.advance(dt, eye, calm, stride);
            studio.blush = companion.blush;
          } else if (!calm) mixer.update(dt);
        },
      };
    } catch (error) {
      dispose();
      throw error;
    }
  }

  /** Hands shaders and textures to the graphics card in small steps, so the page never freezes. */
  async function warmUp(root: Object3D, roles: Readonly<Record<string, string>>, signal: AbortSignal): Promise<void> {
    if (hifi && !rich) {
      const { Hifi } = await import('./hifi/index.js');
      signal.throwIfAborted();
      rich = studio.enrich(lamps => new Hifi(renderer, hifi, lamps));
      picture.hifi = rich;
    }
    await rich?.ready();
    const materials = studio.dress(root, roles);
    studio.scene.add(root);
    picture.compile(studio.scene, view.camera);
    rich?.compile(root, view.camera);
    studio.scene.remove(root);
    await compiled();
    signal.throwIfAborted();
    const textures = materials.flatMap(material => Object.values(material).filter(value => value instanceof Texture));
    for (const texture of new Set(textures)) {
      if (!lost) renderer.initTexture(texture);
      await pause();
      signal.throwIfAborted();
    }
  }

  /** compileAsync would wait for ever if the context were lost meanwhile. */
  async function compiled(): Promise<void> {
    const ready = (): boolean => (renderer.info.programs as { isReady?: () => boolean }[] | null)?.every(program => program.isReady?.() !== false) ?? true;
    while (!lost && !ready()) await pause(16);
  }

  async function setBackdrop(kind: StageBackdrop, own?: Blob): Promise<void> {
    const mine = place += 1;
    const next = kind === 'studio' ? createStudioWall()
      : kind === 'apartment' ? await import('./room/index.js').then(room => room.createApartment(ended))
        : createOwnPicture(await createImageBitmap(own ?? new Blob()));
    try {
      picture.compile(next.scene, view.camera, true);
      await compiled();
    } finally {
      // Somebody has picked something else meanwhile, or left.
      if (mine !== place || ended.aborted) next.dispose();
    }
    if (mine !== place || ended.aborted) return;
    behind.dispose();
    behind = next;
    studio.set({ backdrop: kind }, next);
    if (performer) studio.fit(performer.figure);
    picture.change(next);
  }

  /** One thing after the other: a model that is still loading must not be overtaken by its motions. */
  function queue(task: (signal: AbortSignal) => Promise<void>, signal?: AbortSignal): Promise<void> {
    const own = signal ? AbortSignal.any([signal, ended]) : ended;
    const result = working.then(async () => {
      own.throwIfAborted();
      await task(own);
    });
    working = result.catch(() => undefined);
    return result;
  }

  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    hand.release();
    letGo();
    lost = true;
    live.close();
    void passthrough.leave();
    run();
    options.onInterrupted?.(true);
    giveUp = setTimeout(() => { fail(new AvatarModelError('The 3D view was interrupted. Reload the model to continue.')); }, GIVE_UP_MS);
  }, { signal: ended });
  canvas.addEventListener('webglcontextrestored', () => {
    clearTimeout(giveUp);
    lost = false;
    stale = true;
    studio.restore();
    picture.refresh();
    // Its size may have changed meanwhile, or she arrived while nothing could be drawn.
    resize();
    options.onInterrupted?.(false);
  }, { signal: ended });
  document.addEventListener('visibilitychange', run, { signal: ended });
  lessMotion.addEventListener('change', () => { stale = true; }, { signal: ended });
  for (const type of ['pointerup', 'pointercancel', 'blur']) {
    window.addEventListener(type, () => { view.turnable = true; }, { signal: ended });
  }
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);

  return {
    deviceClass,
    get stats() {
      const physics = performer?.companion?.physics;
      return physics ? { points: physics.points, milliseconds: physics.milliseconds } : null;
    },
    load: (model, signal) => queue(async (own) => {
      const next = await prepare(model, own);
      hand.release();
      letGo();
      if (performer) {
        live.close();
        quickLook.clear(true);
        studio.scene.remove(performer.root);
      }
      performer?.dispose();
      performer = next;
      reportPoses();
      next.companion?.setTurn(turn);
      next.companion?.mouth.hear(speech);
      studio.scene.add(next.root);
      picture.root = next.root;
      studio.fit(next.figure);
      view.show(next.figure);
      resize();
    }, signal),
    addMotions: (motions, signal) => queue(async (own) => {
      await performer?.companion?.learn(motions, own);
      if (!own.aborted && motions.some(motion => motion.kind === 'gesture' || motion.kind === 'idle')) reportPoses();
    }, signal),
    setTurn(next) { turn = next; performer?.companion?.setTurn(next); },
    act: action => performer?.companion?.act(action) ?? false,
    get abilities() {
      const companion = performer?.companion;
      return companion ? { gestures: still || lessMotion.matches ? [] : companion.gestures, poses: companion.posing !== null } : null;
    },
    get gesture() { return performer?.companion?.gesture ?? 'none'; },
    get steps() { return performer?.companion?.steps ?? 0; },
    dropGesture() { performer?.companion?.dropGesture(); },
    react: reaction => performer?.companion?.react(reaction) ?? false,
    setSpeech(source) { speech = source; performer?.companion?.mouth.hear(source); },
    setMouth(shape) { performer?.companion?.mouth.cue(shape); },
    setBackdrop,
    setLight(light) { studio.set({ light }); },
    setLook(look) { studio.set({ look }); },
    setShot(next, insets = NO_INSETS) { view.setShot(next, insets); },
    resetView() { view.reset(); },
    toggleLiveRoom(mode) {
      if (live.busy) {
        if (mode) void live.switchTo(mode);
        else live.close();
      } else if (performer && !lost && !paused && !ended.aborted && !headsetBusy) void live.open(performer.figure, mode);
    },
    closeLiveRoom() { live.close(); },
    centerLiveRoom() { live.center(); },
    turnInRoom(direction) { live.view?.turn(direction); },
    toggleRoomTracking() { void live.toggleTracking(); },
    togglePassthrough() { if (performer && !lost && !paused && !live.busy) passthrough.toggle(performer.figure); },
    prepareQuickLook() {
      if (performer && !lost && !paused && !ended.aborted && !live.busy) {
        if (performer.companion?.poses.layer) step(0);
        if (performer) void quickLook.prepare(performer.root);
      }
    },
    setPaused(next) {
      if (next === paused) return;
      if (next) letGo();
      paused = next;
      if (paused) {
        hand.release();
        live.close();
        void passthrough.leave();
      }
      run();
    },
    setStill(next) { still = next; stale = true; },
    setPosing(on) { handling.enabled = on; },
    reach(effector, target, reaching) {
      const posing = performer?.companion?.posing;
      return posing && !paused && !lost ? posing.reach(effector, target && new Vector3(...target), reaching) : false;
    },
    pin(effector, on) {
      performer?.companion?.posing?.pin(effector, on);
      return Boolean(performer?.companion?.posing);
    },
    get held() { return performer?.companion?.posing?.held ?? []; },
    pose: () => performer?.companion?.posing?.saved() ?? null,
    takePose: pose => performer?.companion?.posing?.assume(pose) ?? false,
    dispose() {
      if (ended.aborted) return;
      life.abort(new DOMException('The stage was disposed.', 'AbortError'));
      clearTimeout(giveUp);
      if (hovered) options.onHover?.(hovered = null);
      hand.release();
      handling.dispose();
      live.close();
      quickLook.clear();
      observer.disconnect();
      view.dispose();
      paused = true;
      run();
      // Shaders that are still being compiled have to finish before their materials may go.
      void Promise.all([working, passthrough.dispose()]).then(() => {
        performer?.dispose();
        performer = null;
        picture.dispose();
        behind.dispose();
        studio.dispose();
        renderer.dispose();
        renderer.forceContextLoss();
      });
    },
  };
}
