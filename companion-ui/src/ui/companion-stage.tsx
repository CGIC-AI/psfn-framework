import type { SpeechSource } from '../lib/embodiment/mouth.js';
import { useEffect, useRef, useState } from 'react';
import { preferredModel, showAvatar, wardrobe } from '../lib/embodiment/avatar-source.js';
import type { BodyRegion, EmbodimentStage, TurnState } from '../lib/embodiment/index.js';
import type { LiveRoomState } from '../lib/embodiment/live-room.js';
import type { PhotoPoseControls } from '../lib/embodiment/photo-poses.js';
import { roomLabel } from '../lib/embodiment/room-modes.js';
import type { QuickLookState } from '../lib/embodiment/quick-look.js';
import type { PassthroughState } from '../lib/embodiment/passthrough.js';
import { AvatarModelError } from '../lib/embodiment/model-file.js';
import { leftOf, type ArrivedMovement } from '../lib/embodiment/movements.js';
import { BACKDROP_NAMES, type StageFraming, type StageScene } from '../lib/embodiment/scene.js';
import type { TouchStimulusKind } from '../lib/touch-interactions.js';
import { TOUCH_REACTIONS } from '../lib/touch-reactions.js';
import { fullScreen } from '../lib/full-screen.js';
import { StageControls } from './stage-controls.js';
import type { OwnAvatar } from './use-companion-avatar.js';
import '../styles/companion-stage.css';

type Status = { readonly phase: 'loading'; readonly percent: number }
  | { readonly phase: 'ready' | 'interrupted' }
  | { readonly phase: 'failed'; readonly message: string };

