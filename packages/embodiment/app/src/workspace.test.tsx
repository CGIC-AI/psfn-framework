import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { EngineContext } from './context.js';
import type { Engine } from './engine.js';
import { Workspace } from './workspace.js';

afterEach(cleanup);

it('shows what a controller says as plain text, whatever is in it', () => {
  const text = '<img src="x" onerror="alert(1)"> and <b>this</b>';
  const engine = {
    caption: text, canvas: document.createElement('canvas'), noPicture: null, project: null, panel: 'interact', settings: { captions: true },
    stage: null, actions: null, edits: null, stopped: false, paused: false, muted: true, link: 'ready', subscribe: () => () => undefined, getVersion: () => 0,
  } as unknown as Engine;
  const { container } = render(<EngineContext value={engine}><Workspace onMore={() => undefined} /></EngineContext>);
  expect(screen.getByRole('status', { name: 'Caption' }).textContent).toBe(text);
  expect(container.querySelectorAll('img, b')).toHaveLength(0);
});
