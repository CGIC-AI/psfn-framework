import { Camera, Eye, MonitorUp, SwitchCamera, X, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { SightController, SightKind } from './use-sight.js';
import '../styles/sight.css';

const CHOICES: Readonly<Record<SightKind, { icon: LucideIcon; start: string; stop: string; shown: string }>> = {
  desktop: { icon: MonitorUp, start: 'Share your screen', stop: 'Stop sharing your screen', shown: 'your screen' },
  camera: { icon: Camera, start: 'Use the camera', stop: 'Turn the camera off', shown: 'your camera' },
};

/** The things she may be shown here, to choose from. */
export function SightChoices({ sight, onChosen }: { sight: SightController; onChosen?: () => void }) {
  return (
    <>
      {sight.choices.map((kind) => {
        const { icon: Icon, start, stop } = CHOICES[kind];
        const on = Boolean(sight.feeds[kind]);
        return (
          <button type="button" key={kind} aria-pressed={on} onClick={() => { sight.toggle(kind); onChosen?.(); }}>
            <Icon aria-hidden />{on ? stop : start}
          </button>
        );
      })}
    </>
  );
}

/** What becomes of a picture, said where somebody chooses to show her one. */
export function SightNote() {
  return (
    <p>
      When you send a message or speak, a vision provider gets still pictures and describes them to her.
      Your install does not keep them.
    </p>
  );
}

export function useControlMenu() {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => { if (!anchor.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);
  return { anchor, open, setOpen };
}

/** Her eyes, next to her ears and her voice. */
export function SightButton({ sight, disabled }: { sight: SightController; disabled: boolean }) {
  const { anchor, open, setOpen } = useControlMenu();
  const on = Object.keys(sight.feeds).length > 0;
  return (
    <div ref={anchor} className="sight-choice" onKeyDown={(event) => {
      if (event.key !== 'Escape' || !open) return;
      event.preventDefault();
      setOpen(false);
    }}>
      <button type="button" className={on ? 'active' : ''} aria-label="Show her something" title="Show her something" aria-expanded={open}
        disabled={disabled && !on} onClick={() => { setOpen(!open); }}><Eye aria-hidden /></button>
      {open && (
        <div className="sight-menu" role="group" aria-label="What she can see">
          <SightChoices sight={sight} onChosen={() => { setOpen(false); }} />
          <SightNote />
        </div>
      )}
    </div>
  );
}

function SightTile({ kind, sight, label }: { kind: SightKind; sight: SightController; label: string }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const feed = sight.feeds[kind];
  const stream = feed?.stream ?? null;
  const { attach, stop } = sight;
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.srcObject = stream;
    if (stream) void video.play()?.catch(() => {
      if (video.srcObject === stream) setReady(false);
    });
    attach(kind, video);
    return () => { attach(kind, null); video.srcObject = null; };
  }, [attach, kind, stream]);
  const { stop: stopLabel, shown } = CHOICES[kind];
  return (
    <figure className="sight-tile" data-source={feed?.source} data-ready={ready}>
      <video ref={videoRef} autoPlay muted playsInline onPlaying={() => setReady(true)}
        onPause={() => setReady(false)} onWaiting={() => setReady(false)} aria-label={`What ${label} can see: ${shown}`} />
      <figcaption role="status">{sight.delivery ?? (ready ? 'A still goes with your message' : 'Waiting for picture…')}</figcaption>
      <button type="button" className="sight-stop" aria-label={stopLabel} title={stopLabel} onClick={() => { stop(kind); }}><X aria-hidden /></button>
      {kind === 'camera' && sight.canFlip && (
        <button type="button" className="sight-flip" aria-label="Use the other camera" title="Use the other camera" onClick={sight.flip}>
          <SwitchCamera aria-hidden />
        </button>
      )}
    </figure>
  );
}

/** In sight on every view for as long as she can see something. */
export function SightTiles({ sight, label, onLook }: { sight: SightController; label: string; onLook?: (() => void) | undefined }) {
  const on = (['desktop', 'camera'] as const).filter(kind => sight.feeds[kind]);
  return on.length > 0 && (
    <aside className="sight-tiles" aria-label={`What ${label} can see`}>
      {on.map(kind => <SightTile key={kind} kind={kind} sight={sight} label={label} />)}
      {onLook && <button type="button" className="sight-ask" onClick={onLook}>What do you see?</button>}
    </aside>
  );
}
