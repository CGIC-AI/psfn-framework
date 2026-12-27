import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoomPhotos } from './room-photos.js';

function setup() {
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const video = document.createElement('video');
  const avatar = document.createElement('canvas');
  Object.defineProperties(video, { readyState: { value: 4, configurable: true }, videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
  Object.defineProperties(avatar, { clientWidth: { value: 360 }, clientHeight: { value: 720 } });
  avatar.width = 720;
  avatar.height = 1440;
  const drawImage = vi.fn();
  const context = { drawImage, clearRect: vi.fn(), save: vi.fn(), translate: vi.fn(), scale: vi.fn(), restore: vi.fn() };
  const getContext = () => context;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(getContext as unknown as HTMLCanvasElement['getContext']);
  const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(() => {});
  let number = 0;
  const urls = { createObjectURL: vi.fn(() => 'blob:' + ++number), revokeObjectURL: vi.fn() };
  vi.stubGlobal('URL', urls);
  const share = vi.fn(async (_data: ShareData) => {});
  const canShare = vi.fn(() => true);
  vi.stubGlobal('navigator', { share, canShare });
  const session = new AbortController();
  const changed = vi.fn();
  const photos = new RoomPhotos(video, avatar, session.signal, changed);
  const finish = async (result: Blob | null = new Blob(['picture'], { type: 'image/jpeg' })) => {
    encode.mock.lastCall![0](result);
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  const shoot = async () => {
    photos.controls.take();
    photos.afterDraw();
    await finish();
    return photos.controls.selected!;
  };
  return { download, video, avatar, context, drawImage, encode, urls, share, canShare, session, changed, photos, finish, shoot };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('local camera photos', () => {
  it('mirrors only the camera in selfies and saves just the rendered canvas for a scene', async () => {
    const { video, avatar, context, drawImage, photos, shoot } = setup();
    video.toggleAttribute('data-selfie', true);
    const selfie = await shoot();
    expect(context.save).toHaveBeenCalledBefore(context.translate);
    expect(context.translate).toHaveBeenCalledWith(720, 0);
    expect(context.scale).toHaveBeenCalledWith(-1, 1);
    expect(context.scale).toHaveBeenCalledBefore(drawImage);
    expect(drawImage.mock.calls).toEqual([[video, 690, 0, 540, 1080, 0, 0, 720, 1440], [avatar, 0, 0, 720, 1440]]);
    expect(context.restore.mock.invocationCallOrder[0]).toBeGreaterThan(drawImage.mock.invocationCallOrder[0]!);
    expect(context.restore.mock.invocationCallOrder[0]).toBeLessThan(drawImage.mock.invocationCallOrder[1]!);
    photos.setSource(null);
    drawImage.mockClear();
    const scene = await shoot();
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(avatar, 0, 0, 720, 1440);
    expect(context.scale).toHaveBeenCalledOnce();
    expect(photos.controls.shots).toEqual([scene, selfie]);
  });

  it('copies one freshly rendered frame with the visible camera crop and no other layers', async () => {
    const { video, avatar, drawImage, encode, share, download, photos, finish } = setup();
    photos.afterDraw();
    photos.controls.take();
    photos.controls.take();
    expect(drawImage).not.toHaveBeenCalled();
    photos.afterDraw();
    photos.afterDraw();
    expect(drawImage.mock.calls).toEqual([
      [video, 690, 0, 540, 1080, 0, 0, 720, 1440],
      [avatar, 0, 0, 720, 1440],
    ]);
    expect(encode).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 'image/jpeg', expect.any(Number));
    expect(photos.controls.busy).toBe(true);
    await finish();
    expect(photos.controls.busy).toBe(false);
    expect(photos.controls.selected?.file).toMatchObject({ name: expect.stringMatching(/\.jpg$/u), type: 'image/jpeg', size: 7 });
    expect(share).not.toHaveBeenCalled();
    expect(download.mock.instances[0]).toMatchObject({ download: photos.controls.selected!.file.name, href: 'blob:1' });
  });

  it('downloads each new shot, leaving the system share sheet for an explicit tap', async () => {
    const { photos, shoot, share, download, urls, session } = setup();
    const first = await shoot();
    const second = await shoot();
    expect(download).toHaveBeenCalledTimes(2);
    expect(share).not.toHaveBeenCalled();
    expect(photos.controls.selected).toBe(second);
    photos.controls.select(first);
    share.mockRejectedValueOnce(new DOMException('Canceled', 'AbortError'));
    await photos.controls.share!();
    expect(share).toHaveBeenCalledExactlyOnceWith({ files: [first.file] });
    expect(photos.controls.selected).toBe(first);
    expect(photos.controls.problem).toBeUndefined();
    expect(urls.revokeObjectURL).not.toHaveBeenCalled();
    await photos.controls.share!();
    expect(share).toHaveBeenCalledTimes(2);
    photos.controls.remove();
    expect(urls.revokeObjectURL).toHaveBeenCalledExactlyOnceWith(first.href);
    expect(photos.controls.selected).toBe(second);
    session.abort();
    expect(urls.revokeObjectURL).toHaveBeenLastCalledWith(second.href);
    expect(photos.controls.shots).toEqual([]);
  });

  it('keeps downloads available if the browser cannot share files or the system sheet fails', async () => {
    const { canShare, photos, share, shoot, download } = setup();
    canShare.mockReturnValueOnce(false);
    const first = await shoot();
    expect(photos.controls.share).toBeUndefined();
    expect(photos.controls.selected?.href).toBe(first.href);
    expect(download.mock.instances[0]).toMatchObject({ href: first.href, download: first.file.name });
    const second = await shoot();
    expect(share).not.toHaveBeenCalled();
    share.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
    await photos.controls.share!();
    expect(photos.controls.share).toBeUndefined();
    expect(photos.controls.selected).toBe(second);
    expect(photos.controls.problem).toMatch(/download/i);
  });

  it('allows retry after missing camera pixels or failed encoding without losing the earlier photo', async () => {
    const { photos, shoot, video, encode, finish } = setup();
    const shot = await shoot();
    photos.controls.take();
    photos.afterDraw();
    await finish(null);
    expect(photos.controls.problem).toMatch(/try again/i);
    expect(photos.controls.selected).toBe(shot);
    Object.defineProperty(video, 'readyState', { value: 0 });
    photos.controls.take();
    photos.afterDraw();
    await Promise.resolve();
    expect(encode).toHaveBeenCalledTimes(2);
    expect(photos.controls.selected).toBe(shot);
    expect(photos.controls.busy).toBe(false);
    Object.defineProperty(video, 'readyState', { value: 4 });
    await shoot();
    expect(photos.controls.problem).toBeUndefined();
    expect(photos.controls.shots).toHaveLength(2);
  });

  it('releases the drawing surface and unlocks the shutter after a synchronous encoding error', async () => {
    const { encode, photos, shoot } = setup();
    encode.mockImplementationOnce(() => { throw new Error('Encoding unavailable'); });
    photos.controls.take();
    photos.afterDraw();
    await vi.waitFor(() => { expect(photos.controls.busy).toBe(false); });
    expect(encode.mock.instances[0]).toMatchObject({ width: 0, height: 0 });
    expect(await shoot()).toBeDefined();
  });

  it('never publishes a late photo after closing the room', async () => {
    const { photos, session, urls, finish, changed } = setup();
    const old = photos.controls;
    old.take();
    photos.afterDraw();
    session.abort();
    changed.mockClear();
    await finish();
    old.take();
    expect(changed).not.toHaveBeenCalled();
    expect(urls.createObjectURL).not.toHaveBeenCalled();
  });

  it('rolls over the last eight downloads without blocking the next shutter press', async () => {
    const { photos, shoot, share, urls, download } = setup();
    const first = await shoot();
    for (let i = 0; i < 8; i++) await shoot();
    expect(photos.controls.shots).toHaveLength(8);
    expect(share).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledTimes(9);
    expect(urls.revokeObjectURL).toHaveBeenCalledExactlyOnceWith(first.href);
  });
});

function installed() {
  const postMessage = vi.fn(async (_body: unknown): Promise<{ ok: boolean; error?: string }> => ({ ok: true }));
  vi.stubGlobal('webkit', { messageHandlers: { companion: { postMessage } } });
  const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,QUJD');
  return { ...setup(), encode, postMessage };
}

describe('installed camera', () => {
  it('pins the matching camera frame and sends transparent pixels only, without a save sheet or gallery limit', async () => {
    const { photos, postMessage, encode, download, share, urls, drawImage, avatar } = installed();
    photos.setSource(null);
    for (let frame = 0; frame < 10; frame++) {
      photos.controls.take();
      photos.afterDraw(frame);
      await vi.waitFor(() => expect(photos.controls.busy).toBe(false));
      expect(photos.controls.saved).toBe('Photo saved');
      expect(postMessage.mock.calls.slice(-2)).toEqual([[{ type: 'photo.pin', frame }], [{ type: 'photo', frame, data: 'QUJD' }]]);
    }
    expect(postMessage.mock.invocationCallOrder[0]).toBeLessThan(encode.mock.invocationCallOrder[0]!);
    expect(encode).toHaveBeenCalledWith('image/png', expect.any(Number));
    expect(drawImage).toHaveBeenCalledWith(avatar, 0, 0, 720, 1440);
    expect(download).not.toHaveBeenCalled();
    expect(share).not.toHaveBeenCalled();
    expect(urls.createObjectURL).not.toHaveBeenCalled();
    expect(photos.controls.shots).toHaveLength(0);
  });

  it('saves a composed selfie directly and reflects pending Photos access honestly', async () => {
    const { video, photos, encode, postMessage, context } = installed();
    video.toggleAttribute('data-selfie', true);
    postMessage.mockResolvedValueOnce({ ok: false, error: 'photosDenied' });
    photos.controls.take();
    photos.afterDraw();
    await vi.waitFor(() => expect(photos.controls.busy).toBe(false));
    expect(context.scale).toHaveBeenCalledWith(-1, 1);
    expect(encode).toHaveBeenLastCalledWith('image/jpeg', expect.any(Number));
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'photo', data: 'QUJD' });
    expect(photos.controls.saved).toBeUndefined();
    expect(photos.controls.problem).toMatch(/Photos access/u);
  });

  it('retries a stale pinned frame automatically with the next tracked drawing', async () => {
    const { photos, postMessage } = installed();
    photos.setSource(null);
    postMessage.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, error: 'staleFrame' });
    photos.controls.take();
    photos.afterDraw(40);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(photos.controls.busy).toBe(true);
    photos.afterDraw(41);
    await vi.waitFor(() => expect(photos.controls.saved).toBe('Photo saved'));
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'photo', frame: 41, data: 'QUJD' });
  });

  it('bounds in-flight frames, maintains aspect, and saves recording on exit', async () => {
    const { photos, postMessage, session } = installed();
    photos.setSource(null);
    await photos.controls.toggleRecording!();
    expect(photos.controls.recording).toBe(true);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'video.start', width: 720, height: 1440 });
    let release!: () => void;
    postMessage.mockReturnValueOnce(new Promise(resolve => { release = () => resolve({ ok: true }); }));
    const now = vi.spyOn(performance, 'now').mockReturnValue(20);
    photos.afterDraw(9);
    now.mockReturnValue(120);
    photos.afterDraw(10);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'video.frame', data: 'QUJD', frame: 9 });
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    photos.afterDraw(11);
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'video.frame', data: 'QUJD', frame: 11 });
    session.abort();
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'video.stop' });
    expect(photos.controls.recording).toBe(false);
  });

  it('finishes a scene video on stop even if the page closes immediately afterward', async () => {
    const { photos, postMessage, session } = installed();
    photos.setSource(null);
    await photos.controls.toggleRecording!();
    photos.afterDraw();
    expect(postMessage).toHaveBeenLastCalledWith({ type: 'video.frame', data: 'QUJD' });
    const stopped = photos.controls.toggleRecording!();
    session.abort();
    await stopped;
    expect(postMessage.mock.calls.slice(2)).toEqual([[{ type: 'video.stop' }]]);
    expect(photos.controls.saved).toBe('Video saved');
  });
});
