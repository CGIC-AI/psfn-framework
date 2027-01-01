import { StrictMode, useReducer } from 'react';
import { createRoot } from 'react-dom/client';
import { EngineContext } from '../src/context.js';
import { fakeApp } from '../src/editors/fake-stage.js';
import { LookPanel } from '../src/editors/look.js';
import { MotionPanel } from '../src/editors/motion.js';
import { PosePanel } from '../src/editors/pose.js';
import { RoomPanel } from '../src/editors/room.js';
import type { Engine } from '../src/engine.js';
import '../src/style.css';

/** One panel of the app, as it stands in the inspector, beside a stage without a picture. */
const PANELS = { pose: PosePanel, room: RoomPanel, motion: MotionPanel, look: LookPanel } as const;
const Panel = PANELS[new URLSearchParams(location.search).get('panel') as keyof typeof PANELS];
const app = fakeApp();
declare global { interface Window { app: ReturnType<typeof fakeApp> } }
window.app = app;
setInterval(() => { app.clips.run(6); }, 100);

function Page() {
  const [, again] = useReducer((count: number) => count + 1, 0);
  const engine = {
    settings: { light: 'day', look: 'natural', quality: 'auto' }, subscribe: () => () => undefined, getVersion: () => 0,
    change(next: object) { Object.assign(engine.settings, next); again(); },
  } as unknown as Engine;
  return (
    <EngineContext value={engine}>
      <div className="workspace" data-open="">
        <main className="stage" />
        <aside className="inspector" aria-label="Panel"><Panel {...app} /></aside>
      </div>
    </EngineContext>
  );
}
createRoot(document.querySelector('#app')!).render(<StrictMode><Page /></StrictMode>);
