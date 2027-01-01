import { Matrix4, Quaternion, Vector3 } from 'three';

/**
 * A headset made of script: what WebXR shows a page, real enough that three.js draws both eyes with it. It follows the
 * specification where a page can notice: callbacks run once, an ended session refuses everything, a lost controller has
 * no pose, `select` comes between its start and its end and is missing when a press was taken away.
 */
const EYES = 0.064;
const PICTURE = { wide: 640, high: 640 } as const;

/** A place in the space of the floor, or null while nobody knows it. */
type Where = () => Matrix4 | null;
interface Space extends EventTarget { readonly where: Where; readonly guessed: () => boolean }
const space = (where: Where, guessed = (): boolean => false): Space => Object.assign(new EventTarget(), { where, guessed });

function rigid(matrix: Matrix4) {
  const [position, orientation, scale] = [new Vector3(), new Quaternion(), new Vector3()];
  matrix.decompose(position, orientation, scale);
  return { position, orientation, matrix: new Float32Array(matrix.elements) };
}

/** Counts who listens, also where a signal ends it. */
class Listened extends EventTarget {
  readonly heard: { readonly type: string; readonly listener: unknown }[] = [];

  override addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions): void {
    super.addEventListener(type, listener, options);
    if (this.heard.some(one => one.type === type && one.listener === listener)) return;
    this.heard.push({ type, listener });
    const { signal, once = false } = typeof options === 'object' ? options : {};
    signal?.addEventListener('abort', () => { this.forget(type, listener); }, { once: true });
    if (once) super.addEventListener(type, () => { this.forget(type, listener); }, { once: true });
  }

  override removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions): void {
    super.removeEventListener(type, listener, options);
    this.forget(type, listener);
  }

  private forget(type: string, listener: unknown): void {
    const at = this.heard.findIndex(one => one.type === type && one.listener === listener);
    if (at >= 0) this.heard.splice(at, 1);
  }
}

type Button = 'select' | 'squeeze';

/** A controller. Its ray begins where its grip is, and both are moved by hand. */
export class FakeHand {
  readonly place = new Vector3();
  readonly turn = new Quaternion();
  seen = true;
  /** Seen only by its own sensors: it knows how it is turned and guesses where it is. */
  guessed = false;
  readonly axes = [0, 0, 0, 0];
  readonly source: XRInputSource;

  constructor(readonly side: 'left' | 'right', private readonly headset: FakeHeadset) {
    const where: Where = () => (this.seen ? new Matrix4().compose(this.place, this.turn, new Vector3(1, 1, 1)) : null);
    this.source = {
      handedness: side, targetRayMode: 'tracked-pointer', profiles: ['generic-trigger-squeeze-thumbstick'],
      targetRaySpace: space(where, () => this.guessed), gripSpace: space(where, () => this.guessed), gamepad: { axes: this.axes, buttons: [] },
    } as unknown as XRInputSource;
  }

  /** Points it at a place, both in the space of the floor. */
  pointAt(target: Vector3): void { this.turn.setFromRotationMatrix(new Matrix4().lookAt(this.place, target, new Vector3(0, 1, 0))); }

  press(button: Button): void { this.headset.tell(`${button}start`, this.source); }
  /** `meant` is false when the system took the press away. */
  release(button: Button, meant = true): void {
    if (meant) this.headset.tell(button, this.source);
    this.headset.tell(`${button}end`, this.source);
  }
}

class FakeSession extends Listened {
  readonly inputSources: XRInputSource[] = [];
  renderState: { depthNear: number; depthFar: number; baseLayer?: FakeLayer } = { depthNear: 0.1, depthFar: 1000 };
  visibilityState: XRVisibilityState = 'visible';
  readonly environmentBlendMode = 'opaque';
  readonly enabledFeatures: string[] = [];
  over = false;
  readonly waiting = new Map<number, XRFrameRequestCallback>();
  private handle = 0;

  constructor(private readonly headset: FakeHeadset) { super(); }

