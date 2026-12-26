import { useEffect, useSyncExternalStore, type RefObject } from 'react';
import { FULL_SCREEN_BUTTON, fullScreen, HOME_SCREEN_HINT } from '../lib/full-screen.js';
import '../lib/stage-overlay.css';

const useFullScreen = () => useSyncExternalStore(fullScreen.subscribe, fullScreen.getSnapshot);

/** Lets her fill the screen, and leads back. Whoever takes the button away ends full screen. */
export function FullScreenButton({ view }: { view: RefObject<HTMLElement | null> }) {
  const { name, path } = FULL_SCREEN_BUTTON[useFullScreen().on ? 'leave' : 'enter'];
  useEffect(() => () => { fullScreen.leave(); }, []);
  return (
    <button type="button" className="full-screen-button fades" aria-label={name} title={name}
      onClick={() => { if (view.current) fullScreen.toggle(view.current); }}>
      <svg viewBox="0 0 24 24" aria-hidden><path d={path} /></svg>
    </button>
  );
}

export function FullScreenHint() {
  const { hint } = useFullScreen();
  return hint && (
    <p className="full-screen-hint">
      {HOME_SCREEN_HINT}
      <button type="button" onClick={fullScreen.dismissHint}>Got it</button>
    </p>
  );
}
