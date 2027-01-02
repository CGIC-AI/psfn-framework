import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Immersive, SpatialControl, SpatialRail } from '@cgic/psfn-embodiment';
import { EngineContext } from './context.js';
import type { Engine } from './engine.js';
import { fakeApp } from './editors/fake-stage.js';
import { Headset } from './headset.js';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** A browser that knows of headsets, with or without one. */
function begin(there: boolean) {
  const isSessionSupported = vi.fn(async () => there);
  vi.stubGlobal('navigator', { xr: { isSessionSupported } });
  const found = { supported: async () => there, active: false, onChange: () => () => undefined } as unknown as Immersive;
  const immersive = vi.fn(async () => found);
  const engine = { stage: { immersive }, subscribe: () => () => undefined, getVersion: () => 0 } as unknown as Engine;
  render(<EngineContext value={engine}><Headset /></EngineContext>);
  return { immersive, isSessionSupported };
}

it('loads nothing for a headset where there is none', async () => {
  const { immersive, isSessionSupported } = begin(false);
  await vi.waitFor(() => { expect(isSessionSupported).toHaveBeenCalledWith('immersive-vr'); });
  await new Promise((done) => { setTimeout(done, 20); });
  expect(immersive).not.toHaveBeenCalled();
  expect(screen.queryByRole('button')).toBeNull();
});

it('offers the way into one that is there', async () => {
  const { immersive } = begin(true);
  await screen.findByRole('button', { name: 'Step into the room' });
  expect(immersive).toHaveBeenCalledOnce();
});

/** Somebody who is in the room, and the panel that stands there beside her. */
async function inside() {
  vi.stubGlobal('navigator', { xr: { isSessionSupported: async () => true } });
  const { stage, project, clips } = fakeApp();
  const heard = new Set<() => void>();
  let offered: Parameters<Immersive['setPanel']>[0] = { controls: [], caption: '' };
  const immersive = { supported: async () => true, active: true, away: false, onChange(listener: () => void) { heard.add(listener); return () => { heard.delete(listener); }; }, setPanel(panel: typeof offered) { offered = panel; } };
  const setPosing = vi.fn();
  const saveNow = vi.spyOn(project, 'saveNow');
  let version = 0;
  const drawn = new Set<() => void>();
  const tell = (): void => { version += 1; for (const listener of drawn) listener(); };
  const engine = {
    stage: Object.assign(stage, { immersive: async () => immersive, setPosing }), project, edits: project, panel: 'interact', stopped: false, caption: null, notice: null,
    subscribe(listener: () => void) { drawn.add(listener); return () => { drawn.delete(listener); }; }, getVersion: () => version,
    choose(panel: string) { engine.panel = panel; tell(); },
    setStopped(on: boolean) { engine.stopped = on; tell(); },
    fail: vi.fn(),
  };
  project.subscribe(tell);
  render(<EngineContext value={engine as unknown as Engine}><Headset /></EngineContext>);
  await vi.waitFor(() => { expect(offered.controls.length).toBeGreaterThan(0); });
  const find = <Kind extends SpatialControl | SpatialRail>(id: string): Kind => offered.controls.find(one => one.id === id)! as Kind;
  return {
    engine, project, clips, setPosing, saveNow, find, ids: () => offered.controls.map(({ id }) => id), caption: () => offered.caption,
    press: async (id: string) => { await act(async () => { find<SpatialControl>(id).press(); }); },
    slide: async (to: number) => { await act(async () => { find<SpatialRail>('time').slide(to); }); },
    change: async (next: Partial<typeof immersive>) => { await act(async () => { Object.assign(immersive, next); for (const listener of heard) listener(); }); },
  };
}

it('changes from inside what the person works at, and gives their hands something to take her by otherwise', async () => {
  const { engine, press, setPosing, find } = await inside();
  expect(setPosing.mock.calls).toEqual([[true]]);
  for (const mode of ['pose', 'room', 'motion']) {
    await press(mode);
    expect(engine.panel).toBe(mode);
    expect(find<SpatialControl>(mode).on).toBe(true);
    expect(setPosing).toHaveBeenLastCalledWith(false);
    await press(mode);
    expect(engine.panel).toBe('interact');
    expect(setPosing).toHaveBeenLastCalledWith(true);
  }
});

it('plays, holds, scrubs and ends a motion from inside', async () => {
  const { clips, press, slide, find, ids, change } = await inside();
  expect(ids()).not.toContain('play');
  await press('motion');
  await vi.waitFor(() => { expect(find<SpatialControl>('play').label).toBe('Play'); });
  await press('play');
  expect(clips.state).toEqual({ clip: 'greeting', tick: 0, playing: true });
  await act(async () => { clips.run(30); await new Promise((done) => { setTimeout(done, 300); }); });
  expect(find<SpatialRail>('time').at).toBe(0.25);
  await press('play');
  expect(clips.state).toMatchObject({ tick: 30, playing: false });
  await slide(0.5);
  expect(clips.state).toMatchObject({ tick: 60, playing: false });
  await press('play');
  expect(clips.state).toMatchObject({ tick: 60, playing: true });
  await press('end');
  expect(clips.state).toBeNull();
  await change({ active: false });
});

it('takes an edit back from inside, and saves what there is when the person takes the headset off', async () => {
  const { project, press, find, saveNow, change, engine, caption } = await inside();
  expect(find<SpatialControl>('undo').disabled).toBe(true);
  await act(async () => { project.commit('Move the cup', world => ({ ...world, clips: [] })); });
  await press('undo');
  expect(project.world.clips).toHaveLength(1);
  await press('redo');
  expect(project.world.clips).toHaveLength(0);
  saveNow.mockClear();
  await change({ away: true });
  expect(saveNow).toHaveBeenCalledOnce();
  await change({ away: false });
  expect(saveNow).toHaveBeenCalledOnce();
  await act(async () => { Object.assign(engine, { notice: { kind: 'problem', text: 'It did not work.' } }); engine.setStopped(true); });
  expect(caption()).toBe('It did not work.');
});
