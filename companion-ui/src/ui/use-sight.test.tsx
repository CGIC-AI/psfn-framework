import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SightButton, SightTiles } from './sight-view.js';
import { useSight } from './use-sight.js';

function stream() {
  const track = Object.assign(new EventTarget(), { stop: vi.fn() });
  return { track, media: { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream };
}

const getUserMedia = vi.fn();
const getDisplayMedia = vi.fn();
let touch = false;

beforeEach(() => {
  touch = false;
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { mediaDevices: { getUserMedia, getDisplayMedia } }));
  vi.stubGlobal('matchMedia', () => ({ matches: touch }));
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  getUserMedia.mockReset();
  getDisplayMedia.mockReset();
});

const refused = () => new DOMException('no', 'NotAllowedError');

describe('what the person lets her see', () => {
  it('offers only the outward camera on glasses and cancels a pending permission request', async () => {
    const camera = stream();
    let grant!: (stream: MediaStream) => void;
    getUserMedia.mockReturnValue(new Promise<MediaStream>(resolve => { grant = resolve; }));
    const { result } = renderHook(() => useSight(true, vi.fn(), true));
    expect(result.current.choices).toEqual(['camera']);
    expect(result.current.canFlip).toBe(false);
    act(() => { result.current.toggle('camera'); });
    expect(result.current.requesting).toBe(true);
    expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({ video: true });
    act(() => { result.current.stop(); });
    await act(async () => { grant(camera.media); });
    expect(camera.track.stop).toHaveBeenCalledOnce();
    expect(result.current.requesting).toBe(false);
    expect(result.current.feeds).toEqual({});
  });

  it.each(['NotFoundError', 'NotAllowedError', 'NotReadableError', 'OverconstrainedError'])(
    'keeps messages available when glasses capture fails with %s', async name => {
      getUserMedia.mockRejectedValue(new DOMException('unavailable', name));
      const { result } = renderHook(() => useSight(true, vi.fn(), true));
      await act(async () => { result.current.toggle('camera'); });
      expect(result.current.problem).toMatch(/Message/u);
      expect(result.current.requesting).toBe(false);
      expect(result.current.feeds).toEqual({});
      expect(getUserMedia).toHaveBeenCalledOnce();
    },
  );

  it('goes on at a press, stays in sight, and ends at a press', async () => {
    const camera = stream();
    getUserMedia.mockResolvedValue(camera.media);
    const onStopped = vi.fn();
    function Page() {
      const sight = useSight(true, onStopped);
      return <><SightButton sight={sight} disabled={false} /><SightTiles sight={sight} label="Canopy" /></>;
    }
    render(<Page />);
    expect(getUserMedia).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Show her something' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Use the camera' })); });
    expect(screen.getByText('Waiting for picture…')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Turn the camera off' }));
    expect(camera.track.stop).toHaveBeenCalled();
    expect(screen.queryByText('Waiting for picture…')).toBeNull();
    expect(onStopped).toHaveBeenCalledOnce();
  });

  it('retries a missed still, refreshes it for a new utterance and clears stale frames', async () => {
    const camera = stream();
    getUserMedia.mockResolvedValue(camera.media);
    const send = vi.fn(() => true);
    const { result } = renderHook(() => useSight(true, send, true));
    await act(async () => { result.current.toggle('camera'); });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    act(() => { result.current.lookWhileSpeaking(); });
    expect(result.current.delivery).toMatch(/No picture/);
    expect(send).toHaveBeenLastCalledWith([]);
    const video = document.createElement('video');
    Object.defineProperties(video, {
      paused: { value: false }, videoWidth: { value: 128 }, videoHeight: { value: 96 }, readyState: { value: 2 },
    });
    result.current.attach('camera', video);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as never);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,/9j/AAAA');
    clock.mockReturnValue(10_300);
    send.mockReturnValueOnce(false);
    act(() => { result.current.lookWhileSpeaking(); });
    expect(result.current.delivery).toMatch(/not sent/);
    expect(send).toHaveBeenLastCalledWith([]);
    clock.mockReturnValue(10_600);
    act(() => { result.current.lookWhileSpeaking(); });
    expect(send).toHaveBeenLastCalledWith([{ source: 'back_camera', jpegBase64: '/9j/AAAA' }]);
    expect(result.current.delivery).toBe('Picture queued');
    send.mockClear();
    clock.mockReturnValue(11_000);
    act(() => { result.current.lookWhileSpeaking(); });
    expect(send).not.toHaveBeenCalled();
    clock.mockReturnValue(12_000);
    act(() => { result.current.lookWhileSpeaking(new Uint8Array([0, 32])); });
    expect(send).toHaveBeenCalledOnce();
    Object.assign(camera.track, { muted: true });
    act(() => { expect(result.current.share()).toBe(false); });
    expect(send).toHaveBeenLastCalledWith([]);
  });

  it('ends with the browser\u2019s own button, and with the page', async () => {
    const [desktop, camera] = [stream(), stream()];
    getDisplayMedia.mockResolvedValue(desktop.media);
    getUserMedia.mockResolvedValue(camera.media);
    const { result, unmount } = renderHook(() => useSight(true, () => true));
    await act(async () => { result.current.toggle('desktop'); });
    await act(async () => { result.current.toggle('camera'); });
    expect(Object.keys(result.current.feeds).sort()).toEqual(['camera', 'desktop']);
    act(() => { desktop.track.dispatchEvent(new Event('ended')); });
    expect(Object.keys(result.current.feeds)).toEqual(['camera']);
    unmount();
    expect(camera.track.stop).toHaveBeenCalled();
  });

  it('waits a minute for a lost connection, and then goes off', async () => {
    vi.useFakeTimers();
    try {
      const camera = stream();
      getUserMedia.mockResolvedValue(camera.media);
      const { result, rerender } = renderHook(({ connected }) => useSight(connected, () => true), { initialProps: { connected: true } });
      await act(async () => { result.current.toggle('camera'); });
      rerender({ connected: false });
      act(() => { vi.advanceTimersByTime(59_000); });
      rerender({ connected: true });
      act(() => { vi.advanceTimersByTime(3_600_000); });
      expect(Object.keys(result.current.feeds)).toEqual(['camera']);
      rerender({ connected: false });
      act(() => { vi.advanceTimersByTime(60_000); });
      expect(result.current.feeds).toEqual({});
      expect(camera.track.stop).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never comes on after it was switched off, however late the browser answers', async () => {
    const camera = stream();
    let answer!: (media: MediaStream) => void;
    getUserMedia.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const { result } = renderHook(() => useSight(true, () => true));
    act(() => { result.current.toggle('camera'); });
    act(() => { result.current.stop(); });
    await act(async () => { answer(camera.media); });
    expect(result.current.feeds).toEqual({});
    expect(camera.track.stop).toHaveBeenCalled();
  });

  it('explains a camera that is not allowed, and takes a closed question about the desktop as an answer', async () => {
    getUserMedia.mockRejectedValue(refused());
    getDisplayMedia.mockRejectedValue(refused());
    const { result } = renderHook(() => useSight(true, () => true));
    await act(async () => { result.current.toggle('camera'); });
    expect(result.current.problem).toContain('not allowed');
    await act(async () => { result.current.toggle('desktop'); });
    expect(result.current.problem).toBeNull();
  });

  it('offers a phone its two cameras and no desktop', async () => {
    touch = true;
    const [front, back] = [stream(), stream()];
    getUserMedia.mockResolvedValueOnce(front.media).mockResolvedValueOnce(back.media);
    const { result } = renderHook(() => useSight(true, () => true));
    expect(result.current.choices).toEqual(['camera']);
    await act(async () => { result.current.toggle('camera'); });
    await act(async () => { result.current.flip(); });
    expect(front.track.stop).toHaveBeenCalled();
    expect(result.current.feeds.camera?.source).toBe('back_camera');
    expect(getUserMedia.mock.calls.map(([wanted]) => wanted.video.facingMode)).toEqual(['user', 'environment']);
  });
});
