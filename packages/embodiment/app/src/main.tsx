import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app.js';
import { EngineContext } from './context.js';
import { Engine } from './engine.js';
import { answerProgram, isProgram } from './own-window.js';
import { offline } from './offline.js';
import './style.css';

// It belongs to the page and not to a part of it: neither her picture nor the right to save may be taken twice.
const engine = new Engine();
createRoot(document.querySelector('#app')!).render(<StrictMode><EngineContext value={engine}><App /></EngineContext></StrictMode>);

offline.begin();
if (isProgram) answerProgram(() => engine.project);
// Whoever works on the app wants to see it at work. With #start the page begins as it does for everybody else.
if (import.meta.env.DEV && location.hash !== '#start') void engine.openSample();
