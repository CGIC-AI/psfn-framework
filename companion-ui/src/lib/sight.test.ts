import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMPANION_SIGHT_MAX_BASE64_CHARACTERS } from '../../../src/shared/contracts/companion-sight.js';
import { isLoud, stillOf } from './sight.js';

const video = (videoWidth: number, videoHeight: number) => ({ videoWidth, videoHeight, readyState: 2 }) as HTMLVideoElement;

/** A canvas whose pictures have the size that `characters` says. */
function canvas(characters: (width: number, quality: number) => number) {
  const drawn: number[][] = [];
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => ({
    drawImage: (_video: unknown, _x: number, _y: number, width: number, height: number) => { drawn.push([width, height]); },
  })) as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function picture(this: HTMLCanvasElement, _type, quality) {
    return `data:image/jpeg;base64,${'A'.repeat(characters(this.width, Number(quality)))}`;
  });
  return drawn;
}

afterEach(() => { vi.restoreAllMocks(); });

describe('a still picture', () => {
  it('is as large as its letters need, and never larger than it was', () => {
    const drawn = canvas(() => 8);
    expect(stillOf(video(3840, 2160), 'desktop')).toBe('AAAAAAAA');
    stillOf(video(1280, 720), 'front_camera');
    stillOf(video(640, 480), 'back_camera');
    expect(drawn).toEqual([[1600, 900], [1024, 576], [640, 480]]);
  });

  it('gets smaller until it can be sent, and is given up when that does not help', () => {
    const drawn = canvas((width, quality) => (width > 1200 || quality > 0.6 ? COMPANION_SIGHT_MAX_BASE64_CHARACTERS + 4 : 8));
    expect(stillOf(video(1600, 900), 'desktop')).toBe('AAAAAAAA');
    expect(drawn.at(-1)).toEqual([1200, 675]);
    canvas(() => COMPANION_SIGHT_MAX_BASE64_CHARACTERS + 4);
    expect(stillOf(video(1600, 900), 'desktop')).toBeNull();
  });

  it('is nothing before the video shows something', () => {
    expect(stillOf(video(0, 0), 'desktop')).toBeNull();
    canvas(() => 8);
    const preview = video(480, 640);
    Object.defineProperty(preview, 'readyState', { value: 1 });
    expect(stillOf(preview, 'back_camera')).toBeNull();
  });

  it('reports no picture when the browser cannot draw or encode a frame', () => {
    canvas(() => 8);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValueOnce(null);
    expect(stillOf(video(480, 640), 'back_camera')).toBeNull();
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementationOnce(() => { throw new DOMException('Not readable'); });
    expect(stillOf(video(480, 640), 'back_camera')).toBeNull();
  });
});

describe('listening for a voice', () => {
  const tone = (level: number) => new Uint8Array(Int16Array.from({ length: 320 }, (_, index) => level * Math.sin(index / 5)).buffer);

  it('tells speech from a quiet room', () => {
    expect(isLoud(tone(4_000))).toBe(true);
    expect(isLoud(tone(100))).toBe(false);
    expect(isLoud(new Uint8Array())).toBe(false);
  });
});
