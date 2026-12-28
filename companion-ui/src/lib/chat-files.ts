import {
  COMPANION_UPLOAD_BYTES, matchesUploadType, uploadProblem, uploadType, type CompanionUpload,
} from '../../../src/shared/contracts/companion-attachments.js';

export type DraftFile = CompanionUpload & { readonly size: number };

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

export async function prepareFile(file: File, previous: readonly DraftFile[]): Promise<DraftFile> {
  const heic = /\.hei[cf]$/iu.test(file.name) || /^image\/hei[cf]$/u.test(file.type);
  const largePhoto = file.size > COMPANION_UPLOAD_BYTES / 2 && /\.(?:jpe?g|webp|png)$/iu.test(file.name);
  let selected = file;
  if (heic || largePhoto) {
    try {
      // iOS can return the JPEG representation of a HEIC selection under its original name.
      selected = await phonePhoto(file);
    } catch { throw new Error('This phone could not open the photo. Choose a JPEG or PNG.'); }
  }
  const problem = uploadProblem([...previous, selected]);
  const mimeType = uploadType(selected.name);
  if (problem || !mimeType) throw new Error(problem ?? 'Choose another file.');
  const bytes = new Uint8Array(await selected.arrayBuffer());
  if (!matchesUploadType(bytes, mimeType)) throw new Error('This file does not match its format. Choose another file.');
  return { name: selected.name, mimeType, size: bytes.length, data: encode(bytes) };
}