/** Her body on the page: loads the stage when it is needed and hands on what the conversation knows. */
export function CompanionStage({
  hud = false, avatar, modelId, onModel, label, active, animated, scene, picture, turn, movements, touch, voice, onScene, onPicture, onShown, onFramed, onTouch, onRoomActive, onOtherAppearance,
}: {
  hud?: boolean;
  /** Her own avatar, or a file chosen on this device. */
  avatar: OwnAvatar | File;
  modelId?: string | undefined;
  onModel?: ((id: string) => void) | undefined;
  label: string;
  active: boolean;
  animated: boolean;
  scene: StageScene;
  /** The person's own picture for behind her; undefined while it is looked for. */
  picture: Blob | null | undefined;
  turn: TurnState;
  /** What the gateway says her body does, in the order it came. */
  movements: readonly ArrivedMovement[];
  /** The touch she has just felt here. */
  touch: { readonly kind: TouchStimulusKind } | null;
  voice: SpeechSource | null;
  onScene: (change: Partial<StageScene>) => void;
  /** A file to put behind her; fails when it is no picture. */
  onPicture: (file: File) => Promise<void>;
  /** Whether somebody can see her here now. */
  onShown: (shown: boolean) => void;
  /** How the picture shows her now, also after somebody has moved the camera or asked for less motion. */
  onFramed: (framing: StageFraming) => void;
  /** Returns true to keep the stroke; otherwise it turns the view. */
  onTouch: (region: BodyRegion, event: PointerEvent) => boolean;
  onRoomActive?: ((active: boolean) => void) | undefined;
  onOtherAppearance: () => void;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const tell = useRef({ onFramed, onTouch, onRoomActive, onOtherAppearance, modelId, onModel });
  tell.current = { onFramed, onTouch, onRoomActive, onOtherAppearance, modelId, onModel };
  const [stage, setStage] = useState<EmbodimentStage | null>(null);
  const [status, setStatus] = useState<Status>({ phase: 'loading', percent: 0 });
  const [live, setLive] = useState<LiveRoomState | null>(null);
  const [poses, setPoses] = useState<PhotoPoseControls | null>(null);
  const [ar, setAR] = useState<QuickLookState | null>(null);
  const [xr, setXr] = useState<PassthroughState | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);
  const [worn, setWorn] = useState<string | null>(null);
  const [changing, setChanging] = useState<string | null>(null);
  const [outfitError, setOutfitError] = useState<string | null>(null);
  const change = useRef<((id: string) => void) | null>(null);
  const outfits = stage && !(avatar instanceof File) ? wardrobe(avatar.manifest, stage.deviceClass) : [];
  const { shot, backdrop, light, look, quality } = scene;
  const own = backdrop === 'picture' ? picture : null;

  useEffect(() => {
    const life = new AbortController();
    let wearing = new AbortController();
    let pending: AbortController | null = null;
    setWorn(null);
    setChanging(null);
    setOutfitError(null);
    // A canvas that has given up its graphics context never draws again, so every stage gets a new one.
    const canvas = document.createElement('canvas');
    canvas.tabIndex = hud ? -1 : 0;
    canvas.setAttribute('role', 'img');
    canvas.addEventListener('contextmenu', (event) => { event.preventDefault(); });
    frameRef.current?.append(canvas);
    let created: EmbodimentStage | null = null;
    let shown = false;
    let interrupted = false;
    const report = (next: Status): void => { if (!life.signal.aborted) setStatus(next); };
    // One file may have failed while others are still arriving.
    const progress = (share: number): void => {
      const percent = Math.floor(share * 100);
      if (!life.signal.aborted) setStatus(current => current.phase === 'loading' && current.percent !== percent ? { phase: 'loading', percent } : current);
    };
    const fail = (error: unknown): void => {
      if (life.signal.aborted) return;
      if (hud) return tell.current.onOtherAppearance();
      report({ phase: 'failed', message: error instanceof AvatarModelError ? error.message : `${label} could not be shown in 3D.` });
    };
    setLive(null);
    setPoses(null);
    setAR(null);
    setXr(null);
    report({ phase: 'loading', percent: 0 });
    // Keeps three.js out of the bundle that opens the chat.
    import('../lib/embodiment/index.js').then(async ({ createEmbodimentStage }) => {
      if (life.signal.aborted) return;
      created = createEmbodimentStage(canvas, {
        quality, hud,
        onTouch: (region, event) => tell.current.onTouch(region, event),
        onFramed: (next) => { tell.current.onFramed(next); },
        onInterrupted: (now) => {
          interrupted = now;
          report(now ? { phase: 'interrupted' } : shown ? { phase: 'ready' } : { phase: 'loading', percent: 100 });
        },
        onFailed: fail,
        onLiveRoom: next => {
          if (next.phase !== 'active') tell.current.onRoomActive?.(next.phase === 'opening');
          if (!life.signal.aborted) setLive(next);
        },
        onQuickLook: setAR,
        onPhotoPoses: setPoses,
        onPassthrough: setXr,
      });
      setStage(created);
      if (avatar instanceof File) await created.load({ data: avatar }, life.signal);
      else {
        const current = created;
        const dress = (load: AbortController, modelId?: string) => showAvatar(current, avatar.source, avatar.manifest, {
          signal: load.signal, onProgress: progress, modelId,
        });
        const saved = preferredModel(avatar.manifest, current.deviceClass, tell.current.modelId);
        const original = wardrobe(avatar.manifest, current.deviceClass)[0];
        try {
          await dress(wearing, saved);
          if (life.signal.aborted) return;
          if (saved) setWorn(saved);
        } catch (error) {
          if (life.signal.aborted || !saved || saved === original?.id) throw error;
          wearing.abort();
          wearing = new AbortController();
          await dress(wearing);
          if (life.signal.aborted) return;
          setOutfitError('The saved look could not load. Showing the original model.');
        }
        // Keep the old model and its remaining motion downloads alive until
        // the replacement has loaded and the stage has swapped the two.
        change.current = (id) => {
          if (pending) return;
          setChanging(id);
          setOutfitError(null);
          const next = pending = new AbortController();
          dress(next, id).then(() => {
            if (life.signal.aborted) return;
            wearing.abort();
            wearing = next;
            setWorn(id);
            tell.current.onModel?.(id);
          }, () => {
            next.abort();
            if (!life.signal.aborted) setOutfitError('Could not change outfits. Try again.');
          }).finally(() => {
            pending = null;
            if (!life.signal.aborted) setChanging(null);
          });
        };
      }
      shown = true;
      if (!interrupted) report({ phase: 'ready' });
    }).catch(fail);
    return () => {
      life.abort();
      change.current = null;
      pending?.abort();
      wearing.abort();
      created?.dispose();
      setStage(null);
      canvas.remove();
    };
  }, [avatar, quality, attempt, hud]);

  const inRoom = live?.phase === 'active';
  useEffect(() => {
    const host = frameRef.current?.closest<HTMLElement>('.app-shell');
    if (inRoom && stage && host) return fullScreen.forCamera(host, stage.closeLiveRoom);
  }, [inRoom, stage]);

  useEffect(() => {
    frameRef.current?.querySelector('canvas')?.setAttribute('aria-label',
      hud ? `${label} in 3D` : live?.phase === 'active' ? roomLabel(label, live.mode, live.native) : `${label} in 3D. Drag to look around, pinch or scroll to come closer. Arrow keys, plus and minus do the same.`);
  }, [label, stage, live?.phase, live?.mode, live?.native, hud]);
  useEffect(() => { stage?.setLight(light); }, [stage, light]);
  useEffect(() => { stage?.setLook(look); }, [stage, look]);
  useEffect(() => {
    if (hud || !stage || own === undefined) return;
    let current = true;
    setProblem(null);
    // What stood there before stays when the new one cannot be shown.
    stage.setBackdrop(backdrop, own ?? undefined).catch(() => {
      if (current) setProblem(`${BACKDROP_NAMES[backdrop]} could not be loaded. Try again in a moment.`);
    });
    return () => { current = false; };
  }, [stage, backdrop, own, hud]);
  useEffect(() => { stage?.setTurn(turn); }, [stage, turn]);
  useEffect(() => { stage?.setSpeech(voice); }, [stage, voice]);
  useEffect(() => { stage?.setPaused(!active); }, [stage, active]);
  useEffect(() => { stage?.setStill(!animated); }, [stage, animated]);
  const ready = status.phase === 'ready';
  useEffect(() => {
    if (!ready || !active) return;
    // Behind another page or a locked screen nobody sees her.
    const look = (): void => { onShown(xr?.visible ?? !document.hidden); };
    look();
    document.addEventListener('visibilitychange', look);
    return () => {
      document.removeEventListener('visibilitychange', look);
      onShown(false);
    };
  }, [ready, active, onShown, xr?.visible]);
  // The stage ignores what it has acted out before.
  useEffect(() => { if (ready) for (const action of leftOf(movements)) stage?.act(action); }, [stage, movements, ready, worn]);
  useEffect(() => { if (ready && touch) stage?.react(TOUCH_REACTIONS[touch.kind]); }, [stage, touch, ready]);
  useEffect(() => {
    const frame = frameRef.current;
    if (!stage || !frame) return;
    // The padding of the frame is what the page covers with its own controls; the picture runs under it.
    const fit = (): void => {
      const { paddingTop, paddingBottom } = getComputedStyle(frame);
      const height = frame.clientHeight || 1;
      stage.setShot(shot, { top: Number.parseFloat(paddingTop) / height || 0, bottom: Number.parseFloat(paddingBottom) / height || 0 });
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(frame);
    return () => { observer.disconnect(); };
  }, [stage, shot]);

  return (
    <section className="companion-stage" data-phase={status.phase} data-floor={live?.floor?.tracking} aria-label={`${label} 3D avatar`}>
      <div className="companion-stage-frame" ref={frameRef} />
      {status.phase === 'loading' && (
        <div className="companion-stage-notice" role="status">
          <span className="companion-stage-glow" aria-hidden />
          <p>{status.percent < 100 ? `${label} is on the way…` : 'Almost there…'}</p>
          <progress max={100} value={status.percent} aria-label="Loading" />
        </div>
      )}
      {status.phase === 'interrupted' && <div className="companion-stage-notice" role="status"><p>The picture was interrupted. One moment…</p></div>}
      {status.phase === 'failed' && (
        <div className="companion-stage-notice" role="alert">
          <p>{status.message}</p>
          <div className="companion-stage-choices">
            <button type="button" onClick={() => { setAttempt(attempt + 1); }}>Try again</button>
            <button type="button" onClick={onOtherAppearance}>Choose another appearance</button>
          </div>
        </div>
      )}
      {ready && !hud && (
        <StageControls live={live} poses={poses} onLive={mode => { stage?.toggleLiveRoom(mode); }} onCenter={() => { stage?.centerLiveRoom(); }}
          onTurn={direction => { stage?.turnInRoom(direction); }} onTracking={() => { stage?.toggleRoomTracking(); }}
          scene={scene} ar={ar} onAR={() => { stage?.prepareQuickLook(); }}
          xr={xr} onXR={() => { stage?.togglePassthrough(); }} hasPicture={Boolean(picture)} problem={problem} onScene={onScene}
          wardrobe={outfits.length > 1 ? {
            options: outfits, problem: outfitError, worn: worn ?? outfits[0]!.id, changing, choose: id => change.current?.(id),
          } : null}
          onShot={(next) => { if (next === shot) stage?.resetView(); else onScene({ shot: next }); }}
          onPicture={(file) => {
            setProblem(null);
            onPicture(file).catch(() => { setProblem('This file could not be read as a picture.'); });
          }} />
      )}
    </section>
  );
}
