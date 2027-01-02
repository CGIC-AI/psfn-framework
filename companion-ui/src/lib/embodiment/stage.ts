import { AnimationMixer, PerspectiveCamera, Raycaster, Texture, Vector2, Vector3, WebGLRenderer, type Object3D } from 'three';
import type { EmbodimentActionPayload, EmbodimentGesture } from './protocol.js';
import { Beat, isDue } from './beat.js';
import { createOwnPicture, createStudioWall, type Backdrop } from './backdrop.js';
import type { Touch } from './actions/policy.js';
import { seeded } from './chance.js';
import { Companion, measure, type StageMotion } from './companion.js';
import type { GestureState, Reaction, TurnState } from './director.js';
import type { KeepStroke } from './finger.js';
import { reallyDraws } from './first-draw.js';
import type { Figure, StageInsets, StageShot } from './framing.js';
import { Hand } from './hand.js';
import { PictureGovernor } from './governor.js';
import { chooseFeatures, drawsRich, type HifiFeatures } from './hifi.js';
import type { Hifi } from './hifi/index.js';
import type { Editing, Immersive } from './editing/types.js';
import type * as Headset from './immersive/index.js';
import { LiveRoom, type LiveRoomState } from './live-room.js';
import type { LevelChange, StageInsides, StageStats, StageWatcher } from './measures.js';
import type { PhotoPoseControls } from './photo-poses.js';
import type { RoomEditor, RoomReport } from './editing/room.js';
import type { RoomMode } from './room-modes.js';
import type { Stride } from './walk.js';
import { approach, pause } from './ease.js';
import { loadModel } from './load-model.js';
import type { Side } from './hands.js';
import type { OneArmGestures } from './one-arm.js';
import type { CarryRefusal, CarryState } from './objects/carrier.js';
import { AvatarModelError } from './model-file.js';
import type { MouthShape, SpeechSource } from './mouth.js';
import { Passthrough, type PassthroughState } from './passthrough.js';
import { QuickLook, type QuickLookState } from './quick-look.js';
import { Picture } from './picture.js';
import { chooseDeviceClass, chooseProfile, readDevice, type DeviceClass, type QualityChoice } from './quality.js';
import type { ClipSubject, StageClipPlayer } from './editing/clip-player.js';
import type { PoseSubject, StagePoseEditing } from './editing/pose-editing.js';
import { Handling } from './reach/handling.js';
import type { Held, PoseFit, ReachOptions } from './reach/posing.js';
import { movedPose, type SavedPose } from './reach/saved-pose.js';
import type { Effector } from './reach/effectors.js';
import type { DebugView } from './debug/index.js';
import { disposeScenes } from './resources.js';
import { guessRoles } from './roles.js';
import { FIRST_SCENE, type StageBackdrop, type StageFraming, type StageLight, type StageLook } from './scene.js';
import { isSame, misplaced, movedIn, rootAt, type StageState } from './state.js';
import { Studio } from './studio.js';
import type { BodyRegion } from './touch.js';
import { View } from './view.js';
import type { AvatarPackage } from './sidecars/package.js';
import type { Places, Wardrobe } from './wardrobe/index.js';
import type * as World from './world/index.js';
import type { RoomView } from './world/furniture.js';
import { headingOf, type Standing } from './world/place.js';
import type { Room } from './world/room.js';
import type { Scene } from './world/scene.js';
import type { Going, Order, Posture } from './world/travel.js';

export interface StageModel {
  readonly data: File | ArrayBuffer;
  /** What each material is made of, by material name: skin, hair, cloth and so on. */
  readonly materialRoles?: Readonly<Record<string, string>> | undefined;
  /** Motions she needs from the first moment; more can follow with `addMotions`. */
  readonly motions?: readonly StageMotion[] | undefined;
  /** The package that the model came in. It gives her a wardrobe, and says what her materials are. */
  readonly avatar?: AvatarPackage | undefined;
}

export interface StageOptions {
  /** A compact avatar alone on an additive display. */
  readonly hud?: boolean;
  /** How much this device shall do; it cannot be changed later. */
  readonly quality?: QualityChoice;
  /** Where her small habits come from, as a whole number. The same one makes the same life, step for step, if she is asked for the same things. Without it every stage has one of its own. */
  readonly seed?: number;
  /** Gives the numbers from 0 to 1 itself, instead of the seed. */
  readonly random?: () => number;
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
  /** Something that a person should know about a room that was just edited. */
  readonly onRoomReport?: (report: RoomReport) => void;
  /** The stage has stopped for good and waits to be disposed. */
  readonly onFailed?: (error: unknown) => void;
}

/** What whoever stands on the stage can do right now. */
export interface StageAbilities {
  /** None while she keeps still. */
  readonly gestures: readonly EmbodimentGesture[];
  /** Whether parts of her can be led, which takes a figure with all of its limbs. */
  readonly poses: boolean;
  /** Whether there is a room around her and she has legs to walk through it. */
  readonly travels: boolean;
  /** She keeps still, as for people who prefer reduced motion. */
  readonly calm: boolean;
  /** She takes no steps, because the page has paused the stage or the graphics card took the picture away. */
  readonly paused: boolean;
}

/** How a room is entered. */
export interface SceneOptions {
  /** Where she is at once, instead of where the scene lets somebody in. */
  readonly start?: Standing;
  /** The anchor of a seat: she begins by sitting down there, which takes a little more than a second. */
  readonly seat?: string;
  /** Reads a GLB that the scene names. Without it, and where one cannot be read, the plain shapes stay. */
  readonly asset?: (path: string, signal: AbortSignal) => Promise<ArrayBuffer>;
}

/** What her hands can do with the things in the room. */
export interface StageObjects {
  /** The hands that can take something, which needs fingers. */
  readonly able: readonly Side[];
  /** Takes a thing by one of its grips. Null when she has begun; `state` tells how it goes on. */
  readonly pickUp: (side: Side, grip: string) => CarryRefusal | null;
  /** Puts down what this hand holds on a free surface. */
  readonly place: (side: Side, surface: string) => CarryRefusal | null;
  readonly state: (side: Side) => CarryState;
  /** The id of what a hand holds. */
  readonly holds: (side: Side) => string | null;
  /** Ends what this hand is doing. What it carries stays in it. */
  readonly interrupt: (side: Side) => void;
  /** Lets go at once. The thing settles below, or goes back to where it last stood. */
  readonly drop: (side: Side) => void;
  /** Whether furniture held this arm back in the last step. */
  readonly blocked: (side: Side) => boolean;
}

