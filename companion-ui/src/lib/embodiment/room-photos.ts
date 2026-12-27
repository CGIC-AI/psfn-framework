import { hasNativeCamera, sendCamera } from './native-camera.js';

/** Copy immediately after the avatar draw, before WebGL discards its drawing buffer.
 * For a tracked frame leave the background clear. The app composites the exact
 * camera image that supplied that frame's projection. */
function drawFrame(video: HTMLVideoElement | null, avatar: HTMLCanvasElement, overlay: boolean,
  movie?: HTMLCanvasElement): HTMLCanvasElement {
  const output = movie ?? document.createElement('canvas');
  const videoWidth = video?.videoWidth ?? avatar.width;
  const videoHeight = video?.videoHeight ?? avatar.height;
  const { clientWidth: width, clientHeight: height } = avatar;
  if ((video && video.readyState < 2) || !videoWidth || !videoHeight || !width || !height || !avatar.width || !avatar.height) {
    throw new Error('No picture yet');
  }
  const cover = Math.max(width / videoWidth, height / videoHeight);
  // Have a fixed, even-sized movie target and a higher-resolution target for stills.
  if (!movie) {
    const scale = Math.min(Math.max(avatar.width / width, 1 / cover), 2560 / Math.max(width, height));
    output.width = Math.round(width * scale);
    output.height = Math.round(height * scale);
  }
  const context = output.getContext('2d', { alpha: overlay });
  if (!context) throw new Error('No drawing surface');
  if (overlay) context.clearRect(0, 0, output.width, output.height);
  if (video) {
    // Match the centered object-fit: cover preview and mirror only the front camera.
    const w = width / cover;
    const h = height / cover;
    const mirror = video.hasAttribute('data-selfie');
    if (mirror) {
      context.save();
      context.translate(output.width, 0);
      context.scale(-1, 1);
    }
    context.drawImage(video, (videoWidth - w) / 2, (videoHeight - h) / 2, w, h, 0, 0, output.width, output.height);
    if (mirror) context.restore();
  }
  context.drawImage(avatar, 0, 0, output.width, output.height);
  return output;
}

function encode(output: HTMLCanvasElement, frame?: number): { data: string; frame?: number } {
  const url = output.toDataURL(frame === undefined ? 'image/jpeg' : 'image/png', 0.94);
  const data = url.slice(url.indexOf(',') + 1);
  if (!data || data.length > 16 * 1024 * 1024) throw new Error('Cannot encode capture');
  return frame === undefined ? { data } : { data, frame };
}

function saveError(error: unknown, fallback: string): string {
  return error instanceof Error && error.message === 'photosDenied'
    ? 'Saved in the app. Allow Photos access in Settings to add it to your library.' : fallback;
}

async function jpeg(photo: HTMLCanvasElement): Promise<File> {
  const blob = await new Promise<Blob | null>(resolve => { photo.toBlob(resolve, 'image/jpeg', 0.94); });
  if (!blob?.size) throw new Error('Photo encoding failed');
  const name = `Camera-${new Date().toISOString().replace(/[:.]/gu, '-')}.jpg`;
  return new File([blob], name, { type: blob.type });
}

interface Shot {
  readonly href: string;
  readonly file: File;
}

export interface RoomPhotoControls {
  readonly shots: readonly Shot[];
  readonly selected?: Shot;
  readonly busy: boolean;
  readonly problem?: string;
  readonly take: () => void;
  readonly select: (shot: Shot) => void;
  readonly remove: () => void;
  readonly share?: () => Promise<void>;
  readonly recording?: boolean;
  readonly toggleRecording?: () => Promise<void>;
  readonly saved?: string;
}

/** The installed app writes directly to Photos. A browser downloads each JPEG and
 * keeps a short strip for a second download or an explicitly requested share. */
export class RoomPhotos {
  private shots: Shot[] = [];
  private selected?: Shot;
  private busy = false;
  private pending = false;
  private retries = 0;
  private problem?: string;
  private saved?: string;
  private downloadOnly = false;
  private readonly native = hasNativeCamera();
  private movie?: HTMLCanvasElement;
  private sending = false;
  private lastFrame = -Infinity;

  constructor(
    private video: HTMLVideoElement | null,
    private readonly canvas: HTMLCanvasElement,
    private readonly signal: AbortSignal,
    private readonly changed: () => void,
  ) {
    signal.addEventListener('abort', () => {
      if (this.movie) void this.finishMovie().catch(() => {});
      for (const shot of this.shots) URL.revokeObjectURL(shot.href);
      this.shots = [];
      this.selected = undefined;
      this.pending = false;
    }, { once: true });
  }

  setSource(video: HTMLVideoElement | null): void {
    this.video = video;
    this.problem = this.saved = undefined;
  }

  get controls(): RoomPhotoControls {
    return {
      shots: this.shots, selected: this.selected, busy: this.busy, problem: this.problem, saved: this.saved,
      take: this.take, select: this.select, remove: this.remove, share: this.native || this.downloadOnly ? undefined : this.share,
      recording: Boolean(this.movie), toggleRecording: this.native ? this.toggleRecording : undefined,
    };
  }

