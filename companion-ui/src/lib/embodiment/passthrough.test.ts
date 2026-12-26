import type { PerspectiveCamera, Vector3, WebGLRenderer } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Passthrough, type PassthroughState } from './passthrough.js';

const figure = { x: 3, z: -1, floor: 0.2, knees: 0.6, hips: 1, shoulders: 1.5, eyes: 1.7, crown: 1.9, halfWidth: 0.25 };

async function headset(supported = true) {
  const space = new EventTarget();
  const session = Object.assign(new EventTarget(), {
    environmentBlendMode: 'alpha-blend',
    visibilityState: 'visible',
    end: vi.fn(async () => { session.dispatchEvent(new Event('end')); }),
  });
  const system = {
    isSessionSupported: vi.fn(async () => supported),
    requestSession: vi.fn(async () => session),
  };
  vi.stubGlobal('navigator', { xr: system });
  const xr = {
    enabled: false, setReferenceSpaceType: vi.fn(), getReferenceSpace: () => space,
    setSession: vi.fn(async () => {}), setAnimationLoop: vi.fn(),
  };
  const renderer = { xr, setAnimationLoop: vi.fn() };
  const show = vi.fn<(state: PassthroughState) => void>();
  const draw = vi.fn((_dt: number, _camera: PerspectiveCamera, eye: Vector3) => eye.clone());
  const room = new Passthrough(renderer as unknown as WebGLRenderer, show, draw);
  await Promise.resolve();
  const state = () => show.mock.lastCall?.[0];
  return { room, system, renderer, session, state, space, draw };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('the passthrough session', () => {
  it('leaves unsupported browsers alone', async () => {
    const { room, system, state } = await headset(false);
    room.toggle(figure);
    expect(state()).toBeUndefined();
    expect(system.requestSession).not.toHaveBeenCalled();
  });

  it('allows another attempt after denial and refuses an opaque session', async () => {
    const { room, system, renderer, session, state } = await headset();
    expect(system.requestSession).not.toHaveBeenCalled();
    system.requestSession.mockRejectedValueOnce(new Error('denied'));
    room.toggle(figure);
    await vi.waitFor(() => { expect(state()?.problem).toContain('permissions'); });
    session.environmentBlendMode = 'opaque';
    room.toggle(figure);
    await vi.waitFor(() => { expect(state()?.problem).toContain('passthrough'); });
    expect(session.end).toHaveBeenCalledOnce();
    expect(renderer.xr.setSession).not.toHaveBeenCalled();
  });

  it('ends a late permission grant after the stage is gone', async () => {
    const { room, renderer, session } = await headset();
    room.toggle(figure);
    await room.dispose();
    expect(session.end).toHaveBeenCalledOnce();
    expect(renderer.xr.setSession).not.toHaveBeenCalled();
  });

  it('releases a session if binding the headset fails', async () => {
    const { room, renderer, session, state } = await headset();
    renderer.xr.setSession.mockRejectedValueOnce(new Error('No XR surface'));
    room.toggle(figure);
    await vi.waitFor(() => { expect(state()?.problem).toContain('connect'); });
    expect(room.presenting).toBe(false);
    expect(renderer.xr.enabled).toBe(false);
    expect(session.end).toHaveBeenCalledOnce();
    expect(renderer.setAnimationLoop).toHaveBeenCalledWith(null);
  });

  it('faces the initial heading, tracks the viewer, and releases a running headset', async () => {
    const { room, renderer, session, state, space, draw } = await headset();
    room.toggle(figure);
    await vi.waitFor(() => { expect(state()?.phase).toBe('active'); });
    const tick = renderer.xr.setAnimationLoop.mock.lastCall![0] as XRFrameRequestCallback;
    const position = { x: 4, y: 1.5, z: 2 };
    const orientation = { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 };
    const frame = { getViewerPose: () => ({ transform: { position, orientation } }) } as unknown as XRFrame;
    const eye = () => draw.mock.results.at(-1)!.value as Vector3;
    tick(10, frame);
    expect(eye().x).toBeCloseTo(figure.x);
    expect(eye().y).toBeCloseTo(figure.floor + position.y);
    expect(eye().z).toBeCloseTo(figure.z + 2);
    position.x -= 0.5;
    tick(20, frame);
    expect(eye().z).toBeCloseTo(figure.z + 1.5);
    space.dispatchEvent(new Event('reset'));
    tick(30, frame);
    expect(eye().z).toBeCloseTo(figure.z + 2);
    session.visibilityState = 'hidden';
    session.dispatchEvent(new Event('visibilitychange'));
    expect(state()?.visible).toBe(false);
    tick(40, frame);
    expect(draw).toHaveBeenCalledTimes(3);
    await room.dispose();
    expect(session.end).toHaveBeenCalledOnce();
    expect(renderer.xr.enabled).toBe(false);
    tick(50, frame);
    expect(draw).toHaveBeenCalledTimes(3);
  });
});