export interface EmbodimentStage {
  /** What the stage counts, put together when it is asked for. Null while nobody is there. `measureStage` finds out more. */
  readonly stats: StageStats | null;
  /** Lets somebody stand beside every picture, to measure it; one at a time. Null ends that. */
  watch: (watcher: StageWatcher | null) => void;
  /** The one animation loop. Whoever wants to do something for every picture joins it instead of starting another one. */
  readonly beat: Pick<Beat, 'join'>;
  readonly seed: number;
  /**
   * Begins anew with the same figure: no pose, no pins, nothing that was asked for, and no steps taken. She stands or sits
   * where she came into the room, and its things are back where the scene has them. What she wears and the view stay. With the same
   * seed the same life begins again. The promise waits for what makes the things solid.
   */
  reset: () => Promise<void>;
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
  /** Her gestures of one arm alone, beside what the rest of her does; null while nobody stands here or she keeps still. */
  readonly arms: OneArmGestures | null;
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
  /**
   * Puts her into a room with things in it, where she can walk, sit and reach for something, in place of the backdrop.
   * Null takes it away. She is there at once; the promise waits for the files of the things, and for what makes them
   * solid: until then `objects` is null. Not in a live room or a headset: there she stands as if there were no room
   * until that is over.
   */
  setScene: (scene: Scene | null, options?: SceneOptions) => Promise<void>;
  /** Where everything is right now. Whoever moves something says so here. */
  readonly room: Room | null;
  /** Sends her to an anchor, or makes her stand up; `going` tells how that is. False when something holds her feet, or she cannot walk here. */
  go: (order: Order) => boolean;
  readonly going: Going;
  /** Takes that back. She goes on to the closer place where she is held up. */
  halt: () => void;
  /**
   * True when something was put where she stands and no way leads out. Orders to go somewhere fail as blocked meanwhile. It ends when the
   * thing is taken away, or with `setFree`.
   */
  readonly stuck: boolean;
  /** Puts her at the closest place where she has room, standing, with empty hands. False when the room has none, or she does not travel. */
  setFree: () => Promise<boolean>;
  readonly posture: Posture;
  /** The anchor of the seat she uses. */
  readonly seat: string | null;
  /** Where she stands and how she is turned. */
  readonly standing: Standing | null;
  /** Lets her look at a place in the room instead of the person. Null gives her eyes back. */
  look: (at: readonly [x: number, y: number, z: number] | null) => void;
  /** Whether what she looks at is in her sight. */
  readonly sees: boolean;
  /** Her hands among the things. Null without a room, and while nobody here can use them. */
  readonly objects: StageObjects | null;
  /** Lets her arms give way to whoever pushes them, in this room and the next ones. At first they do not, and in the low profile they never do. */
  setYielding: (on: boolean) => void;
  /** Whether they do. False again by itself when the simulation got out of hand. */
  readonly yielding: boolean;
  /** Where the person touches her right now. Who may hear of it is for the page to ask. */
  readonly touches: readonly Touch[];
  /** Her clothes and her build. Null for somebody who came without a package. */
  readonly wardrobe: Wardrobe | null;
  /** Places on her that her package names, to fix something to them or to see where they are. Null without a package. */
  readonly places: Pick<Places, 'ids' | 'at' | 'fix'> | null;
  /** The idle motion of her package that she is in, or goes back to. A world can keep it with `idling`; null when there is none. */
  readonly idle: string | null;
  /** How she and the room are right now; null while nobody is here. What she holds is meant where it last stood, and a way she is on where it began. */
  snapshot: () => StageState | null;
  /**
   * Brings a state back: clothes, things, place, seat and pose. The room has to be there already. It is checked as a whole
   * first. Rejects with the reason when something does not fit, when the room changes or when `signal` is aborted while her
   * clothes are being fetched, and then she has on what she wore before and nothing has changed.
   */
  restore: (state: StageState, signal?: AbortSignal) => Promise<void>;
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
  /**
   * The way into a room around the person, for headsets with controllers. Ask for it before its button is shown: a
   * browser opens a headset only from the press itself, and the first call still has to load it.
   */
  immersive: () => Promise<Immersive>;
  prepareQuickLook: () => void;
  setPaused: (paused: boolean) => void;
  /** Keeps one pose and changes only the face, ears and tail, as it does for people who prefer reduced motion. */
  setStill: (still: boolean) => void;
  /** Shows handles on her hands, feet, hips and head, by which the person can take and pin her. Not in a live room. */
  setPosing: (on: boolean) => void;
  /** Poses, motions and the room, for somebody who changes them. Nothing of it is loaded before the first call. */
  editing: () => Promise<Editing>;
  /**
   * Brings a part of her to a place in the room, in metres, and keeps it there until null lets go of it. Call it again to
   * move the place. Her feet stand still meanwhile. False when somebody else holds that part, or nobody can be posed right now.
   */
  reach: (effector: Effector, target: readonly [x: number, y: number, z: number] | null, options?: ReachOptions) => boolean;
  /** Keeps a part of her where it is now, through everything else, or frees it. False when nobody can be posed. */
  pin: (effector: Effector, on: boolean) => boolean;
  /**
   * Draws over everything what the engine works with: the shapes that her physics knows, how far her arms looked ahead and what they met, and where
   * her parts and her arms shall be and where they are. It costs time, and is loaded only when somebody asks for it.
   */
  debug: (on: boolean) => Promise<void>;
  /** What is held or pinned right now, and how much is missing to where it shall be. */
  readonly held: readonly Held[];
  /** How she holds herself right now, with her pins, as JSON; null when nobody can be posed. */
  pose: () => SavedPose | null;
  /**
   * Whether a saved pose can be held by whoever stands here, without changing anything: made for this very build, made for another one but within her
   * reach, or refused, and why. Null when nobody can be posed.
   */
  poseFit: (pose: SavedPose) => PoseFit | null;
  /** Lets her hold a saved pose instead of her motion; null gives her back to it and frees all pins, unless `keepsPins` leaves those where they are. Either ends a clip that she shows. False, and no change, when the pose is broken or does not fit her. */
  takePose: (pose: SavedPose | null, options?: { readonly keepsPins?: boolean }) => boolean;
  dispose: () => void;
}

/** Whoever stands on the stage right now. */
interface Performer {
  readonly root: Object3D;
  readonly figure: Figure;
  /** Null for a plain model, which can only be looked at. */
  readonly companion: Companion | null;
  readonly wardrobe: Wardrobe | null;
  readonly places: Places | null;
  readonly governor: PictureGovernor;
  advance: (dt: number, eye: Vector3, still: boolean, stride?: Stride) => void;
  reset: () => void;
  dispose: () => void;
}

