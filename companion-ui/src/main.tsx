import React from 'react';
import { createRoot } from 'react-dom/client';
import { registerCompanionServiceWorker } from './lib/service-worker-updates.js';
import { HUD_PATH } from './ui/config.js';
import { App } from './ui/App.js';
import './styles/app.css';
import './styles/approval-card.css';
import './styles/companion-selector.css';
import './styles/app-responsive.css';

const root = document.getElementById('root');

if (!root) {
  throw new Error('Missing app root');
}

let onAccessSettled: () => void = () => undefined;
// A glasses shortcut should not download the phone's offline assets on first launch.
if (window.location.pathname !== HUD_PATH) {
  registerCompanionServiceWorker(new Promise((resolve) => { onAccessSettled = resolve; }));
}

createRoot(root).render(
  <React.StrictMode>
    <App onAccessSettled={onAccessSettled} />
  </React.StrictMode>,
);
