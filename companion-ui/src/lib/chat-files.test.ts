import { File } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareFile } from './chat-files.js';
import { COMPANION_UPLOAD_BYTES } from '../../../src/shared/contracts/companion-attachments.js';

const movie = Buffer.from('00000014667479707174202000000000717420200000000866726565', 'hex');
const picked = (name: string, type = '', data = movie) => new File([data], name, { type }) as unknown as globalThis.File;

describe('Photos exports', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it.each(['', 'asset.tmp', 'IMG_2012', 'December 1 8:35 PM.MOV', 'Video\u200e.MOV', 'x'.repeat(185) + '.mov'])(
    'recovers a movie named %j from its bytes', async name => {
      const result = await prepareFile(picked(name), [], true);
      expect(result).toEqual({ name: 'Video.mov', mimeType: 'video/quicktime', data: movie.toString('base64'), size: movie.length });
    });
  it('recognizes a gallery JPEG delivered under its HEIC name', async () => {
    await expect(prepareFile(picked('IMG.HEIC', 'image/heic', Buffer.from('ffd8ffe0', 'hex')), [], true))
      .resolves.toMatchObject({ name: 'Photo.jpg', mimeType: 'image/jpeg' });
  });
  it.each(['../clip.mov', 'fake.exe', 'script.js', 'drawing.svg', 'spreadsheet.xlsm'])('rejects %s even in Photos', async name => {
    await expect(prepareFile(picked(name, 'video/mp4'), [], true)).rejects.toThrow();
  });
  it('does not upload executables or misrepresent a document as media', async () => {
    const post = vi.fn();
    vi.stubGlobal('fetch', post);
    await expect(prepareFile(picked('file.tmp', 'application/pdf'), [])).rejects.toThrow(/document/u);
    await expect(prepareFile(picked('clip.mov', 'video/quicktime', Buffer.from('MZ')), [], true)).rejects.toThrow(/document/u);
    expect(post).not.toHaveBeenCalled();
  });
  it('splits an oversized selection into aligned uploads and uses only the checked result', async () => {
    const large = Buffer.alloc(COMPANION_UPLOAD_BYTES + 17);
    movie.copy(large);
    vi.stubGlobal('File', File);
    const calls: string[] = [];
    const ids = new Set();
    const output = Buffer.from(movie);
    output.write('isom', 8);
    vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
      expect(url).toBe('/companion-ui/prepare-media');
      const headers = new Headers(options.headers);
      expect(headers.get('x-psfn-bytes')).toBe(String(COMPANION_UPLOAD_BYTES));
      ids.add(headers.get('x-psfn-upload'));
      calls.push(headers.get('content-range')!);
      const body = options.body as Blob;
      expect(body.size).toBeLessThanOrEqual(8 * 1024 ** 2);
      if (calls.length === 1) throw new Error('Lost first acknowledgement');
      if (body.size > 17) return new Response(null, { status: 204 });
      return new Response(output, { headers: { 'content-type': 'video/mp4', 'content-length': String(output.length) } });
    });
    const ready = await prepareFile(picked('asset', 'video/quicktime', large), [], true);
    expect(ready).toEqual({ name: 'Video.mp4', size: output.length, mimeType: 'video/mp4', data: output.toString('base64') });
    expect(calls).toEqual(['bytes 0-8388607/16777233', 'bytes 0-8388607/16777233',
      'bytes 8388608-16777215/16777233', 'bytes 16777216-16777232/16777233']);
    expect(ids.size).toBe(1);
    expect([...ids][0]).toMatch(/^[a-f0-9]{32}$/u);
  });
  it('requests conversion for a new library encoding and refuses incomplete output', async () => {
    const post = vi.fn(async () => new Response(movie, {
      headers: { 'content-type': 'video/mp4', 'content-length': String(movie.length + 1) },
    }));
    vi.stubGlobal('fetch', post);
    await expect(prepareFile(picked('export.unknown', 'video/unknown', Buffer.from('other')), [], true)).rejects.toThrow(/full file/u);
    expect(post).toHaveBeenCalledOnce();
  });
});