const MAX_PIXEL_RATIO = 2;
/** More pixels than the screen has are only drawn up to this many. */
const SPARE_PIXELS = 6_000_000;
/** A graphics context that has not come back by then will not. */
const GIVE_UP_MS = 10_000;
/** A context that goes away again and again is given up at this many times within so long. */
const LOSSES = { most: 4, ms: 60_000 } as const;
/** Pictures a second at most. A faster screen of a phone costs battery and heat, and nobody has shown that it is seen here. */
const RATE = { hud: 30, phone: 60, desktop: Infinity } as const;
/** So many changes of the quality are remembered. */
const CHANGES = 32;
const UNAVAILABLE = '3D rendering is unavailable on this device. You can still use sprites or chat.';
const NO_INSETS: StageInsets = { top: 0, bottom: 0 };
const ORIGIN: Readonly<Vector3> = new Vector3();
/** How late the camera comes after her when she walks, in seconds. */
const FOLLOW_SECONDS = 0.35;

/**
 * A stage for one companion on a canvas of its own. It knows nothing about the page around it: feed
 * it bytes, the state of the conversation, her actions and her voice.
 */
export function createEmbodimentStage(canvas: HTMLCanvasElement, options: StageOptions = {}): EmbodimentStage {
  let renderer: WebGLRenderer;
  try {
    renderer = new WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: options.hud ? 'low-power' : 'high-performance' });
  } catch {
    throw new AvatarModelError(UNAVAILABLE);
  }
  if (!reallyDraws(renderer)) {
    renderer.dispose();
    renderer.forceContextLoss();
    throw new AvatarModelError(UNAVAILABLE);
  }
  // One picture takes several passes, and all of them count.
  renderer.info.autoReset = false;
  const life = new AbortController();
  const { signal: ended } = life;
  // Registered before the camera controls, so a touch on her can hold them back.
  canvas.addEventListener('pointerdown', touch, { signal: ended });
  const device = readDevice(renderer.capabilities.maxTextureSize);
  const deviceClass = chooseDeviceClass(options.quality ?? 'auto', device);
  const features = chooseFeatures(options.quality ?? 'auto', device, options.hud, options.features);
  const rate = RATE[options.hud ? 'hud' : deviceClass];
  const seed = (options.seed ?? Math.floor(Math.random() * 2 ** 32)) >>> 0;
  const beat = new Beat();
  const profile = chooseProfile(options.quality ?? 'auto', device, options.hud);
  const hifi = drawsRich(features) ? features : null;
  let behind: Backdrop = createStudioWall();
  let place = 0;
  const studio = new Studio(renderer, { ...FIRST_SCENE, backdrop: 'studio' }, behind);
  const picture = new Picture(renderer, studio.scene, behind, deviceClass === 'desktop');
  const handling = new Handling(canvas, {
    // While somebody stands in the room with her, only their controllers take her.
    subject: () => (inside ? null : poseable()),
    camera: () => lens(),
    cast: point => cast(point).ray,
    changed() { stale = true; },
    holding(on) { view.enabled = !on && !live.view && !inside; },
  });
  studio.scene.add(handling.handles.group);
  /** What editors use. Null until one asks for it. */
  let editors: Promise<Editing> | null = null;
  let poses: StagePoseEditing | null = null;
  let clips: StageClipPlayer | null = null;
  const actors = new WeakMap<Companion, ClipSubject>();
  const view = new View(canvas);
  /** The camera of `view` knows her only at the place where the file has her. This one is the same, gone along with her. */
  const gone = new PerspectiveCamera();
  const carried = new Vector3();
  /** The room she is in, and what it looks like. */
  let room: { readonly now: Room; readonly world: typeof World; readonly view: RoomView; readonly life: AbortController; readonly options: SceneOptions } | null = null;
  /** Rearranging that room, once somebody has asked for it. */
  let arranging: RoomEditor | null = null;
  /** Counts what was asked for, because a room takes a moment to come. */
  let rooms = 0;
  let yielding = false;
  /** What was brought back last. Places that are still the same are saved as they were. */
  let brought: StageState | null = null;
  /** What shall stand behind her while there is no room. */
  let chosen: readonly [StageBackdrop, Blob?] = ['studio'];
  /** Where the lights have followed her to. */
  const lit = new Vector3();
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
  /** Ends her part in the loop. */
  let leave: (() => void) | null = null;
  /** When the last picture was drawn, and when the loop last came by. */
  let last = 0;
  let seen = 0;
  let pictures = 0;
  let drawMs: number | null = null;
  let stepMs: number | null = null;
  /** What `watcher` is told of the picture that is being made. */
  let simulated = { ms: 0, steps: 0, dropped: 0 };
  let drawnAt = 0;
  let levels: readonly LevelChange[] = [];
  let watcher: StageWatcher | null = null;
  let debugging: DebugView | null = null;
  let debugs = 0;
  const losses: number[] = [];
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
  let headset: Promise<ReturnType<typeof Headset.createImmersive>> | null = null;
  /** The canvas belongs to the room around the person. */
  let inside = false;
  /** They paused her from in there. */
  let resting = false;
  /** Where a controller has looked from last. */
  const insideEye = new Vector3();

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
    beat.pulse(performance.now());
    if (!performer || lost || paused || performer.companion?.refitting) return;
    const calm = still || lessMotion.matches;
    reportFraming('full', calm);
    studio.advance(elapsed);
    elsewhere(performer, true);
    simulate(performer, elapsed, eye, calm);
    underfoot(performer);
    draw(performer, () => { picture.drawPassthrough(camera); });
  });
  let wasPresenting = false;

  /** Whom the handles can take. An editor makes poses for somebody who stands still. */
  function poseable(): PoseSubject | null {
    const companion = performer?.companion;
    const posing = companion?.posing;
    if (!companion || !posing || live.busy || live.view || passthrough.presenting || paused || lost || clips?.state) return null;
    if (poses?.enabled && (companion.posture !== 'standing' || companion.moving)) return null;
    return { posing, handle: effector => companion.handle(effector), size: companion.size, standing: companion.standing, assume: pose => companion.assume(pose) };
  }

  /** Where the person looks from. */
  const watching = (): Vector3 => (inside ? insideEye : lens().position);

  /** Who can show a clip. */
  function actor(): ClipSubject | null {
    const companion = performer?.companion;
    if (!companion?.posing || companion.posture !== 'standing' || companion.moving || companion.refitting || live.busy || live.view || passthrough.presenting || lost) return null;
    const known = actors.get(companion);
    if (known) return known;
    const subject: ClipSubject = {
      posing: companion.posing,
      assume: pose => companion.assume(pose),
      get pose() { return companion.pose; },
      get focus() { return companion.focus; },
      set focus(at) { companion.focus = at; },
      get mask() { return companion.mask; },
      set mask(mask) { companion.mask = mask; },
      settle() { companion.advance(0, watching(), true); },
      rest() { companion.physics?.anew(); },
      drape() {
        const { physics } = companion;
        // Somebody who wants no motion sees cloth as her bones carry it, here as everywhere.
        if (!physics || still || lessMotion.matches) return true;
        if (physics.busy) return false;
        physics.anew();
        physics.advance(1 / 60, false);
        return true;
      },
    };
    actors.set(companion, subject);
    return subject;
  }

  function anchor(id: string): Vector3 | null {
    if (id === 'viewer') return watching().clone();
    const at = room?.now.anchor(id)?.world.p;
    return at ? new Vector3(...at) : null;
  }

  const visible = (): boolean => !lost && canvas.clientWidth > 0 && canvas.clientHeight > 0;

  /** Draws only while somebody can see it. */
  function run(): void {
    leave?.();
    leave = null;
    last = 0;
    beat.follows = passthrough.presenting || inside;
    if (!passthrough.presenting && !inside && performer && !paused && !document.hidden && visible()) leave = beat.join(tick);
  }

  function tick(now: number): void {
    const interval = now - seen;
    seen = now;
    if (last && !isDue(now - last, interval, rate)) return;
    const elapsed = last === 0 ? 0 : (now - last) / 1000;
    last = now;
    step(elapsed);
  }

  function step(elapsed: number): void {
    try { if (performer) play(performer, elapsed); } catch (error) { fail(error); }
  }

  const insides = (): StageInsides => ({ renderer, scene: studio.scene, bodies: performer?.companion?.objects?.hands.room.world.bodies.len() ?? null, losses: losses.length });

  /** Her steps for one picture, with a look at the clock before and after. */
  function simulate(current: Performer, elapsed: number, eye: Vector3, calm: boolean, stride?: Stride): void {
    const { companion } = current;
    const before = { steps: companion?.steps ?? 0, dropped: companion?.dropped ?? 0 };
    const from = performance.now();
    current.advance(elapsed, eye, calm, stride);
    const ms = performance.now() - from;
    simulated = { ms, steps: (companion?.steps ?? 0) - before.steps, dropped: (companion?.dropped ?? 0) - before.dropped };
    if (simulated.steps > 0) stepMs = ms / simulated.steps;
  }

  /** Everything that one picture sends to the graphics card. */
  function draw({ companion, governor: { level } }: Performer, paint: () => void): void {
    const { render } = renderer.info;
    debugging?.update({ things: companion?.objects?.hands.seen() ?? null, parts: companion?.posing?.parts.values() ?? [] });
    renderer.info.reset();
    watcher?.begin(insides());
    const from = performance.now();
    paint();
    const at = performance.now();
    drawMs = at - from;
    pictures += 1;
    const { ms: simulationMs, steps, dropped } = simulated;
    watcher?.end({ at, interval: drawnAt && at - drawnAt, steps, dropped, simulationMs, drawMs, calls: render.calls, triangles: render.triangles, level }, insides());
    drawnAt = at;
  }

  function reportFraming(shot: StageShot, calm: boolean): void {
    const drawn = calm ? 'still' : 'moving';
    if (shot !== framed?.shot || drawn !== framed.drawn) options.onFramed?.(framed = { shot, drawn });
  }

  /** A live room or a headset has a floor of its own. */
  function elsewhere({ companion }: Performer, away: boolean): void {
    if (companion) companion.away = away;
    if (room) room.view.root.visible = !away;
  }

  /** Lights and shadows where she is now. */
  function underfoot({ companion, figure }: Performer): void {
    const { x, y, z } = companion?.travelled ?? ORIGIN;
    if (lit.x !== x || lit.y !== y || lit.z !== z) {
      lit.set(x, y, z);
      studio.fit({ ...figure, x: figure.x + x, z: figure.z + z, floor: figure.floor + y, crown: figure.crown + y });
    }
    studio.ground(companion?.feet() ?? [], figure.floor + y, companion?.standing.yaw ?? 0);
  }

  function lens(): PerspectiveCamera {
    if (carried.lengthSq() === 0) return view.camera;
    gone.copy(view.camera);
    gone.position.add(carried);
    gone.updateMatrixWorld();
    return gone;
  }

  /** The camera goes after her; true while it still does. */
  function accompany(companion: Companion | null, elapsed: number): boolean {
    const { x, y, z } = companion?.travelled ?? ORIGIN;
    const away = Math.hypot(x - carried.x, z - carried.z);
    if (away < 1e-3 && carried.y === y) return false;
    const after = (from: number, to: number): number => approach(from, to, elapsed, FOLLOW_SECONDS);
    carried.set(after(carried.x, x), y, after(carried.z, z));
    return true;
  }

  function play(current: Performer, elapsed: number): void {
    const { companion, governor } = current;
    // She is changing. The last picture stays until she is done.
    if (companion?.refitting) return;
    const calm = still || lessMotion.matches;
    // She moves under the finger, and the camera does too.
    if (hand.at) companion?.feel(cast(hand.at).ray);
    handling.lead();
    hover(companion);
    // A still picture is hardly ever drawn, so it needs no saving; and another size would empty it.
    if (!calm && governor.frame(elapsed)) {
      sharpen(governor);
      levels = [...levels.slice(1 - CHANGES), { at: performance.now(), level: governor.level }];
    }
    if (companion?.physics) companion.physics.spare = governor.step.spare;
    const real = live.view;
    elsewhere(current, real !== null);
    if (real) {
      if (real.measured && real.frameId === undefined) {
        renderer.clear();
        return;
      }
      const stride = real.advance(elapsed, calm);
      reportFraming(real.photo?.shot ?? 'full', calm);
      const relit = studio.advance(elapsed);
      simulate(current, elapsed, real.camera.position, calm, stride);
      underfoot(current);
      const { backdrop } = real;
      if (backdrop) {
        if (relit) picture.refresh();
        picture.advance(backdrop.camera, elapsed);
        draw(current, () => { picture.draw(real.camera, backdrop.distance, governor.step.glow, backdrop.camera); });
      } else draw(current, () => { picture.drawPassthrough(real.camera); });
      live.afterDraw();
      return;
    }
    const expressing = (): boolean => companion?.expressing ?? false;
    // A camera that went after her head would lead the finger that holds it.
    const held = handling.holding || (arranging?.holding ?? false);
    if (!held) headMoved.copy(companion?.headMoved ?? ORIGIN);
    const follows = !held && accompany(companion, elapsed);
    const moved = view.advance(elapsed, headMoved, companion?.liftedHands()?.map(hand => hand.sub(carried)) ?? null);
    reportFraming(view.visible, calm);
    const relit = studio.advance(elapsed);
    if (relit) picture.refresh();
    const camera = lens();
    const changing = [moved, follows, stale, !calm, companion?.posing?.active ?? false, companion?.moving ?? false, expressing(), relit, picture.advance(camera, elapsed)];
    const move = (): void => { simulate(current, elapsed, camera.position, calm); };
    if (clips) clips.advance(move); else move();
    // After her: what she carries is where her hand is in this picture.
    const furnished = room?.view.follow() ?? false;
    if (!changing.includes(true) && !furnished && !expressing()) return;
    stale = false;
    handling.show();
    poses?.show();
    arranging?.draw();
    underfoot(current);
    draw(current, () => { if (options.hud) picture.drawPassthrough(camera); else picture.draw(camera, view.distance, governor.step.glow); });
  }

  function sharpen({ step: { pixels, shadow, rich: detail } }: PictureGovernor): void {
    const native = Math.min(devicePixelRatio || 1, MAX_PIXEL_RATIO);
    const spare = Math.sqrt(SPARE_PIXELS / Math.max(1, canvas.clientWidth * canvas.clientHeight));
    renderer.setPixelRatio(pixels <= 1 ? native * pixels : Math.max(native, Math.min(native * pixels, spare)));
    studio.setShadowSize(shadow);
    rich?.setDetail(detail, shadow);
  }

  function resize(): void {
    if (!passthrough.presenting && !inside && performer && visible()) {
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
    leaveHeadset();
    quickLook.clear();
    performer?.dispose();
    performer = null;
    picture.root = null;
    run();
    options.onFailed?.(error);
  }

  function cast(event: Pick<PointerEvent, 'clientX' | 'clientY'>): Raycaster {
    const camera = live.view?.camera ?? lens();
    const { left, top, width, height } = canvas.getBoundingClientRect();
    const caster = new Raycaster();
    caster.setFromCamera(new Vector2((event.clientX - left) / width * 2 - 1, 1 - (event.clientY - top) / height * 2), camera);
    return caster;
  }

  /** Nobody holds her any more, neither the person nor a program. Pins, a pose and what she carries stay. */
  function letGo(): void {
    clips?.stop();
    handling.stop();
    arranging?.cancel();
    handling.handles.group.visible = false;
    performer?.companion?.letGo();
  }

  function leaveHeadset(): void { void headset?.then(room => room.exit()).catch((error: unknown) => { console.error('The headset did not let go.', error); }); }

  /** Everything that the room around the person needs of this stage. */
  async function openHeadset(): Promise<ReturnType<typeof Headset.createImmersive>> {
    const { createArranging, createCarrying, createImmersive, createGrabbing, HeadsetPace } = await import('./immersive/index.js');
    const pace = new HeadsetPace(deviceClass, profile);
    /** Pictures a second, as soon as the headset has told. */
    let hertz: number | undefined;
    /** What is drawn follows how fast the headset is. The flat page sets its own again with its next size. */
    const spare = (): void => {
      const { step: { shadow, rich: detail, spare: coarse } } = pace;
      studio.setShadowSize(shadow);
      rich?.setDetail(detail, shadow);
      const physics = performer?.companion?.physics;
      if (physics) physics.spare = coarse;
    };
    const carrying = createCarrying(() => room?.now ?? null, () => performer?.companion?.objects ?? null);
    let arranged: { readonly by: RoomEditor; readonly things: Headset.RoomThings } | null = null;
    let grabbed: { readonly companion: Companion; readonly grabbing: Headset.Grabbing } | null = null;
    return createImmersive({
      renderer, scene: studio.scene,
      refusal: () => ended.aborted || !performer ? 'Nobody is here yet.'
        : lost ? 'The 3D view was interrupted. Try again in a moment.'
          : paused ? 'The figure is paused. Let it go on first.'
            : live.busy || headsetBusy ? 'Close the camera view first.' : null,
      standing() {
        const { x = 0, z = 0, floor = 0 } = performer?.figure ?? {};
        const { companion = null } = performer ?? {};
        return { at: new Vector3(x, floor, z).add(companion?.travelled ?? ORIGIN), yaw: companion?.standing.yaw ?? 0 };
      },
      room: () => room?.now ?? null,
      floored: () => room !== null || behind.solid,
      advance(elapsed, eye) {
        beat.pulse(performance.now());
        insideEye.copy(eye);
        // She is changing. Meanwhile nobody may move her or look at her.
        const changes = performer?.companion?.refitting ?? false;
        if (performer) performer.root.visible = !changes;
        if (!performer || changes) return;
        const calm = still || lessMotion.matches;
        reportFraming('full', calm);
        const shown = paused ? 0 : elapsed;
        studio.advance(shown);
        elsewhere(performer, false);
        const current = performer;
        const move = (): void => { simulate(current, shown, eye, calm); };
        if (clips) clips.advance(move); else move();
        room?.view.follow();
        underfoot(performer);
      },
      draw(camera) { if (performer) draw(performer, () => { picture.drawAround(camera, insideEye); }); else picture.drawAround(camera, insideEye); },
      grabbing() {
        const companion = performer?.companion;
        // A motion leads all of her.
        if (!handling.enabled || !companion?.posing || clips?.state) return null;
        if (grabbed?.companion !== companion) {
          grabbed = {
            companion, grabbing: createGrabbing({ posing: companion.posing, handle: effector => companion.handle(effector), size: companion.size }, {
              taken: (effector) => { if (handling.editor) handling.select(effector); },
              edited: () => handling.editor && ((effector) => { handling.edited(effector); }),
            }),
          };
        }
        return grabbed.grabbing;
      },
      touchable: {
        region: ray => options.onTouch ? performer?.companion?.touched(ray) ?? null : null,
        begin: (region, event) => (options.onTouch?.(region, event) ?? false) !== false,
        feel(ray) { performer?.companion?.feel(ray); },
      },
      things() {
        if (!room || clips?.state) return null;
        if (!arranging?.enabled) return carrying;
        if (arranged?.by !== arranging) arranged = { by: arranging, things: createArranging(() => room && { room: room.now, view: room.view }, arranging) };
        return arranged.things;
      },
      detail() {
        const next = pace.enter(hertz);
        spare();
        return next;
      },
      paced(elapsed, told = hertz) {
        if (told && told !== hertz) pace.rate = hertz = told;
        if (pace.paced(elapsed)) spare();
        return pace.foveation;
      },
      pause(on) {
        resting = on;
        if (on) performer?.companion?.letGo();
        // Whoever speaks or acts for her hears of it now, because the next picture may be far away.
        beat.pulse(performance.now());
      },
      presenting(on) {
        inside = on;
        view.enabled = !on;
        hand.release();
        letGo();
        if (arranging) arranging.group.visible = false;
        if (!on) {
          if (performer) performer.root.visible = true;
          picture.refresh();
          resize();
        }
        run();
      },
      failed: fail,
    });
  }

  function touch(event: PointerEvent): void {
    floorTap = null;
    // Who stands in the room has only their hands there.
    if (inside) return;
    if (arranging?.touch(event) || handling.touch(event)) return;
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

  async function prepare({ data, avatar, materialRoles: told = avatar?.sidecars.body?.materials ?? {}, motions = [] }: StageModel, signal: AbortSignal): Promise<Performer> {
    const model = await loadModel(data, signal);
    const root = model.gltf.scene;
    const materialRoles = Object.keys(told).length > 0 ? told : guessRoles(root);
    let companion: Companion | null = null;
    let wardrobe: Wardrobe | null = null;
    let places: Places | null = null;
    const mixer = new AnimationMixer(root);
    let random = options.random ?? seeded(seed);
    const dispose = (): void => {
      wardrobe?.dispose();
      places?.dispose();
      companion?.dispose();
      mixer.stopAllAction();
      mixer.uncacheRoot(root);
      disposeScenes(model.gltf.scenes);
    };
    try {
      if (model.vrm) {
        if (avatar) {
          const { Places, Wardrobe } = await import('./wardrobe/index.js');
          signal.throwIfAborted();
          const roles: Record<string, string> = { ...materialRoles };
          wardrobe = new Wardrobe(model.vrm, avatar, {
            dress: (garment, materials) => warmUp(garment, Object.assign(roles, materials), ended),
            async refit(swap) { await companion?.refit(swap, roles); clips?.again(); stale = true; },
          });
          places = new Places(model.vrm, avatar.sidecars, { dress: thing => warmUp(thing, guessRoles(thing), ended), changed: () => { stale = true; } });
        }
        companion = await Companion.from(model, model.vrm, { roles: materialRoles, physics: features.physics, contact: options.contact !== false, random: () => random(), traits: avatar?.sidecars, places });
        await companion.learn(motions, signal);
      } else if (model.gltf.animations[0]) mixer.clipAction(model.gltf.animations[0]).play();
      const figure = companion?.figure ?? measure(root, null);
      await warmUp(root, materialRoles, signal);
      return {
        root, companion, wardrobe, places, figure, dispose,
        governor: new PictureGovernor(deviceClass, rate),
        reset() {
          random = options.random ?? seeded(seed);
          companion?.reset();
          mixer.setTime(0);
        },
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
      if (room) { paper(room.view.root); room.view.shade(); }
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

  function setBackdrop(...next: readonly [StageBackdrop, Blob?]): Promise<void> {
    chosen = next;
    return room ? Promise.resolve() : putBehind(...next);
  }

  /** Puts her into the room that there is. Her hands follow as soon as what makes things solid is there. */
  function inhabit(companion: Companion, start?: Standing | null, seat?: string | null): Promise<void> {
    clips?.stop();
    companion.enter(room && { room: room.now, ...room.world }, start, seat);
    return companion.takeUp().catch((error: unknown) => { console.error('She cannot touch the things around her.', error); });
  }

  async function debug(on: boolean): Promise<void> {
    const asked = debugs += 1;
    if (on === (debugging !== null)) return;
    if (!on) {
      debugging!.dispose();
      debugging = null;
      performer?.companion?.objects?.hands.sleep();
      stale = true;
      return;
    }
    const { DebugView: View } = await import('./debug/index.js');
    if (ended.aborted || asked !== debugs) return;
    studio.scene.add((debugging = new View()).group);
    stale = true;
  }

  async function setFree(): Promise<boolean> {
    const { companion = null } = performer ?? {};
    const at = companion?.aside;
    if (!companion || !at) return false;
    letGo();
    const handy = inhabit(companion, at);
    carried.copy(companion.travelled);
    stale = true;
    await handy;
    return !companion.stuck;
  }

  function snapshot(): StageState | null {
    const { companion = null, wardrobe = null } = performer ?? {};
    if (!companion) return null;
    const { support: { at, seat }, objects, pose } = companion;
    const root = rootAt(at);
    return {
      root: brought && isSame(brought.root, root) ? brought.root : root,
      ...(seat === null ? { posture: 'standing' } : { posture: 'seated', seat }),
      ...wardrobe?.outfit ?? { garments: [], shape: {} },
      props: room ? movedIn(room.now, id => objects?.rest(id) ?? room!.now.place(id)!, brought?.props ?? []) : [],
      ...(pose && { pose }),
    };
  }

  async function restore(state: StageState, signal: AbortSignal): Promise<void> {
    const { companion = null, wardrobe = null } = performer ?? {};
    const mine = room;
    const { garments, shape, props, pose, seat, root: { p: [x, , z], q } } = state;
    const why = !companion ? 'nobody is here'
      : misplaced(state, mine?.now.scene ?? null)
        ?? (pose && (seat !== undefined || !companion.posing?.takes(movedPose(pose, state.root, rootAt(companion.standing)))) ? 'the figure cannot hold this pose' : null)
        ?? (!wardrobe && (garments.length > 0 || Object.keys(shape).length > 0) ? 'it has no wardrobe' : null);
    if (why !== null) throw new AvatarModelError(`This cannot be brought back: ${why}.`);
    const worn = wardrobe?.outfit;
    await wardrobe?.wear({ garments, shape });
    if (signal.aborted || room !== mine) {
      if (!ended.aborted) await wardrobe?.wear(worn!).catch((error: unknown) => { console.error('She could not change back.', error); });
      signal.throwIfAborted();
      throw new AvatarModelError('This cannot be brought back: the room has changed.');
    }
    letGo();
    companion!.assume(null);
    // Whatever she holds is put down first, or it would go back there afterwards.
    companion!.enter(null);
    for (const { id, mass, world } of mine?.now.objects ?? []) {
      const place = props.find(prop => prop.id === id)?.world ?? world;
      if (mass > 0 && place !== mine!.now.place(id)) mine!.now.move(id, place);
    }
    const handy = inhabit(companion!, mine && { x, z, yaw: headingOf(q) }, seat);
    if (pose) companion!.assume(pose);
    if (state.idle !== undefined) companion!.settle(state.idle);
    carried.copy(companion!.travelled);
    brought = state;
    stale = true;
    await handy;
  }

  async function reset(): Promise<void> {
    const { companion = null } = performer ?? {};
    if (!performer) return;
    hand.release();
    letGo();
    performer.reset();
    reportPoses();
    levels = [];
    pictures = 0;
    for (const { id, world } of room?.now.objects ?? []) if (room!.now.place(id) !== world) room!.now.move(id, world);
    brought = null;
    stale = true;
    if (!companion) return;
    companion.setTurn(turn);
    companion.yielding = yielding;
    const handy = room && inhabit(companion, room.options.start, room.options.seat);
    carried.copy(companion.travelled);
    await handy;
  }

  async function setScene(scene: Scene | null, options: SceneOptions = {}): Promise<void> {
    const { start, seat, asset } = options;
    const asked = rooms += 1;
    const world = scene && await import('./world/index.js');
    if (ended.aborted || asked !== rooms) return;
    room?.life.abort();
    room?.view.dispose();
    const now = world && new world.Room(scene!);
    const mine = room = now && { now, world, options, view: new world.RoomView(now, (added) => { paper(added); }), life: new AbortController() };
    if (mine) {
      paper(mine.view.root);
      mine.view.shade();
      studio.scene.add(mine.view.root);
    }
    let handy: Promise<void> | null = null;
    if (performer?.companion) {
      handy = inhabit(performer.companion, start, seat);
      carried.copy(performer.companion.travelled);
    }
    stale = true;
    brought = null;
    const files = mine && asset ? mine.now.objects.flatMap(({ id, asset: path }) => (path === undefined ? [] : [furnish(mine, id, path)])) : [];
    await Promise.all([mine ? putBehind('studio') : putBehind(...chosen), handy, ...files]);
  }

  /** Prepares things for the light. Before the better light is there they have to wait for it. */
  function paper(root: Object3D, roles: Readonly<Record<string, string>> = {}): void { if (rich || !hifi) studio.dress(root, roles); }

  /** Reads a model that the room names and prepares it for the light. Null when nobody has said how to read one. */
  async function modelOf(read: SceneOptions['asset'], path: string, signal: AbortSignal): Promise<Object3D | null> {
    if (!read) return null;
    const { gltf: { scene: model } } = await loadModel(await read(path, signal), signal);
    paper(model, guessRoles(model));
    return model;
  }

  /** Brings the better look of one thing. She can use the plain one meanwhile, and for good if this fails. */
  async function furnish({ view: into, options: { asset }, life: { signal } }: NonNullable<typeof room>, id: string, path: string): Promise<void> {
    try {
      const model = await modelOf(asset, path, signal);
      if (!model) return;
      if (signal.aborted) { disposeScenes([model]); return; }
      into.dress(id, model);
      stale = true;
    } catch (error) { if (!signal.aborted) console.error(`The model of ${id} could not be read.`, error); }
  }

  /** What it takes to change her poses, her motions and the room. */
  async function openEditors(): Promise<Editing> {
    const [{ createPoseEditing }, { createClipPlayer }, { createRoomEditing }] = await Promise.all([
      import('./editing/pose-editing.js'), import('./editing/clip-player.js'), import('./editing/room.js'),
    ]);
    ended.throwIfAborted();
    const changed = (): void => { stale = true; };
    const pose = poses = createPoseEditing({ canvas, handling, subject: poseable, camera: lens, cast: point => cast(point).ray, changed });
    const player = clips = createClipPlayer({ subject: actor, anchor, changed });
    const rearranging = arranging = createRoomEditing({
      canvas,
      subject() {
        if (!room || live.busy || live.view || passthrough.presenting || paused || lost) return null;
        const companion = performer?.companion;
        return { room: room.now, view: room.view, inside: companion ? { figure: companion.figure, standing: companion.standing, seat: companion.seat } : null };
      },
      around: () => inside,
      camera: () => lens(),
      cast: point => cast(point).ray,
      changed,
      holding(on) { view.enabled = !on && !live.view && !inside; },
      model: (path, signal) => modelOf(room?.options.asset, path, signal),
      async stand(at) { if (performer?.companion) await inhabit(performer.companion, at); },
      async takeUp() { if (performer?.companion && !performer.companion.objects) await performer.companion.takeUp().catch((error: unknown) => { console.error('She cannot touch the things around her.', error); }); },
      report(report) { options.onRoomReport?.(report); },
    });
    studio.scene.add(rearranging.group);
    return { pose, clips: player, room: rearranging };
  }

  async function putBehind(kind: StageBackdrop, own?: Blob): Promise<void> {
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
    if (performer) { lit.set(NaN, 0, 0); underfoot(performer); }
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
    leaveHeadset();
    run();
    options.onInterrupted?.(true);
    const now = performance.now();
    losses.push(now);
    if (now - (losses.at(-LOSSES.most) ?? -Infinity) < LOSSES.ms) {
      fail(new AvatarModelError('The 3D view was interrupted again and again. Reload the model to try once more.'));
      return;
    }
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
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      floorTap = null;
      hand.release();
      letGo();
    }
    run();
  }, { signal: ended });
  lessMotion.addEventListener('change', () => { stale = true; }, { signal: ended });
  for (const type of ['pointerup', 'pointercancel', 'blur']) {
    window.addEventListener(type, () => { view.turnable = true; }, { signal: ended });
  }
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);

  return {
    deviceClass,
    get stats() {
      if (!performer) return null;
      const { companion, governor: { level } } = performer;
      const { memory: { geometries, textures }, render: { calls, triangles }, programs } = renderer.info;
      return {
        points: companion?.physics?.points ?? null, milliseconds: companion?.physics?.milliseconds ?? null,
        steps: companion?.steps ?? 0, dropped: companion?.dropped ?? 0, stepMs, pictures, drawMs, calls, triangles,
        deviceClass, profile, level, levels, contacts: companion?.contacts ?? 0,
        owners: companion?.posing?.held.map(({ effector, owner, pinned }) => ({ effector, owner, pinned })) ?? [],
        held: { geometries, textures, programs: programs?.length ?? 0 }, losses: losses.length, seed,
      };
    },
    watch(next) { watcher = next; },
    beat,
    seed,
    reset: () => queue(reset),
    load: (model, signal) => queue(async (own) => {
      const next = await prepare(model, own);
      hand.release();
      letGo();
      if (performer) {
        live.close();
        quickLook.clear(true);
        studio.scene.remove(performer.root);
      }
      const { support = null } = performer?.companion ?? {};
      // What she holds stays in the room.
      performer?.dispose();
      performer = next;
      let handy: Promise<void> | null = null;
      if (next.companion) {
        next.companion.yielding = yielding;
        // Whoever comes instead of her is where she was.
        if (room) handy = inhabit(next.companion, support?.at, support?.seat);
      }
      reportPoses();
      next.companion?.setTurn(turn);
      next.companion?.mouth.hear(speech);
      studio.scene.add(next.root);
      picture.root = next.root;
      lit.set(NaN, 0, 0);
      underfoot(next);
      carried.copy(next.companion?.travelled ?? ORIGIN);
      view.show(next.figure);
      resize();
      await handy;
    }, signal),
    addMotions: (motions, signal) => queue(async (own) => {
      await performer?.companion?.learn(motions, own);
      if (!own.aborted && motions.some(motion => motion.kind === 'gesture' || motion.kind === 'idle')) reportPoses();
    }, signal),
    setTurn(next) { turn = next; performer?.companion?.setTurn(next); },
    act: action => performer?.companion?.act(action) ?? false,
    get abilities() {
      const companion = performer?.companion;
      return companion ? { gestures: still || lessMotion.matches ? [] : companion.gestures, poses: companion.posing !== null, travels: companion.travels, calm: still || lessMotion.matches, paused: paused || lost || resting } : null;
    },
    get gesture() { return performer?.companion?.gesture ?? 'none'; },
    get arms() { return still || lessMotion.matches ? null : performer?.companion?.arms ?? null; },
    get steps() { return performer?.companion?.steps ?? 0; },
    dropGesture() { performer?.companion?.dropGesture(); },
    react: reaction => performer?.companion?.react(reaction) ?? false,
    setSpeech(source) { speech = source; performer?.companion?.mouth.hear(source); },
    setMouth(shape) { performer?.companion?.mouth.cue(shape); },
    setBackdrop,
    setScene,
    get room() { return room?.now ?? null; },
    go(order) { stale = true; return !paused && !lost && !resting && (performer?.companion?.go(order) ?? false); },
    get going() { return performer?.companion?.going ?? 'none'; },
    halt() { performer?.companion?.halt(); },
    get stuck() { return performer?.companion?.stuck ?? false; },
    setFree,
    get posture() { return performer?.companion?.posture ?? 'standing'; },
    get seat() { return performer?.companion?.seat ?? null; },
    get standing() { return performer?.companion?.standing ?? null; },
    look(at) { if (performer?.companion) { performer.companion.focus = at && new Vector3(...at); stale = true; } },
    get sees() { return performer?.companion?.sees ?? false; },
    get objects() { return performer?.companion?.things ?? null; },
    setYielding(on) { yielding = on && features.yielding; if (performer?.companion) performer.companion.yielding = yielding; },
    get yielding() { return performer?.companion?.yielding ?? yielding; },
    get touches() { return performer?.companion?.touches ?? []; },
    get wardrobe() { return performer?.wardrobe ?? null; },
    get places() { return performer?.places ?? null; },
    get idle() { return performer?.companion?.idle ?? null; },
    snapshot,
    restore: (state, signal) => queue(own => restore(state, own), signal),
    setLight(light) { studio.set({ light }); },
    setLook(look) { studio.set({ look }); },
    setShot(next, insets = NO_INSETS) { view.setShot(next, insets); },
    resetView() { view.reset(); },
    toggleLiveRoom(mode) {
      if (live.busy) {
        if (mode) void live.switchTo(mode);
        else live.close();
      } else if (performer && !lost && !paused && !ended.aborted && !headsetBusy && !inside) void live.open(performer.figure, mode);
    },
    closeLiveRoom() { live.close(); },
    centerLiveRoom() { live.center(); },
    turnInRoom(direction) { live.view?.turn(direction); },
    toggleRoomTracking() { void live.toggleTracking(); },
    togglePassthrough() { if (performer && !lost && !paused && !live.busy && !inside) passthrough.toggle(performer.figure); },
    immersive() {
      headset ??= openHeadset().catch((error: unknown) => { headset = null; throw error; });
      return headset;
    },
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
    setPosing(on) { if (!poses?.enabled) handling.enabled = on; },
    editing() {
      editors ??= openEditors().catch((error: unknown) => { editors = null; throw error; });
      return editors;
    },
    reach(effector, target, reaching) {
      return !paused && !lost && !resting && (performer?.companion?.reach(effector, target && new Vector3(...target), reaching) ?? false);
    },
    pin(effector, on) {
      performer?.companion?.posing?.pin(effector, on);
      return Boolean(performer?.companion?.posing);
    },
    get held() { return performer?.companion?.posing?.held ?? []; },
    pose: () => performer?.companion?.posing?.saved() ?? null,
    debug,
    poseFit: pose => performer?.companion?.posing?.fit(pose) ?? null,
    takePose(pose, { keepsPins = false } = {}) {
      const companion = performer?.companion;
      if (!companion || (pose !== null && !companion.posing?.takes(pose))) return false;
      // A clip would give back the pose from before it.
      clips?.stop();
      return companion.assume(pose, keepsPins);
    },
    dispose() {
      if (ended.aborted) return;
      life.abort(new DOMException('The stage was disposed.', 'AbortError'));
      room?.life.abort();
      clearTimeout(giveUp);
      if (hovered) options.onHover?.(hovered = null);
      hand.release();
      poses?.dispose();
      clips?.dispose();
      handling.dispose();
      debugging?.dispose();
      arranging?.dispose();
      live.close();
      quickLook.clear();
      observer.disconnect();
      view.dispose();
      paused = true;
      run();
      // Shaders that are still being compiled have to finish before their materials may go.
      void Promise.all([working, passthrough.dispose(), headset?.then(room => room.dispose()).catch(() => undefined)]).then(() => {
        performer?.dispose();
        picture.root = performer = null;
        room?.view.dispose();
        picture.dispose();
        behind.dispose();
        studio.dispose();
        renderer.dispose();
        renderer.forceContextLoss();
      });
    },
  };
}
