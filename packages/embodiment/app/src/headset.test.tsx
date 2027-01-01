import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Immersive } from '@cgic/psfn-embodiment';
import { EngineContext } from './context.js';
import type { Engine } from './engine.js';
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
  await screen.findByRole('button', { name: 'Step into her room' });
  expect(immersive).toHaveBeenCalledOnce();
});
