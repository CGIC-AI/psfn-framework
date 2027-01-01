import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app.js';
import { EngineContext } from './context.js';
import { Engine } from './engine.js';
import './style.css';

// It belongs to the page and not to a part of it: neither her picture nor the right to save may be taken twice.
const engine = new Engine();
createRoot(document.querySelector('#app')!).render(<StrictMode><EngineContext value={engine}><App /></EngineContext></StrictMode>);

// Only the built app has one. While it is being developed, old files would be in the way.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('./service-worker.js').catch((error: unknown) => { console.error('The app will not work without a network.', error); });
}