  private readonly take = (): void => {
    if (this.signal.aborted || this.busy) return;
    this.problem = this.saved = undefined;
    this.retries = 0;
    this.busy = this.pending = true;
    this.changed();
  };

  /** Called only with freshly drawn pixels. Send at most one video frame at a time. */
  afterDraw(frame?: number): void {
    if (this.pending) {
      this.pending = false;
      void this.capture(frame);
    }
    if (this.movie && Math.abs((this.canvas.clientWidth / this.canvas.clientHeight) / (this.movie.width / this.movie.height) - 1) > 0.02) {
      if (!this.busy) void this.toggleRecording();
      return;
    }
    if (this.movie && !this.sending && performance.now() - this.lastFrame >= 1000 / 18) {
      this.lastFrame = performance.now();
      void this.sendFrame(this.movie, frame);
    }
  }

  private async capture(frame?: number): Promise<void> {
    let photo: HTMLCanvasElement | undefined;
    try {
      if (frame !== undefined) void sendCamera({ type: 'photo.pin', frame }).catch(() => {});
      photo = drawFrame(this.video, this.canvas, frame !== undefined);
      if (this.native) {
        await sendCamera({ type: 'photo', ...encode(photo, frame) });
        this.saved = 'Photo saved';
        return;
      }
      const file = await jpeg(photo);
      if (this.signal.aborted) return;
      const shot = { file, href: URL.createObjectURL(file) };
      if (this.shots.length >= 8) URL.revokeObjectURL(this.shots.pop()!.href);
      this.shots = [shot, ...this.shots];
      this.selected = shot;
      this.downloadOnly = !supportsSharing(file);
      const link = document.createElement('a');
      link.download = file.name;
      link.href = shot.href;
      link.click();
    } catch (error) {
      if (frame !== undefined && error instanceof Error && error.message === 'staleFrame' && this.retries++ < 2) this.pending = true;
      else this.problem = this.native ? saveError(error, 'Could not save this photo. Check available storage.') : 'Could not take a photo. Try again.';
    } finally {
      if (photo) photo.width = photo.height = 0;
      this.busy = this.pending;
      if (!this.signal.aborted) this.changed();
    }
  }

  private readonly toggleRecording = async (): Promise<void> => {
    if (this.busy || this.signal.aborted) return;
    this.busy = true;
    this.problem = this.saved = undefined;
    this.changed();
    try {
      if (this.movie) {
        await this.finishMovie();
        this.saved = 'Video saved';
      } else {
        const { clientWidth: w, clientHeight: h } = this.canvas;
        if (!w || !h) throw new Error('No camera size');
        const scale = Math.min(720 / Math.min(w, h), 1920 / Math.max(w, h));
        const movie = document.createElement('canvas');
        movie.width = Math.round(w * scale / 2) * 2;
        movie.height = Math.round(h * scale / 2) * 2;
        await sendCamera({ type: 'video.start', width: movie.width, height: movie.height });
        this.lastFrame = -Infinity;
        this.movie = movie;
        if (this.signal.aborted) await this.finishMovie();
      }
    } catch (error) {
      this.problem = saveError(error, 'Could not save the video. Check available storage.');
    } finally {
      this.busy = false;
      if (!this.signal.aborted) this.changed();
    }
  };

  private async sendFrame(movie: HTMLCanvasElement, frame?: number): Promise<void> {
    this.sending = true;
    try {
      drawFrame(this.video, this.canvas, frame !== undefined, movie);
      await sendCamera({ type: 'video.frame', ...encode(movie, frame) });
    } catch {
      if (this.movie === movie) {
        this.problem = 'Recording interrupted.';
        await this.finishMovie().catch(() => {});
        if (!this.signal.aborted) this.changed();
      }
    } finally {
      this.sending = false;
    }
  }

  private async finishMovie(): Promise<void> {
    if (!this.movie) return;
    this.movie.width = this.movie.height = 0;
    this.movie = undefined;
    await sendCamera({ type: 'video.stop' });
  }

  private readonly select = (shot: Shot): void => {
    if (this.busy || !this.shots.includes(shot)) return;
    this.selected = shot;
    this.problem = undefined;
    this.changed();
  };

  private readonly remove = (): void => {
    if (!this.selected || this.busy) return;
    URL.revokeObjectURL(this.selected.href);
    this.shots = this.shots.filter(shot => shot !== this.selected);
    this.selected = this.shots[0];
    this.problem = undefined;
    this.changed();
  };

  private readonly share = async (): Promise<void> => {
    if (!this.selected || this.busy || this.downloadOnly) return;
    this.busy = true;
    this.problem = undefined;
    this.changed();
    try {
      await navigator.share({ files: [this.selected.file] });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      this.downloadOnly = true;
      this.problem = 'Sharing unavailable. Download the photo instead.';
    } finally {
      this.busy = false;
      if (!this.signal.aborted) this.changed();
    }
  };
}

function supportsSharing(file: File): boolean {
  try { return typeof navigator.share === 'function' && !!navigator.canShare?.({ files: [file] }); }
  catch { return false; }
}
