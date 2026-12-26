import type { Figure } from './framing.js';
import { RoomPhotos, type RoomPhotoControls } from './room-photos.js';
import { phoneRotation, RoomView } from './room-view.js';

export interface LiveRoomState {
  readonly phase: 'ready' | 'opening' | 'active';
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

  constructor(private readonly canvas: HTMLCanvasElement, private readonly changed: (state: LiveRoomState) => void) {
    if (typeof navigator.mediaDevices?.getUserMedia === 'function') changed({ phase: 'ready' });
  }

  get busy(): boolean { return !!this.session; }

  async open(figure: Figure): Promise<void> {
    if (this.session || document.hidden) return;
    const { canvas } = this;
    const session = this.session = new AbortController();
    const { signal } = session;
    this.changed({ phase: 'opening' });
    const interrupted = (): void => this.close('Camera interrupted. Tap Live AR to try again.');
    window.addEventListener('pagehide', () => this.close(), { signal });
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.close(); }, { signal });
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      });
      const stop = (): void => stream.getTracks().forEach(track => track.stop());
      if (signal.aborted) { stop(); return; }
      signal.addEventListener('abort', stop, { once: true });
      const track = stream.getVideoTracks()[0];
      if (!track || track.readyState === 'ended') { interrupted(); return; }
      track.addEventListener('ended', interrupted, { signal });
      const video = document.createElement('video');
      video.muted = video.autoplay = video.playsInline = true;
      video.setAttribute('aria-hidden', 'true');
      video.className = 'room-camera';
      video.addEventListener('error', interrupted, { signal });
      signal.addEventListener('abort', () => {
        video.pause();
        video.srcObject = null;
        video.remove();
      }, { once: true });
      canvas.before(video);
      video.srcObject = stream;
      await video.play();
      if (signal.aborted) return;
      this.photos = new RoomPhotos(video, canvas, signal, () => this.report());
      this.view = new RoomView(figure, canvas.clientWidth / (canvas.clientHeight || 1));
      this.active();
    } catch (error) {
      if (signal.aborted) return;
      this.close(error instanceof DOMException && error.name === 'NotAllowedError'
        ? 'Allow camera access in the browser to use Live AR.'
        : 'Could not open the camera. Close other camera apps and try again.');
    }
  }

  afterDraw(): void { this.photos?.afterDraw(); }

  private report(): void {
    this.changed({ ...this.status, photos: this.photos?.controls });
  }

  private active(problem?: string): void {
    const available = typeof window.DeviceOrientationEvent !== 'undefined';
    this.status = { phase: 'active', tracking: available ? this.tracking ? 'on' : 'off' : undefined, problem };
    this.report();
  }

  /** Request motion separately, in the tap handler. Denial leaves manual placement usable. */
  async toggleTracking(): Promise<void> {
    const { view } = this;
    if (!view) return;
    if (this.tracking) {
      this.tracking.abort();
      this.tracking = undefined;
      view.center();
      this.active();
      return;
    }
    const tracking = this.tracking = new AbortController();
    const { signal } = tracking;
    this.status = { phase: 'active', tracking: 'waiting' };
    this.report();
    const unavailable = (): void => {
      if (signal.aborted) return;
      tracking.abort();
      this.tracking = undefined;
      this.active('Motion unavailable. You can still place her by tapping the floor.');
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
    this.session.abort();
    this.session = undefined;
    this.photos = undefined;
    this.view = null;
    this.changed({ phase: 'ready', problem });
  }
}
