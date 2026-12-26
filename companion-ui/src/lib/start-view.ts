const HER_VIEW = '#avatar';
/** Opens the app with her in sight. Not a query, because the app's service worker serves only addresses without one. */
export const HER_VIEW_LINK = `/companion-ui/${HER_VIEW}`;

const VIEW_KEY = 'companion-ui.view';

/** The view the app begins with: hers when a link asks for it, otherwise the one that was used last on this device. */
export function readStartView(): 'thread' | 'avatar' {
  if (window.location.hash === HER_VIEW) return 'avatar';
  try {
    return localStorage.getItem(VIEW_KEY) === 'avatar' ? 'avatar' : 'thread';
  } catch {
    return 'thread';
  }
}

/** Keeps the view for the next time. A link has done its work by then and leaves the address. */
export function rememberView(view: 'thread' | 'avatar'): void {
  if (window.location.hash === HER_VIEW) window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
  try {
    localStorage.setItem(VIEW_KEY, view);
  } catch {
    // Then the app begins as it does for somebody new.
  }
}
