import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoomPhotos } from './room-photos.js';

function setup() {
  const video = document.createElement('video');
  const avatar = document.createElement('canvas');
  Object.defineProperties(video, { readyState: { value: 4, configurable: true }, videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
  Object.defineProperties(avatar, { clientWidth: { value: 360 }, clientHeight: { value: 720 } });
  avatar.width = 720;
  avatar.height = 1440;
  const drawImage = vi.fn();
  const context = { drawImage, save: vi.fn(), translate: vi.fn(), scale: vi.fn(), restore: vi.fn() };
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
  return { video, avatar, context, drawImage, encode, urls, share, canShare, session, changed, photos, finish, shoot };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('local Live AR photos', () => {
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
    const { video, avatar, drawImage, encode, share, photos, finish } = setup();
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
    expect(share).toHaveBeenCalledExactlyOnceWith({ files: [photos.controls.selected!.file] });
  });

  it('offers each new shot at once and keeps cancelled photos available for retry', async () => {
    const { photos, shoot, share, urls, session } = setup();
    share.mockRejectedValueOnce(new DOMException('Canceled', 'AbortError'));
    const first = await shoot();
    expect(photos.controls.problem).toBeUndefined();
    const second = await shoot();
    expect(share.mock.calls).toEqual([[{ files: [first.file] }], [{ files: [second.file] }]]);
    share.mockClear();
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
    const { canShare, photos, share, shoot } = setup();
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    canShare.mockReturnValueOnce(false);
    const first = await shoot();
    expect(photos.controls.share).toBeUndefined();
    expect(photos.controls.selected?.href).toBe(first.href);
    expect(download.mock.instances[0]).toMatchObject({ href: first.href, download: first.file.name });
    share.mockRejectedValueOnce(new DOMException('Activation expired', 'NotAllowedError'));
    const second = await shoot();
    expect(photos.controls.problem).toMatch(/try again/i);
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

  it('rolls over completed handoffs without losing cancelled shots or blocking the next photo', async () => {
    const { photos, shoot, share, urls } = setup();
    share.mockRejectedValueOnce(new DOMException('Canceled', 'AbortError'));
    const cancelled = await shoot();
    const sent = await shoot();
    for (let i = 0; i < 7; i++) await shoot();
    expect(photos.controls.shots).toHaveLength(8);
    expect(photos.controls.shots).toContain(cancelled);
    expect(urls.revokeObjectURL).toHaveBeenCalledExactlyOnceWith(sent.href);
  });

  it('bounds memory without silently removing unsaved photos', async () => {
    const { photos, shoot, urls, encode, share } = setup();
    share.mockRejectedValue(new DOMException('Canceled', 'AbortError'));
    for (let i = 0; i < 8; i++) await shoot();
    photos.controls.take();
    photos.afterDraw();
    expect(photos.controls.problem).toMatch(/remove a photo/i);
    expect(encode).toHaveBeenCalledTimes(8);
    expect(urls.revokeObjectURL).not.toHaveBeenCalled();
    photos.controls.remove();
    await shoot();
    expect(photos.controls.shots).toHaveLength(8);
    expect(encode).toHaveBeenCalledTimes(9);
  });
});
