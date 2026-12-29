import { convertMedia } from './prepare-media.js';
import {
  COMPANION_UPLOAD_BYTES, COMPANION_UPLOAD_COUNT, matchesUploadType, uploadProblem, uploadType, type CompanionUpload,
} from '../../../src/shared/contracts/companion-attachments.js';

export type DraftFile = CompanionUpload & { readonly size: number };

interface Gallery {
  postMessage(options: { count: number; bytes: number; video: boolean }): Promise<{
    files?: readonly { name: string; type: string; data: string }[];
    error?: string;
  }>;
}

/** The installed app can export a full clip to fit the message before handing it to WebKit. */
export function nativePhotos(previous: readonly DraftFile[]): Promise<File[]> | undefined {
  const gallery = (window as Window & { webkit?: { messageHandlers?: { companionGallery?: Gallery } } })
    .webkit?.messageHandlers?.companionGallery;
  if (!gallery) return;
  return gallery.postMessage({
    count: COMPANION_UPLOAD_COUNT - previous.length,
    bytes: COMPANION_UPLOAD_BYTES - previous.reduce((used, file) => used + file.size, 0),
    video: !previous.some(file => file.mimeType.startsWith('video/')),
  }).then(reply => {
    if (reply.error) throw new Error(reply.error);
    return (reply.files ?? []).map(({ name, type, data }) => {
      const bytes = atob(data);
      const buffer = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) buffer[i] = bytes.charCodeAt(i);
      return new File([buffer], name, { type });
    });
  });
}

// Photos can export a temporary file, a timestamp with colons, or no name at all.
// Recover only recognized media. The server still verifies the normalized name and all bytes.
async function pickedMedia(file: File, gallery: boolean): Promise<{ name: string; type?: string; tryConversion?: boolean }> {
  const name = file.name;
  const declared = uploadType(name);
  const mediaHint = /^(?:image|video)\//iu.test(file.type);
  if (declared && !/^(?:image|video)\//u.test(declared)) return { name };
  if (!gallery && !mediaHint && !declared && file.type && file.type !== 'application/octet-stream') return { name };
  // Do not relabel a program or allow paths through the document picker.
  if (/[\\/]/u.test(name) || /\.(?:exe|dll|bat|com|cmd|js|mjs|sh|ps1|app|apk|ipa|msi|scr|html?|svg|zip|docm|xlsm|pptm)\s*$/iu.test(name)) return { name };
  const probe = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
  const prefix = String.fromCharCode(...probe.subarray(0, 4));
  if (/^(?:MZ|\x7fELF|#!|PK\x03\x04)/u.test(prefix)) throw new Error('Choose a photo, video or supported document.');
  const brand = String.fromCharCode(...probe.subarray(8, 12));
  const type = (['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'video/webm'] as const)
    .find(candidate => matchesUploadType(probe, candidate))
    ?? (matchesUploadType(probe, 'video/mp4') && !/^(?:M4A |M4B |heix|hevc|hevx|msf1|avis)$/u.test(brand)
      ? brand === 'qt  ' ? 'video/quicktime' : 'video/mp4' : undefined);
  if (!type) return { name, tryConversion: true };
  if (type === declared) return { name, type };
  const suffix = type === 'video/quicktime' ? 'mov' : type === 'image/jpeg' ? 'jpg' : type.split('/')[1]!;
  return { name: (type.startsWith('video/') ? 'Video.' : 'Photo.') + suffix, type };
}

/** Let the phone decode HEIC and scale oversized camera photos before they reach the socket. */
async function phonePhoto(file: File): Promise<File> {
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Cannot convert photo');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const jpeg = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.91));
    if (!jpeg) throw new Error('Cannot export photo');
    return new File([jpeg], file.name.replace(/\.[^.]+$/u, '') + '.jpg', { type: 'image/jpeg' });
  } finally { bitmap.close(); }
}

function encode(bytes: Uint8Array): string {
  const parts: string[] = [];
  // Every non-final chunk ends on an exact three-byte boundary.
  const chunk = 3 * 8192;
  for (let at = 0; at < bytes.length; at += chunk) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(at, at + chunk))));
  }
  return parts.join('');
}

export async function prepareFile(
  file: File, previous: readonly DraftFile[], gallery = false, signal?: AbortSignal,
): Promise<DraftFile> {
  if (!file.size) throw new Error('This file is empty.');
  const media = await pickedMedia(file, gallery);
  let name = media.name;
  let selected = file;
  const remaining = COMPANION_UPLOAD_BYTES - previous.reduce((used, entry) => used + entry.size, 0);
  if (media.type || media.tryConversion) {
    // The picker supplies a hint, not a list of eligible source codecs.
    const hint = media.type ?? file.type;
    const kind = hint.startsWith('image/') ? 'image' : hint.startsWith('video/') ? 'video' : 'auto';
    if (kind === 'video' && previous.some(item => item.mimeType.startsWith('video/'))) {
      throw new Error('Send one video per message.');
    }
    const budget = Math.min(remaining, kind === 'image' ? COMPANION_UPLOAD_BYTES / 2 : COMPANION_UPLOAD_BYTES);
    if (media.tryConversion || file.size > budget) {
      const local = kind === 'image' ? await phonePhoto(file).catch(() => null) : null;
      selected = local && local.size <= budget ? local : await convertMedia(file, budget, kind, signal);
      name = uploadType(selected.name) ? selected.name : 'Photo.jpg';
    }
  }
  const mimeType = uploadType(name);
  if (!mimeType) throw new Error('Choose a photo, video or supported document.');
  const problem = uploadProblem([...previous, { name, size: selected.size }]);
  if (problem) throw new Error(problem);
  const bytes = new Uint8Array(await selected.arrayBuffer());
  if (!matchesUploadType(bytes, mimeType)) throw new Error('This file does not match its format. Choose another file.');
  return { name, mimeType, size: bytes.length, data: encode(bytes) };
}
