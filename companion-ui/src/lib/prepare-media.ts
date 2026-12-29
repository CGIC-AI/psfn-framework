/** A private converter on the signed-in Companion origin. Never send a name, URL or chat text. */
const CHUNK = 8 * 1024 * 1024;
const MAX_SOURCE = 2 * 1024 ** 3;

export async function convertMedia(
  file: File, bytes: number, kind: 'video' | 'image' | 'auto', signal?: AbortSignal,
): Promise<File> {
  if (file.size > MAX_SOURCE) throw new Error('This file is larger than the 2 GiB upload limit.');
  if (bytes <= 0) throw new Error('This message is full. Send the other attachments first.');
  const url = '/companion-ui/prepare-media';
  const id = crypto.randomUUID().replaceAll('-', '');
  for (let start = 0; start < file.size; start += CHUNK) {
    const end = Math.min(start + CHUNK, file.size);
    const headers = new Headers({
      'Content-Type': 'application/octet-stream',
      'X-PSFN-Media': kind,
      'X-PSFN-Bytes': String(bytes),
    });
    if (file.size > CHUNK) {
      headers.set('X-PSFN-Upload', id);
      headers.set('Content-Range', 'bytes ' + start + '-' + (end - 1) + '/' + file.size);
    }
    const post = () => fetch(url, {
      method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      headers, body: file.slice(start, end), signal: signal ?? null,
    });
    let reply: Response;
    try { reply = await post(); }
    catch {
      if (signal?.aborted || end === file.size) throw new Error('The upload was interrupted. Try again.');
      // Resending an acknowledged non-final range is safe. Never repeat a finished conversion.
      reply = await post();
    }
    if (reply.status === 401 || reply.status === 403) throw new Error('Sign in again to finish the upload.');
    if (reply.status === 429) throw new Error('Another video is being prepared. Try again in a moment.');
    if (reply.status === 413) throw new Error('The full selection still exceeds the message limit after compression.');
    if (end < file.size && reply.status === 204) continue;
    const type = reply.headers.get('content-type');
    if (end !== file.size || reply.status !== 200 || (type !== 'video/mp4' && type !== 'image/jpeg')) break;
    const length = Number(reply.headers.get('content-length'));
    if (!Number.isSafeInteger(length) || length < 1 || length > bytes) break;
    const data = new Uint8Array(await reply.arrayBuffer());
    if (data.byteLength !== length) break;
    return new File([data], type === 'video/mp4' ? 'Video.mp4' : 'Photo.jpg', { type });
  }
  throw new Error('Could not prepare the full file. Try again.');
}
