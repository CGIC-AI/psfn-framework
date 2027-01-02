import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EngineContext } from './context.js';
import { fakeWorld } from './editors/fake-stage.js';
import type { Engine, Progress } from './engine.js';
import { PreviewPanel } from './preview-panel.js';

afterEach(cleanup);

function begin(progress: Progress | null) {
  const accept = vi.fn(async () => undefined);
  const takeBack = vi.fn(async () => undefined);
  const preview = { candidate: { title: 'Juno', notes: [], ...fakeWorld() }, lacks: [], abilities: null };
  const engine = { preview, progress, accept, takeBack, subscribe: () => () => undefined, getVersion: () => 0 } as unknown as Engine;
  render(<EngineContext value={engine}><PreviewPanel /></EngineContext>);
  for (const name of ['Keep it', 'Take back']) fireEvent.click(screen.getByRole('button', { name }));
  return [accept.mock.calls.length, takeBack.mock.calls.length];
}

it('takes one answer, and none while it is already being followed', () => {
  expect(begin(null)).toEqual([1, 1]);
  cleanup();
  expect(begin({ label: 'Saving the figure' })).toEqual([0, 0]);
});
