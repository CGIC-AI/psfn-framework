import { COMPANION_SIGHT_MAX_BASE64_CHARACTERS, type CompanionSightSource } from '../../../src/shared/contracts/companion-sight.js';

/** Letters on a desktop have to stay readable. A face does not need as much. */
const MAX_EDGE: Readonly<Record<CompanionSightSource, number>> = { desktop: 1_600, front_camera: 1_024, back_camera: 1_280 };
const JPEG_PREFIX = 'data:image/jpeg;base64,';
/** Tried in this order until a picture is small enough to send. */
const STEPS = [[1, 0.8], [1, 0.6], [0.75, 0.6], [0.5, 0.6]] as const;
/** Root mean square of 16 bit samples. A quiet room stays below it. */
const LOUD = 400;

/** One still picture of what a video shows now, as the base64 of a JPEG. Null while it shows nothing yet. */
export function stillOf(video: HTMLVideoElement, source: CompanionSightSource, limit = COMPANION_SIGHT_MAX_BASE64_CHARACTERS): string | null {
  const { videoWidth, videoHeight } = video;
  if (videoWidth === 0 || videoHeight === 0 || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return null;
  try {
    return encodePicture(video, source, Math.min(limit, COMPANION_SIGHT_MAX_BASE64_CHARACTERS));
  } catch {
    // A track can become unreadable between the readiness check and drawing.
    // The caller reports this as a missed frame, without interrupting audio.
    return null;
  }
}

function encodePicture(video: HTMLVideoElement, source: CompanionSightSource, limit: number): string | null {
  const { videoWidth, videoHeight } = video;
  const fit = Math.min(1, MAX_EDGE[source] / Math.max(videoWidth, videoHeight));
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) return null;
  for (const [size, quality] of STEPS) {
    canvas.width = Math.max(1, Math.round(videoWidth * fit * size));
    canvas.height = Math.max(1, Math.round(videoHeight * fit * size));
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/jpeg', quality);
    if (!url.startsWith(JPEG_PREFIX)) return null;
    if (url.length - JPEG_PREFIX.length <= limit) return url.slice(JPEG_PREFIX.length);
  }
  return null;
}

/** Whether somebody seems to speak in this piece of 16 bit sound. */
export function isLoud(pcm: Uint8Array): boolean {
  const samples = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const count = pcm.byteLength >> 1;
  let sum = 0;
  for (let index = 0; index < count; index += 1) sum += samples.getInt16(index * 2, true) ** 2;
  return count > 0 && Math.sqrt(sum / count) >= LOUD;
}
