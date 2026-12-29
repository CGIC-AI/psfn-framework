type Mode = 'auto' | 'playback' | 'play-and-record';
const playing = new Set<object>();
const recording = new Set<object>();

/** WebKit's default output is ambient on phones. Keep duplex routing until the last mic closes. */
export function registerWebAudio(owner: object, mode: Mode): void {
  playing.delete(owner);
  recording.delete(owner);
  if (mode === 'playback') playing.add(owner);
  if (mode === 'play-and-record') recording.add(owner);
  const wanted = recording.size ? 'play-and-record' : playing.size ? 'playback' : 'auto';
  try {
    const session = (globalThis.navigator as { audioSession?: { type: Mode } } | undefined)?.audioSession;
    if (session && session.type !== wanted) session.type = wanted;
  } catch {
    // Browsers can expose this API without supporting all session types.
  }
}

interface Resumable {
  readonly state?: string;
  resume?(): Promise<void>;
  addEventListener?(name: 'statechange', listener: () => void): void;
  removeEventListener?(name: 'statechange', listener: () => void): void;
}

/** A system picker, a call, or a route switch can interrupt a running context. */
export function keepAudioRunning(device: Resumable): () => void {
  if (typeof document === 'undefined' || !device.resume) return () => undefined;
  let pending = false;
  const resume = () => {
    if (document.hidden || pending || (device.state !== 'suspended' && device.state !== 'interrupted')) return;
    pending = true;
    void Promise.resolve(device.resume?.()).catch(() => undefined).finally(() => { pending = false; });
  };
  device.addEventListener?.('statechange', resume);
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('pageshow', resume);
  window.addEventListener('focus', resume);
  window.addEventListener('pointerup', resume, true);
  return () => {
    device.removeEventListener?.('statechange', resume);
    document.removeEventListener('visibilitychange', resume);
    window.removeEventListener('pageshow', resume);
    window.removeEventListener('focus', resume);
    window.removeEventListener('pointerup', resume, true);
  };
}