  updateRenderState(next: Partial<FakeSession['renderState']>): void { this.refuseEnded(); Object.assign(this.renderState, next); }

  requestReferenceSpace(type: string): Promise<XRReferenceSpace> {
    const { headset } = this;
    if (this.over || (type === 'local-floor' && !headset.knowsFloor)) return Promise.reject(new DOMException('No such space.', 'NotSupportedError'));
    return Promise.resolve((type === 'local-floor' ? headset.floor : headset.local) as unknown as XRReferenceSpace);
  }

  requestAnimationFrame(callback: XRFrameRequestCallback): number {
    this.refuseEnded();
    this.waiting.set(this.handle += 1, callback);
    return this.handle;
  }

  cancelAnimationFrame(handle: number): void { this.waiting.delete(handle); }

  async end(): Promise<void> {
    this.refuseEnded();
    if (this.headset.keepsHold) throw new DOMException('Not now.', 'OperationError');
    this.over = true;
    await Promise.resolve();
    this.waiting.clear();
    this.dispatchEvent(new Event('end'));
  }

  private refuseEnded(): void { if (this.over) throw new DOMException('The session is over.', 'InvalidStateError'); }
}

/** What a session draws on: a picture of its own with both eyes side by side, as in a real headset, and not the canvas. */
class FakeLayer {
  readonly framebuffer: WebGLFramebuffer;
  readonly framebufferWidth: number;
  readonly framebufferHeight: number;
  readonly ignoreDepthValues = true;
  fixedFoveation = 0;

  constructor(_session: XRSession, private readonly gl: WebGL2RenderingContext, { framebufferScaleFactor = 1 }: XRWebGLLayerInit = {}) {
    this.framebufferWidth = Math.round(PICTURE.wide * 2 * framebufferScaleFactor);
    this.framebufferHeight = Math.round(PICTURE.high * framebufferScaleFactor);
    const before = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    this.framebuffer = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.framebuffer);
    for (const [format, attachment] of [[gl.RGBA8, gl.COLOR_ATTACHMENT0], [gl.DEPTH_COMPONENT24, gl.DEPTH_ATTACHMENT]] as const) {
      const sheet = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, sheet);
      gl.renderbufferStorage(gl.RENDERBUFFER, format, this.framebufferWidth, this.framebufferHeight);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attachment, gl.RENDERBUFFER, sheet);
    }
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, before);
  }

  getViewport({ eye }: XRView): { x: number; y: number; width: number; height: number } {
    const width = this.framebufferWidth / 2;
    return { x: eye === 'right' ? width : 0, y: 0, width, height: this.framebufferHeight };
  }

  /** What both eyes saw last, as rows from the bottom up. */
  read(): { readonly width: number; readonly height: number; readonly data: Uint8ClampedArray<ArrayBuffer> } {
    const { gl, framebufferWidth: width, framebufferHeight: height } = this;
    const before = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const data = new Uint8ClampedArray(width * height * 4);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.framebuffer);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(data.buffer));
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, before);
    return { width, height, data };
  }
}

export class FakeHeadset {
  /** Where the head is, above the real floor. */
  readonly head = { place: new Vector3(0, 1.62, 0), turn: new Quaternion() };
  readonly hands = { left: new FakeHand('left', this), right: new FakeHand('right', this) };
  readonly floor = space(() => new Matrix4());
  /** Begins where the head was. Somebody who sits there knows no floor. */
  readonly local = space(() => new Matrix4().makeTranslation(this.origin));
  private readonly origin = new Vector3(0, 1.62, 0);
  knowsFloor = true;
  tracksHead = true;
  /** Two eyes, or one for a picture on a wall. */
  eyes = 2;
  /** What it answers instead of opening, by the name of the error. */
  refuses: string | null = null;
  /** It does not let go when a page asks. */
  keepsHold = false;
  session: FakeSession | null = null;
  /** Waited for before a session is given out, as while somebody reads the question of the browser. */
  asks: Promise<void> = Promise.resolve();
  private time = 1000;

