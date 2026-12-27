import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveRoom, type LiveRoomState } from './live-room.js';

const figure = { x: 0, z: 0, floor: 0, knees: 0.5, hips: 0.9, shoulders: 1.3, eyes: 1.5, crown: 1.6, halfWidth: 0.25 };

function camera() {
  const track = Object.assign(new EventTarget(), { stop: vi.fn(), readyState: 'live' });
  return { track, stream: { getTracks: () => [track], getVideoTracks: () => [track] } };
}

function phone() {
  const { track, stream } = camera();
  const getUserMedia = vi.fn(async () => stream);
  const requestPermission = vi.fn(async () => 'granted');
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('DeviceOrientationEvent', { requestPermission });
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const frame = document.createElement('div');
  const canvas = document.createElement('canvas');
  Object.defineProperties(canvas, { clientWidth: { value: 390 }, clientHeight: { value: 844 } });
  frame.append(canvas);
  const changed = vi.fn<(next: LiveRoomState) => void>();
  const room = new LiveRoom(canvas, changed);
  const state = () => changed.mock.lastCall?.[0];
  return { room, state, canvas, frame, stream, track, getUserMedia, requestPermission, play };
}

function tilt(beta: number | null) {
  window.dispatchEvent(Object.assign(new Event('deviceorientation'), { alpha: 0, beta, gamma: 0 }));
}

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Live AR on a phone', () => {
  it('reuses the rear lens, releases it before a selfie and removes tracking and drag listeners on switches', async () => {
    const { room, canvas, state, getUserMedia, frame, track } = phone();
    await room.open(figure);
    const follow = vi.spyOn(room.view!, 'follow');
    await room.toggleTracking();
    await room.switchTo('photo');
    tilt(75);
    expect(follow).not.toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(state()?.tracking).toBeUndefined();
    expect(canvas.hasAttribute('data-photo-frame')).toBe(true);
    const rear = room.view!.photo!;
    const move = vi.spyOn(rear, 'move');
    const front = camera();
    getUserMedia.mockImplementationOnce(async () => {
      expect(track.stop).toHaveBeenCalledOnce();
      expect(frame.querySelector('video')).toBeNull();
      return front.stream;
    });
    await room.switchTo('selfie');
    expect(getUserMedia).toHaveBeenLastCalledWith(expect.objectContaining({
      audio: false, video: expect.objectContaining({ facingMode: { ideal: 'user' } }),
    }));
    expect(frame.querySelector<HTMLVideoElement>('video[data-selfie]')?.srcObject).toBe(front.stream);
    expect(state()?.swapSides).toBeTypeOf('function');
    canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }));
    expect(move).not.toHaveBeenCalled();
    await room.switchTo('scene');
    expect(front.track.stop).toHaveBeenCalledOnce();
    expect(state()?.swapSides).toBeUndefined();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(frame.querySelector('video')).toBeNull();
    room.close();
    expect(canvas.hasAttribute('data-photo-frame')).toBe(false);
  });

  it('allows a photo of the stage without any camera device or permission', async () => {
    const { canvas } = phone();
    vi.stubGlobal('navigator', {});
    const changed = vi.fn<(next: LiveRoomState) => void>();
    const room = new LiveRoom(canvas, changed);
    expect(changed).toHaveBeenCalledWith({ phase: 'ready', cameraAvailable: false });
    await room.open(figure, 'scene');
    expect(changed.mock.lastCall?.[0]).toMatchObject({
      phase: 'active', mode: 'scene', cameraAvailable: false, photos: { take: expect.any(Function) },
    });
  });

  it('keeps the gallery on a failed flip and refuses a rear lens presented as the front camera', async () => {
    const { room, frame, state, getUserMedia } = phone();
    await room.open(figure, 'photo');
    const shots = state()!.photos!.shots;
    const wrong = camera();
    Object.assign(wrong.track, { getSettings: () => ({ facingMode: 'environment' }) });
    getUserMedia.mockResolvedValueOnce(wrong.stream);
    await room.switchTo('selfie');
    expect(wrong.track.stop).toHaveBeenCalledOnce();
    expect(frame.querySelector('video')).toBeNull();
    expect(state()).toMatchObject({ phase: 'active', mode: 'scene', problem: expect.stringMatching(/front camera/u) });
    expect(state()?.photos?.shots).toBe(shots);
  });

  it('ignores double taps and stops a late selfie grant after closing mid-switch', async () => {
    const { room, frame, state, getUserMedia } = phone();
    await room.open(figure, 'scene');
    const late = camera();
    let answer!: (value: typeof late.stream) => void;
    getUserMedia.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    const pending = room.switchTo('selfie');
    expect(state()).toMatchObject({ switching: true, mode: 'selfie' });
    expect(state()?.photos).toBeUndefined();
    await room.switchTo('live');
    expect(getUserMedia).toHaveBeenCalledOnce();
    room.close();
    answer(late.stream);
    await pending;
    expect(late.track.stop).toHaveBeenCalledOnce();
    expect(state()?.phase).toBe('ready');
    expect(frame.querySelector('video')).toBeNull();
  });

  it('requests only rear video at a press and keeps it in a local inline preview under the canvas', async () => {
    const { room, state, frame, stream, getUserMedia, requestPermission } = phone();
    const send = vi.fn();
    vi.stubGlobal('fetch', send);
    expect(state()?.phase).toBe('ready');
    expect(getUserMedia).not.toHaveBeenCalled();
    await room.open(figure);
    expect(getUserMedia).toHaveBeenCalledWith(expect.objectContaining({
      audio: false, video: expect.objectContaining({ facingMode: { ideal: 'environment' } }),
    }));
    const video = frame.querySelector('video')!;
    expect(video.nextElementSibling).toBe(frame.querySelector('canvas'));
    expect(video.srcObject).toBe(stream);
    expect(video.playsInline && video.muted).toBe(true);
    expect(state()).toMatchObject({ phase: 'active', tracking: 'off' });
    expect(requestPermission).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('releases a late grant without disturbing a newer session', async () => {
    const { room, state, frame, getUserMedia, stream } = phone();
    const late = camera();
    let answer!: (value: typeof stream) => void;
    getUserMedia.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
    const waiting = room.open(figure);
    expect(state()?.phase).toBe('opening');
    await room.open(figure);
    expect(getUserMedia).toHaveBeenCalledOnce();
    room.close();
    await room.open(figure);
    answer(late.stream);
    await waiting;
    expect(late.track.stop).toHaveBeenCalledOnce();
    expect(frame.querySelectorAll('video')).toHaveLength(1);
    expect(frame.querySelector('video')?.srcObject).toBe(stream);
    expect(state()?.phase).toBe('active');
  });

  it('allows retry after permission denial and releases the camera when playback fails', async () => {
    const { room, state, getUserMedia, play, track, frame } = phone();
    getUserMedia.mockRejectedValueOnce(new DOMException('Permission denied', 'NotAllowedError'));
    await room.open(figure);
    expect(state()?.problem).toMatch(/allow camera/i);
    play.mockRejectedValueOnce(new Error('Playback failed'));
    await room.open(figure);
    expect(state()?.phase).toBe('ready');
    expect(track.stop).toHaveBeenCalledOnce();
    expect(frame.querySelector('video')).toBeNull();
    expect(room.busy).toBe(false);
  });

  it.each(['ended', 'error', 'pagehide', 'hidden'])('turns off video and motion on %s', async cause => {
    const { room, frame, track, state } = phone();
    await room.open(figure);
    const video = frame.querySelector('video')!;
    const follow = vi.spyOn(room.view!, 'follow');
    await room.toggleTracking();
    if (cause === 'ended') track.dispatchEvent(new Event('ended'));
    if (cause === 'error') video.dispatchEvent(new Event('error'));
    if (cause === 'pagehide') window.dispatchEvent(new Event('pagehide'));
    if (cause === 'hidden') {
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
      document.dispatchEvent(new Event('visibilitychange'));
    }
    tilt(75);
    expect(follow).not.toHaveBeenCalled();
    expect(state()?.phase).toBe('ready');
    expect(room.view).toBeNull();
    expect(video.srcObject).toBeNull();
    expect(frame.querySelector('video')).toBeNull();
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it('tracks only after permission and a valid sample, then restores the manual view', async () => {
    vi.useFakeTimers();
    const { room, state, requestPermission } = phone();
    await room.open(figure);
    const view = room.view!;
    const initial = view.camera.quaternion.clone();
    await room.toggleTracking();
    expect(requestPermission).toHaveBeenCalledOnce();
    tilt(null);
    expect(state()?.tracking).toBe('waiting');
    tilt(75);
    tilt(60);
    view.advance(0, false);
    vi.advanceTimersByTime(5000);
    expect(state()?.tracking).toBe('on');
    expect(view.camera.quaternion.angleTo(initial)).toBeCloseTo(Math.PI / 12);
    await room.toggleTracking();
    expect(state()?.tracking).toBe('off');
    expect(view.camera.quaternion.angleTo(initial)).toBeCloseTo(0);
  });

  it('ignores a motion grant after closing the preview while the prompt was open', async () => {
    vi.useFakeTimers();
    const { room, state, requestPermission } = phone();
    await room.open(figure);
    const follow = vi.spyOn(room.view!, 'follow');
    let grant!: (answer: string) => void;
    requestPermission.mockReturnValueOnce(new Promise(resolve => { grant = resolve; }));
    const pending = room.toggleTracking();
    expect(state()?.tracking).toBe('waiting');
    room.close();
    grant('granted');
    await pending;
    tilt(70);
    vi.advanceTimersByTime(5000);
    expect(follow).not.toHaveBeenCalled();
    expect(state()?.phase).toBe('ready');
  });

  it('keeps the camera and manual controls available after denied or missing motion data', async () => {
    vi.useFakeTimers();
    const { room, state, requestPermission, track } = phone();
    await room.open(figure);
    const view = room.view;
    requestPermission.mockResolvedValueOnce('denied');
    await room.toggleTracking();
    expect(state()).toMatchObject({ phase: 'active', tracking: 'off', problem: expect.any(String) });
    await room.toggleTracking();
    vi.advanceTimersByTime(5000);
    tilt(72);
    expect(state()).toMatchObject({ phase: 'active', tracking: 'off', problem: expect.any(String) });
    expect(room.view).toBe(view);
    expect(track.stop).not.toHaveBeenCalled();
  });
});
