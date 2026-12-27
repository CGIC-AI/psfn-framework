import type { Figure } from './framing.js';
import { FloorSession, hasNativeCamera, sendCamera, type FloorTracking } from './native-camera.js';
import type { RoomMode } from './room-modes.js';
import { RoomPhotos, type RoomPhotoControls } from './room-photos.js';
import { phoneRotation, RoomView } from './room-view.js';

export interface LiveRoomState {
  readonly phase: 'ready' | 'opening' | 'active';
  readonly mode?: RoomMode;
  readonly switching?: boolean;
  readonly cameraAvailable?: boolean;
  readonly native?: boolean;
  readonly floor?: FloorTracking;
  readonly swapSides?: () => void;
  readonly tracking?: 'off' | 'waiting' | 'on';
  readonly problem?: string;
  readonly photos?: RoomPhotoControls;
}

type OrientationSource = typeof DeviceOrientationEvent & { requestPermission?: () => Promise<string> };

/** Own one local camera preview. Never register this video as a source for chat. */
export class LiveRoom {
  view: RoomView | null = null;
  private photos?: RoomPhotos;
  private status: LiveRoomState = { phase: 'active' };
  private session?: AbortController;
  private tracking?: AbortController;

  private lens?: AbortController;
  private framing?: AbortController;
  private video: HTMLVideoElement | null = null;
  private figure?: Figure;
  private mode: RoomMode = 'live';
  private floor?: FloorSession;
  private readonly native = hasNativeCamera();
  private readonly cameraAvailable = this.native || typeof navigator.mediaDevices?.getUserMedia === 'function';

  constructor(private readonly canvas: HTMLCanvasElement, private readonly changed: (state: LiveRoomState) => void) {
    changed({ phase: 'ready', cameraAvailable: this.cameraAvailable, native: this.native || undefined });
  }

  get busy(): boolean { return !!this.session; }

