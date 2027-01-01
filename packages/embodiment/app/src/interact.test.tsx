import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EngineContext } from './context.js';
import type { Engine } from './engine.js';
import { Interact } from './interact.js';

afterEach(cleanup);

function begin(stuck: boolean) {
  const setFree = vi.fn(async () => undefined);
  const engine = {
    stage: { stuck, yielding: false }, actions: null, outcomes: [], shortcuts: [], stopped: false, muted: true, link: 'off', setFree,
    settings: { approved: [] }, needsApproval: () => false, subscribe: () => () => undefined, getVersion: () => 0,
  } as unknown as Engine;
  render(<EngineContext value={engine}><Interact /></EngineContext>);
  return setFree;
}

it('offers the way out only to somebody who finds none', () => {
  begin(false);
  expect(screen.queryByRole('button', { name: 'Set her free' })).toBeNull();
  cleanup();
  const setFree = begin(true);
  fireEvent.click(screen.getByRole('button', { name: 'Set her free' }));
  expect(setFree).toHaveBeenCalledOnce();
});
