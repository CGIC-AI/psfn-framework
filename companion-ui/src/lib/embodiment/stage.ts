import { AnimationMixer, Raycaster, Texture, Vector2, Vector3, WebGLRenderer, type Object3D } from 'three';
import type { EmbodimentActionPayload } from '../../../../src/shared/contracts/embodiment-action.js';
import { Companion, measure, type StageMotion } from './companion.js';
import type { Reaction, TurnState } from './director.js';
import type { Figure, StageInsets, StageShot } from './framing.js';
import { loadModel } from './load-model.js';
import { AvatarModelError } from './model-file.js';
import type { SpeechSource } from './mouth.js';
import { chooseDeviceClass, PictureGovernor, readDevice, type DeviceClass, type QualityChoice } from './quality.js';
import { disposeScenes } from './resources.js';
import { Studio } from './studio.js';
import type { BodyRegion } from './touch.js';
import { View } from './view.js';

export interface StageModel {
  readonly data: File | ArrayBuffer;
  /** The kind of device the model was made for; without it the device itself decides. */
  readonly deviceClass?: DeviceClass | undefined;
  /** What each material is made of, by material name: skin, hair, cloth and so on. */
  readonly materialRoles?: Readonly<Record<string, string>> | undefined;
  /** Motions she needs from the first moment; more can follow with `addMotions`. */
  readonly motions?: readonly StageMotion[] | undefined;
}

export interface StageOptions {
  /** She was touched. Return true to keep the stroke; otherwise it turns the view. */
  readonly onTouch?: (region: BodyRegion, event: PointerEvent) => boolean;
  /** The graphics card took the picture away (true) or gave it back (false). */
  readonly onInterrupted?: (interrupted: boolean) => void;
  /** The stage has stopped for good and waits to be disposed. */
  readonly onFailed?: (error: unknown) => void;
}

export interface EmbodimentStage {
  /** The kind of model to fetch for this device and this choice. */
  deviceClass: (choice: QualityChoice) => DeviceClass;
  /** Shows a model as soon as it can move fluently; the one before stays until then. */
  load: (model: StageModel, signal?: AbortSignal) => Promise<void>;
  addMotions: (motions: readonly StageMotion[], signal?: AbortSignal) => Promise<void>;
  setTurn: (turn: TurnState) => void;
  /** What she does, as the gateway sends it. False when it was a repeat or nobody stands here yet. */
  act: (action: EmbodimentActionPayload) => boolean;
  /** Her first answer to a touch. False while she acts out something she chose herself. */
  react: (reaction: Reaction) => boolean;
  /** What she is heard saying: a Web Audio analyser on the sound, or a function that returns its loudness. */
  setSpeech: (source: SpeechSource | null) => void;
  /** `insets` are the parts of the canvas that the page covers with its own controls. */
  setShot: (shot: StageShot, insets?: StageInsets) => void;
  /** What the picture shows of her, also after somebody has moved the camera by hand. */
  visibleShot: () => StageShot;
  resetView: () => void;
  setPaused: (paused: boolean) => void;
  /** Keeps one pose and changes only the face, as it does for people who prefer reduced motion. */
  setStill: (still: boolean) => void;
  dispose: () => void;
}

/** Whoever stands on the stage right now. */
interface Performer {
  readonly root: Object3D;
  readonly figure: Figure;
  /** Null for a plain model, which can only be looked at. */
  readonly companion: Companion | null;
  readonly governor: PictureGovernor;
  advance: (dt: number, eye: Vector3, still: boolean) => void;
  dispose: () => void;
}

const MAX_PIXEL_RATIO = 2;
/** A graphics context that has not come back by then will not. */
const GIVE_UP_MS = 10_000;
const NO_INSETS: StageInsets = { top: 0, bottom: 0 };
const pause = (ms = 0): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * A stage for one companion on a canvas of its own. It knows nothing about the page around it: feed
 * it bytes, the state of the conversation, her actions and her voice.
 */