  async open(figure: Figure, mode: RoomMode = 'live'): Promise<void> {
    if (this.session || document.hidden) return;
    const { signal } = this.session = new AbortController();
    this.figure = figure;
    this.status = { phase: 'opening', mode };
    this.changed(this.status);
    window.addEventListener('pagehide', () => this.close(), { signal });
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.close(); }, { signal });
    await this.show(mode);
  }

  async switchTo(mode: RoomMode): Promise<void> {
    if (!this.session || !this.view || this.photos?.controls.busy || this.photos?.controls.recording || this.status.switching || this.mode === mode) return;
    this.tracking?.abort();
    this.tracking = undefined;
    this.framing?.abort();
    this.status = { phase: 'active', mode, switching: true };
    this.report();
    await this.show(mode);
  }

  private async show(mode: RoomMode): Promise<void> {
    const session = this.session;
    if (!session) return;
    const selfie = mode === 'selfie';
    const measured = this.native && (mode === 'photo' || mode === 'live');
    try {
      if (measured) {
        if (!this.floor) {
          this.lens?.abort();
          this.video = null;
          const lens = this.lens = new AbortController();
          const view = this.view = new RoomView(this.figure!, this.canvas.clientWidth / (this.canvas.clientHeight || 1), mode, true);
          this.floor = new FloorSession(lens.signal, frame => view.track(frame), () => {
            if (this.status.phase === 'active' && !this.status.switching) this.report();
          });
          await sendCamera({ type: 'ar.start' });
          if (lens.signal.aborted) return;
        }
        this.frame(mode);
        return;
      }
      this.floor = undefined;
      if (mode === 'scene' || !this.video || selfie !== (this.mode === 'selfie')) {
        // Release the old track before asking iOS for the other camera.
        this.lens?.abort();
        this.video = null;
        if (mode !== 'scene') {
          const lens = this.lens = new AbortController();
          const video = await this.openLens(selfie, lens.signal);
          if (lens.signal.aborted) return;
          this.video = video;
        }
      }
      this.frame(mode);
    } catch (error) {
      if (session.signal.aborted) return;
      this.lens?.abort();
      this.video = null;
      this.floor = undefined;
      const problem = measured ? 'Could not start floor tracking. Allow camera access in Settings and try again.'
        : error instanceof DOMException && error.name === 'NotAllowedError'
        ? 'Allow camera access in the browser to use the camera.'
        : selfie ? 'Could not open the front camera. Close other camera apps or choose another mode.'
          : 'Could not open the camera. Close other camera apps and try again.';
      if (this.photos) this.frame('scene', problem);
      else this.close(problem);
    }
  }

  private frame(mode: RoomMode, problem?: string): void {
    if (!this.session || !this.figure) return;
    const { canvas, video } = this;
    this.mode = mode;
    this.photos ??= new RoomPhotos(video, canvas, this.session.signal, () => this.report());
    this.photos.setSource(video);
    if (!this.floor) this.view = new RoomView(this.figure, canvas.clientWidth / (canvas.clientHeight || 1), mode);
    this.framing = new AbortController();
    this.view?.photo?.bind(canvas, this.framing.signal);
    this.active(problem);
  }

  private async openLens(selfie: boolean, signal: AbortSignal): Promise<HTMLVideoElement> {
    const facingMode = selfie ? 'user' : 'environment';
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false, video: { facingMode: { ideal: facingMode }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    const stop = (): void => stream.getTracks().forEach(track => track.stop());
    if (signal.aborted) { stop(); throw signal.reason; }
    signal.addEventListener('abort', stop, { once: true });
    const track = stream.getVideoTracks()[0];
    if (!track || track.readyState === 'ended') throw new Error('Camera interrupted');
    const actual = track.getSettings?.().facingMode;
    if (selfie && actual && actual !== 'user') throw new Error('No front camera');
    const interrupted = (): void => this.close('Camera interrupted. Open the camera to try again.');
    track.addEventListener('ended', interrupted, { signal });
    const video = document.createElement('video');
    video.muted = video.autoplay = video.playsInline = true;
    video.setAttribute('aria-hidden', 'true');
    video.className = 'room-camera';
    video.toggleAttribute('data-selfie', selfie);
    video.addEventListener('error', interrupted, { signal });
    signal.addEventListener('abort', () => {
      video.pause();
      video.srcObject = null;
      video.remove();
    }, { once: true });
    this.canvas.before(video);
    video.srcObject = stream;
    await video.play();
    return video;
  }

  afterDraw(): void {
    if (!this.status.switching) this.photos?.afterDraw(this.view?.frameId);
  }

  center(): void {
    this.view?.center();
    this.floor?.center();
  }

  place(x: number, y: number): void { this.floor?.place(x, y); }

  private report(): void {
    const selfie = this.mode === 'selfie' && !this.status.switching;
    this.changed({
      ...this.status, cameraAvailable: this.cameraAvailable, native: this.native, floor: this.floor?.state,
      photos: this.status.switching ? undefined : this.photos?.controls,
      swapSides: selfie ? () => this.view?.photo?.swapSides() : undefined,
    });
  }

  private active(problem?: string): void {
    const available = !this.floor && this.mode === 'live' && typeof window.DeviceOrientationEvent !== 'undefined';
    this.status = { phase: 'active', mode: this.mode, tracking: available ? this.tracking ? 'on' : 'off' : undefined, problem };
    this.report();
  }

  /** Request motion separately, in the tap handler. Denial leaves manual placement usable. */
  async toggleTracking(): Promise<void> {
    const { view } = this;
    if (!view || view.measured || view.photo || this.status.switching) return;
    if (this.tracking) {
      this.tracking.abort();
      this.tracking = undefined;
      view.center();
      this.active();
      return;
    }
    const tracking = this.tracking = new AbortController();
    const { signal } = tracking;
    this.status = { phase: 'active', mode: this.mode, tracking: 'waiting' };
    this.report();
    const unavailable = (): void => {
      if (signal.aborted) return;
      tracking.abort();
      this.tracking = undefined;
      this.active('Motion unavailable. Tap the picture to move her.');
    };
    try {
      const source = window.DeviceOrientationEvent as OrientationSource;
      if (source.requestPermission && await source.requestPermission() !== 'granted') { unavailable(); return; }
      if (signal.aborted) return;
      const timeout = window.setTimeout(unavailable, 4000);
      signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
      let first = true;
      window.addEventListener('deviceorientation', event => {
        const pose = phoneRotation(event, window.screen.orientation?.angle ?? window.orientation ?? 0);
        if (!pose) return;
        view.follow(pose);
        if (first) { first = false; clearTimeout(timeout); this.active(); }
      }, { signal });
    } catch { unavailable(); }
  }

  close(problem?: string): void {
    if (!this.session) return;
    this.tracking?.abort();
    this.tracking = undefined;
    this.framing?.abort();
    this.session.abort();
    this.lens?.abort();
    this.floor = undefined;
    this.video = null;
    this.figure = undefined;
    this.session = undefined;
    this.photos = undefined;
    this.view = null;
    this.changed({ phase: 'ready', cameraAvailable: this.cameraAvailable, native: this.native, problem });
  }
}
