import { useEffect, useState } from 'react';
import type { BrowserEmbodimentPort } from '../lib/api/primary-embodiment.js';

/** Another device can become her primary embodiment at any time, and nobody tells this one. */
const ASK_AGAIN_MS = 30_000;

/**
 * Whether she acts on this screen. While another device is her primary embodiment she acts there, and
 * until the answer is known she only waits here. Without a primary, or on a connection that knows none,
 * the screen somebody is looking at may act.
 */
export function useActsHere(port: BrowserEmbodimentPort | undefined, looking: boolean): boolean {
  const [known, setKnown] = useState<{ readonly port: BrowserEmbodimentPort; readonly acts: boolean } | null>(null);

  useEffect(() => {
    if (!port || !looking) return;
    let ended = false;
    const settle = (acts: boolean): void => {
      if (!ended) setKnown(current => current?.port === port && current.acts === acts ? current : { port, acts });
    };
    const ask = (): void => {
      if (document.visibilityState === 'hidden') return;
      port.read().then(status => { settle(status.currentDeviceIsPrimary || !status.primaryPresent); }, () => { settle(false); });
    };
    ask();
    const timer = setInterval(ask, ASK_AGAIN_MS);
    document.addEventListener('visibilitychange', ask);
    return () => {
      ended = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', ask);
    };
  }, [port, looking]);

  return !port || (known?.port === port && known.acts);
}
