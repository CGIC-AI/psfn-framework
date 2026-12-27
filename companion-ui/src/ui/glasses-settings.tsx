import { Glasses, Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { isRecord } from '../../../src/shared/utils/types.js';
import type { FleetRosterCompanion } from '../lib/fleet-roster.js';
import { resolveCompanionUiWebSocketUrl } from './config.js';
import '../styles/glasses-settings.css';

type Pairing =
  | { type: 'checking' | 'idle' | 'opening' | 'error' }
  | { type: 'code'; code: string; expiresAt: number }
  | { type: 'match'; match: string; expiresAt: number }
  | { type: 'linked'; expiresAt: number };

function readPairing(raw: unknown): Pairing {
  if (typeof raw === 'string') {
    const state: unknown = JSON.parse(raw);
    if (isRecord(state)) {
      const { type, code, match, expiresAt } = state;
      if (type === 'idle' || type === 'opening' || type === 'error') return { type };
      if (typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt)) {
        if (type === 'linked') return { type, expiresAt };
        if (type === 'code' && typeof code === 'string' && /^\d{6}$/u.test(code)) return { type, code, expiresAt };
        if (type === 'match' && typeof match === 'string' && /^\d{4}$/u.test(match)) return { type, match, expiresAt };
      }
    }
  }
  throw new Error('Invalid glasses status');
}

/** Optional artwork. A missing bundle leaves the built-in face on the glasses. */
async function readArtwork(signal: AbortSignal): Promise<ArrayBuffer | null> {
  try {
    const response = await fetch('/companion-ui/hud-sprites.bin', {
      cache: 'no-store', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
      headers: { Accept: 'application/octet-stream' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
    });
    if (!response.ok || !response.body || response.headers.get('content-type')?.split(';')[0] !== 'application/octet-stream') {
      await response.body?.cancel();
      return null;
    }
    // Streaming responses may have no Content-Length. Bound actual bytes before forwarding.
    const reader = response.body.getReader();
    const bytes = new Uint8Array(1_048_576);
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return size ? bytes.buffer.slice(0, size) : null;
      if (size + value.length > bytes.length) {
        await reader.cancel();
        return null;
      }
      bytes.set(value, size);
      size += value.length;
    }
  } catch {
    return null;
  }
}

/** This socket controls a gateway connection. Closing Settings must leave a paired display running. */
export function GlassesSettings({ companion, displayOrigin }: {
  companion: FleetRosterCompanion;
  displayOrigin: string;
}) {
  const [state, setState] = useState<Pairing>({ type: 'checking' });
  const [attempt, setAttempt] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [confirming, setConfirming] = useState(false);
  const socket = useRef<WebSocket | null>(null);
  const artwork = useRef<ArrayBuffer | null>(null);
  const pending = state.type === 'code' || state.type === 'match';
  const expiresAt = 'expiresAt' in state ? state.expiresAt : undefined;
  const seconds = expiresAt ? Math.max(0, Math.ceil((expiresAt - now) / 1000)) : 0;
  const remaining = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');

  useEffect(() => {
    if (!confirming && state.type !== 'checking' && state.type !== 'opening') return;
    const timeout = window.setTimeout(() => socket.current?.close(), 15_000);
    return () => window.clearTimeout(timeout);
  }, [confirming, state.type]);

  useEffect(() => {
    if (expiresAt === undefined) return;
    const clock = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(clock);
  }, [expiresAt]);

  useEffect(() => {
    // Fetch while the wearer enters the code. iOS may suspend us immediately after the tap.
    if (!pending) return;
    const request = new AbortController();
    void readArtwork(request.signal).then(bytes => {
      if (!request.signal.aborted) artwork.current = bytes;
    });
    return () => {
      request.abort();
      artwork.current = null;
    };
  }, [pending]);

  useEffect(() => {
    setState({ type: 'checking' });
    const events = new AbortController();
    const { signal } = events;
    let control: WebSocket;
    try {
      const stream = resolveCompanionUiWebSocketUrl(companion.websocketPath);
      control = new WebSocket(stream.replace(/\/ws$/u, '/display'));
      socket.current = control;
    } catch {
      setState({ type: 'error' });
      return;
    }
    const lost = () => {
      socket.current = null;
      setState({ type: 'error' });
      setConfirming(false);
    };
    const resume = () => {
      if (!document.hidden && !socket.current) setAttempt(count => count + 1);
    };
    control.addEventListener('message', event => {
      try {
        const update = readPairing(event.data);
        setNow(Date.now());
        setConfirming(false);
        setState(update);
      } catch {
        lost();
        control.close();
      }
    }, { signal });
    control.addEventListener('close', lost, { signal });
    document.addEventListener('visibilitychange', resume, { signal });
    window.addEventListener('online', resume, { signal });
    return () => {
      events.abort();
      socket.current = null;
      control.close();
    };
  }, [companion.websocketPath, attempt]);

  function send(type: 'start' | 'stop') {
    const control = socket.current;
    if (control?.readyState !== WebSocket.OPEN) return setState({ type: 'error' });
    setState({ type: 'opening' });
    control.send(JSON.stringify({ type }));
  }

  function confirm() {
    const control = socket.current;
    if (state.type !== 'match' || confirming || control?.readyState !== WebSocket.OPEN) return;
    setConfirming(true);
    if (artwork.current) control.send(artwork.current);
    control.send(JSON.stringify({ type: 'confirm', match: state.match }));
  }

  return (
    <section className="settings-section glasses-settings" aria-label="Glasses">
      <h2><Glasses aria-hidden /> Glasses</h2>
      {state.type === 'error' ? (
        <>
          <p role="alert">Couldn’t check the glasses connection.</p>
          <button type="button" onClick={() => setAttempt(count => count + 1)}>Try again</button>
        </>
      ) : state.type === 'linked' && seconds > 0 ? (
        <>
          <p role="status"><strong>{companion.displayName} is on your glasses.</strong> You can close the app or lock your phone.</p>
          <div className="glasses-actions">
            <span role="timer">{remaining} left</span>
            <button type="button" onClick={() => send('stop')}>Disconnect glasses</button>
          </div>
        </>
      ) : pending && seconds > 0 ? (
        <>
          <p>{state.type === 'code'
            ? <>Enter this code at <strong>{new URL(displayOrigin).host}</strong> on your glasses.</>
            : <>Connect to <strong>{companion.displayName}</strong> only if you see this number on your glasses.</>}</p>
          <output aria-label={state.type === 'code' ? 'Pairing code' : 'Match number'}>
            {state.type === 'code' ? state.code : state.match}
          </output>
          <div className="glasses-actions">
            <span role="timer">{remaining} left</span>
            <button type="button" disabled={confirming} onClick={() => send('stop')}>Cancel</button>
            {state.type === 'match' && (
              <button className="primary-action" type="button" disabled={confirming} onClick={confirm}>
                {confirming && <Loader2 aria-hidden className="spin" />} Connect glasses
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          <p>{expiresAt ? 'Pairing expired. ' : ''}Pair your Meta Ray-Ban Display with <strong>{companion.displayName}</strong>.</p>
          <button className="primary-action" type="button" disabled={state.type === 'checking' || state.type === 'opening'}
            onClick={() => send('start')}>
            {(state.type === 'checking' || state.type === 'opening') && <Loader2 aria-hidden className="spin" />}
            Generate pairing code
          </button>
        </>
      )}
    </section>
  );
}