export function createEmbodimentStage(canvas: HTMLCanvasElement, options: StageOptions = {}): EmbodimentStage {
  let renderer: WebGLRenderer;
  try {
    renderer = new WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  } catch {
    throw new AvatarModelError('3D rendering is unavailable on this device. You can still use sprites or chat.');
  }
  const life = new AbortController();
  const { signal: ended } = life;
  // Registered before the camera controls, so a touch on her can hold them back.
  canvas.addEventListener('pointerdown', touch, { signal: ended });
  const studio = new Studio(renderer);
  const view = new View(canvas);
  const lessMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let performer: Performer | null = null;
  let turn: TurnState = 'idle';
  let speech: SpeechSource | null = null;
  let paused = false;
  let still = false;
  let lost = false;
  /** The picture has to be drawn again even if nothing moves. */
  let stale = true;
  let frame = 0;
  let last = 0;
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  let working: Promise<unknown> = Promise.resolve();

  const visible = (): boolean => !lost && canvas.clientWidth > 0 && canvas.clientHeight > 0;

  /** Draws only while somebody can see it. */
  function run(): void {
    cancelAnimationFrame(frame);
    last = 0;
    if (performer && !paused && !document.hidden && visible()) frame = requestAnimationFrame(tick);
  }

  function tick(now: number): void {
    const elapsed = last === 0 ? 0 : (now - last) / 1000;
    last = now;
    frame = requestAnimationFrame(tick);
    step(elapsed);
  }

  function step(elapsed: number): void {
    try { if (performer) play(performer, elapsed); } catch (error) { fail(error); }
  }

  function play(current: Performer, elapsed: number): void {
    const { companion, governor } = current;
    if (governor.frame(elapsed)) sharpen(governor);
    const calm = still || lessMotion.matches;
    const expressing = (): boolean => companion?.expressing ?? false;
    const moved = view.advance(elapsed, companion?.headMoved ?? new Vector3(), companion?.liftedHands() ?? null);
    const changing = [moved, stale, !calm, expressing()];
    current.advance(elapsed, view.camera.position, calm);
    if (!changing.includes(true) && !expressing()) return;
    stale = false;
    studio.ground(companion?.feet() ?? [], current.figure.floor);
    renderer.render(studio.scene, view.camera);
  }

  function sharpen(governor: PictureGovernor): void {
    renderer.setPixelRatio(Math.min(devicePixelRatio || 1, MAX_PIXEL_RATIO) * governor.step.pixels);
    studio.setShadowSize(governor.step.shadow);
  }

  function resize(): void {
    if (performer && visible()) {
      sharpen(performer.governor);
      renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
      view.resize(canvas.clientWidth / canvas.clientHeight);
      // Resizing has emptied the canvas after this frame's drawing was done.
      stale = true;
      step(0);
    }
    run();
  }

  function fail(error: unknown): void {
    performer?.dispose();
    performer = null;
    run();
    options.onFailed?.(error);
  }

  function touch(event: PointerEvent): void {
    const { companion } = performer ?? {};
    if (!companion || !options.onTouch || !event.isPrimary || event.button !== 0) return;
    const { left, top, width, height } = canvas.getBoundingClientRect();
    const caster = new Raycaster();
    caster.setFromCamera(new Vector2((event.clientX - left) / width * 2 - 1, 1 - (event.clientY - top) / height * 2), view.camera);
    const region = companion.touched(caster.ray);
    view.turnable = region === null || !options.onTouch(region, event);
  }

  async function prepare({ data, deviceClass, materialRoles = {}, motions = [] }: StageModel, signal: AbortSignal): Promise<Performer> {
    const model = await loadModel(data, signal);
    const root = model.gltf.scene;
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
        companion = await Companion.from(model, model.vrm);
        await companion.learn(motions, signal);
      } else if (model.gltf.animations[0]) mixer.clipAction(model.gltf.animations[0]).play();
      const figure = companion?.figure ?? measure(root, null);
      await warmUp(root, materialRoles, signal);
      return {
        root, companion, figure, dispose,
        governor: new PictureGovernor(deviceClass ?? suits('auto')),
        advance(dt, eye, calm) {
          if (companion) companion.advance(dt, eye, calm);
          else if (!calm) mixer.update(dt);
        },
      };
    } catch (error) {
      dispose();
      throw error;
    }
  }

  /** Hands shaders and textures to the graphics card in small steps, so the page never freezes. */
  async function warmUp(root: Object3D, roles: Readonly<Record<string, string>>, signal: AbortSignal): Promise<void> {
    const materials = studio.dress(root, roles);
    studio.scene.add(root);
    renderer.compile(studio.scene, view.camera);
    studio.scene.remove(root);
    // compileAsync would wait for ever if the context were lost meanwhile.
    const compiled = (): boolean => (renderer.info.programs as { isReady?: () => boolean }[] | null)?.every(program => program.isReady?.() !== false) ?? true;
    while (!lost && !compiled()) await pause(16);
    signal.throwIfAborted();
    const textures = materials.flatMap(material => Object.values(material).filter(value => value instanceof Texture));
    for (const texture of new Set(textures)) {
      if (!lost) renderer.initTexture(texture);
      await pause();
      signal.throwIfAborted();
    }
  }

  const suits = (choice: QualityChoice): DeviceClass => chooseDeviceClass(choice, readDevice(renderer.capabilities.maxTextureSize));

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
    lost = true;
    run();
    options.onInterrupted?.(true);
    giveUp = setTimeout(() => { fail(new AvatarModelError('The 3D view was interrupted. Reload the model to continue.')); }, GIVE_UP_MS);
  }, { signal: ended });
  canvas.addEventListener('webglcontextrestored', () => {
    clearTimeout(giveUp);
    lost = false;
    stale = true;
    studio.restore();
    // Its size may have changed meanwhile, or she arrived while nothing could be drawn.
    resize();
    options.onInterrupted?.(false);
  }, { signal: ended });
  document.addEventListener('visibilitychange', run, { signal: ended });
  lessMotion.addEventListener('change', () => { stale = true; }, { signal: ended });
  for (const type of ['pointerup', 'pointercancel']) {
    window.addEventListener(type, () => { view.turnable = true; }, { signal: ended });
  }
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);

  return {
    deviceClass: suits,
    load: (model, signal) => queue(async (own) => {
      const next = await prepare(model, own);
      if (performer) studio.scene.remove(performer.root);
      performer?.dispose();
      performer = next;
      next.companion?.setTurn(turn);
      next.companion?.mouth.hear(speech);
      studio.scene.add(next.root);
      studio.fit(next.figure);
      view.show(next.figure);
      resize();
    }, signal),
    addMotions: (motions, signal) => queue(async (own) => { await performer?.companion?.learn(motions, own); }, signal),
    setTurn(next) { turn = next; performer?.companion?.setTurn(next); },
    act: action => performer?.companion?.act(action) ?? false,
    react: reaction => performer?.companion?.react(reaction) ?? false,
    setSpeech(source) { speech = source; performer?.companion?.mouth.hear(source); },
    setShot(next, insets = NO_INSETS) { view.setShot(next, insets); },
    visibleShot: () => view.visible,
    resetView() { view.reset(); },
    setPaused(next) { if (next !== paused) { paused = next; run(); } },
    setStill(next) { still = next; stale = true; },
    dispose() {
      if (ended.aborted) return;
      life.abort(new DOMException('The stage was disposed.', 'AbortError'));
      clearTimeout(giveUp);
      observer.disconnect();
      view.dispose();
      paused = true;
      run();
      // Shaders that are still being compiled have to finish before their materials may go.
      void working.then(() => {
        performer?.dispose();
        performer = null;
        studio.dispose();
        renderer.dispose();
        renderer.forceContextLoss();
      });
    },
  };
}
