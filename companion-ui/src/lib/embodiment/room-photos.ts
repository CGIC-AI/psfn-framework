/** The browser can discard WebGL pixels on presentation. Copy both layers in
 * the same animation frame as the avatar render, then encode asynchronously. */
async function photograph(video: HTMLVideoElement | null, avatar: HTMLCanvasElement): Promise<File> {
  const videoWidth = video?.videoWidth ?? avatar.width;
  const videoHeight = video?.videoHeight ?? avatar.height;
  const { clientWidth: width, clientHeight: height } = avatar;
  if ((video && video.readyState < 2) || !videoWidth || !videoHeight || !width || !height || !avatar.width || !avatar.height) {
    throw new Error('No picture yet');
  }
  // Match the centered object-fit: cover preview, including portrait crops of landscape video.
  const cover = Math.max(width / videoWidth, height / videoHeight);
  const w = width / cover;
  const h = height / cover;
  const photo = document.createElement('canvas');
  // Keep the more detailed layer at its native resolution, within a phone-sized pixel budget.
  const scale = Math.min(Math.max(avatar.width / width, 1 / cover), 2560 / Math.max(width, height));
  photo.width = Math.round(width * scale);
  photo.height = Math.round(height * scale);
  try {
    const context = photo.getContext('2d', { alpha: false });
    if (!context) throw new Error('No drawing surface');
    if (video) {
      // Only the front lens is a mirror. Her pose and placement already match the screen.
      const mirror = video.hasAttribute('data-selfie');
      if (mirror) {
        context.save();
        context.translate(photo.width, 0);
        context.scale(-1, 1);
      }
      context.drawImage(video, (videoWidth - w) / 2, (videoHeight - h) / 2, w, h, 0, 0, photo.width, photo.height);
      if (mirror) context.restore();
    }
    context.drawImage(avatar, 0, 0, photo.width, photo.height);
    const name = `Live-AR-${new Date().toISOString().replace(/[:.]/gu, '-')}.jpg`;
    const blob = await new Promise<Blob | null>(resolve => { photo.toBlob(resolve, 'image/jpeg', 0.94); });
    if (!blob?.size) throw new Error('Photo encoding failed');
    return new File([blob], name, { type: blob.type });
  } finally {
    // Release the backing store promptly on phones with limited canvas memory.
    photo.width = photo.height = 0;
  }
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
}

/** A session-only strip. Cancelled and failed handoffs stay available for another try. */
export class RoomPhotos {
  private shots: Shot[] = [];
  private selected?: Shot;
  private readonly handedOff = new WeakSet<Shot>();
  private busy = false;
  private pending = false;
  private problem?: string;
  private downloadOnly = false;

  constructor(
    private video: HTMLVideoElement | null,
    private readonly canvas: HTMLCanvasElement,
    private readonly signal: AbortSignal,
    private readonly changed: () => void,
  ) {
    signal.addEventListener('abort', () => {
      for (const shot of this.shots) URL.revokeObjectURL(shot.href);
      this.shots = [];
      this.selected = undefined;
      this.pending = false;
    }, { once: true });
  }

  /** Changing lenses does not end the session or discard any unsaved photographs. */
  setSource(video: HTMLVideoElement | null): void {
    this.video = video;
    this.problem = undefined;
  }

  get controls(): RoomPhotoControls {
    return {
      shots: this.shots, selected: this.selected, busy: this.busy, problem: this.problem,
      take: this.take, select: this.select, remove: this.remove, share: this.downloadOnly ? undefined : this.share,
    };
  }

  private readonly take = (): void => {
    if (this.signal.aborted || this.busy) return;
    if (this.shots.length >= 8 && !this.shots.some(shot => this.handedOff.has(shot))) {
      this.problem = 'Save and remove a photo to make room for another.';
    } else {
      this.problem = undefined;
      this.busy = this.pending = true;
    }
    this.changed();
  };

  /** Called just after drawing. No extra canvas work unless the shutter was pressed. */
  afterDraw(): void {
    if (!this.pending) return;
    this.pending = false;
    void this.capture();
  }

  private async capture(): Promise<void> {
    try {
      const file = await photograph(this.video, this.canvas);
      if (this.signal.aborted) return;
      const shot = { file, href: URL.createObjectURL(file) };
      if (this.shots.length >= 8) {
        const oldest = this.shots.filter(saved => this.handedOff.has(saved)).at(-1)!;
        this.shots = this.shots.filter(saved => saved !== oldest);
        URL.revokeObjectURL(oldest.href);
      }
      this.shots = [shot, ...this.shots];
      this.selected = shot;
      this.downloadOnly = !supportsSharing(file);
      // Use the shutter's transient activation while we still have it.
      if (!this.downloadOnly) await this.offer(shot, true);
      else {
        const link = document.createElement('a');
        link.download = file.name;
        link.href = shot.href;
        link.click();
      }
    } catch {
      this.problem = 'Could not take a photo. Try again.';
    } finally {
      this.busy = false;
      if (!this.signal.aborted) this.changed();
    }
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

  /** A new tap can recover if encoding took longer than the browser allows. */
  private readonly share = async (): Promise<void> => {
    if (!this.selected || this.busy || this.downloadOnly) return;
    this.busy = true;
    this.problem = undefined;
    this.changed();
    try {
      await this.offer(this.selected, false);
    } finally {
      this.busy = false;
      if (!this.signal.aborted) this.changed();
    }
  };

  private async offer(shot: Shot, automatic: boolean): Promise<void> {
    try {
      await navigator.share({ files: [shot.file] });
      this.handedOff.add(shot);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      if (automatic) {
        this.problem = 'Tap the thumbnail, then Save or share to try again.';
      } else {
        this.downloadOnly = true;
        this.problem = 'Sharing unavailable. Download the photo instead.';
      }
    }
  }
}

function supportsSharing(file: File): boolean {
  try { return typeof navigator.share === 'function' && !!navigator.canShare?.({ files: [file] }); }
  catch { return false; }
}