  readonly system = Object.assign(new EventTarget(), {
    isSessionSupported: async (mode: string) => mode === 'immersive-vr',
    requestSession: async (): Promise<XRSession> => {
      if (navigator.userActivation && !navigator.userActivation.isActive) throw new DOMException('Nobody has pressed anything.', 'SecurityError');
      if (this.session && !this.session.over) throw new DOMException('There is one already.', 'InvalidStateError');
      await this.asks;
      if (this.refuses) throw new DOMException('No.', this.refuses);
      this.origin.copy(this.head.place);
      this.session = new FakeSession(this);
      return this.session as unknown as XRSession;
    },
  });

  /** Takes the place of whatever this browser knows of headsets. */
  install(): this {
    Object.defineProperty(navigator, 'xr', { configurable: true, value: this.system });
    Object.assign(globalThis, { XRWebGLLayer: FakeLayer, XRWebGLBinding: undefined });
    if ('WebGL2RenderingContext' in globalThis) Object.assign(WebGL2RenderingContext.prototype, { makeXRCompatible: async () => undefined });
    return this;
  }

  /** Frame callbacks that wait for the next picture. */
  get waiting(): number { return this.session?.waiting.size ?? 0; }
  get listeners(): readonly string[] { return this.session?.heard.map(({ type }) => type) ?? []; }

  connect(...hands: readonly FakeHand[]): void { this.change(hands.map(({ source }) => source), []); }
  disconnect(...hands: readonly FakeHand[]): void { this.change([], hands.map(({ source }) => source)); }

  show(state: XRVisibilityState): void {
    const session = this.session!;
    session.visibilityState = state;
    session.dispatchEvent(new Event('visibilitychange'));
  }

  tell(type: string, inputSource: XRInputSource): void { this.session!.dispatchEvent(Object.assign(new Event(type), { inputSource, frame: this.frame() })); }

  /** One picture, so many milliseconds after the last one. A hidden session gets none, and neither does one that is over. */
  picture(milliseconds = 1000 / 90): void {
    this.time += milliseconds;
    const session = this.session!;
    if (session.visibilityState === 'hidden' || session.over) return;
    const callbacks = [...session.waiting.values()];
    session.waiting.clear();
    for (const callback of callbacks) callback(this.time, this.frame());
  }

  read(): ReturnType<FakeLayer['read']> { return this.session!.renderState.baseLayer!.read(); }

  private change(added: XRInputSource[], removed: XRInputSource[]): void {
    const session = this.session!;
    for (const source of removed) session.inputSources.splice(session.inputSources.indexOf(source), 1);
    session.inputSources.push(...added);
    session.dispatchEvent(Object.assign(new Event('inputsourceschange'), { added, removed }));
  }

  private frame(): XRFrame {
    const within = (base: Space, matrix: Matrix4): Matrix4 => base.where()!.clone().invert().multiply(matrix);
    return {
      getPose(of: Space, base: Space) {
        const matrix = of.where();
        return matrix && { transform: rigid(within(base, matrix)), emulatedPosition: of.guessed() };
      },
      getViewerPose: (base: Space) => {
        if (!this.tracksHead) return null;
        const head = within(base, new Matrix4().compose(this.head.place, this.head.turn, new Vector3(1, 1, 1)));
        return { transform: rigid(head), emulatedPosition: false, views: this.views(head) };
      },
    } as unknown as XRFrame;
  }

  private views(head: Matrix4): unknown[] {
    const { depthNear: near, depthFar: far } = this.session!.renderState;
    // Each eye sees further to its own side, as real lenses let it.
    const sides = this.eyes === 1 ? [['none', 0, 1, 1]] as const : [['left', -EYES / 2, 1.1, 0.8], ['right', EYES / 2, 0.8, 1.1]] as const;
    return sides.map(([eye, aside, left, right]) => ({
      eye, transform: rigid(head.clone().multiply(new Matrix4().makeTranslation(aside, 0, 0))),
      projectionMatrix: new Float32Array(new Matrix4().makePerspective(-near * left, near * right, near * 0.95, -near * 0.95, near, far).elements),
    }));
  }
}
