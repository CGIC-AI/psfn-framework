import { Camera, GalleryHorizontal, Glasses, ImagePlus, LampFloor, Moon, RotateCcw, RotateCw, ScanFace, Shirt, SlidersHorizontal, Sofa, Sparkles, Spotlight, Sun, Sunset, SwitchCamera, Trash2, X, type LucideIcon } from 'lucide-react';
import { useId, useRef, useState, type ReactNode, type Ref } from 'react';
import { AR_ICON, type QuickLookState } from '../lib/embodiment/quick-look.js';
import '../lib/embodiment/room-photos.css';
import type { PhotoPoseControls } from '../lib/embodiment/photo-poses.js';
import { ROOM_MODES, roomNames, roomHint, type RoomMode } from '../lib/embodiment/room-modes.js';
import type { LiveRoomState } from '../lib/embodiment/live-room.js';
import type { PassthroughState } from '../lib/embodiment/passthrough.js';
import { STAGE_SHOTS, type StageShot } from '../lib/embodiment/framing.js';
import {
  BACKDROP_NAMES, FIGURE_PATH, LIGHT_NAMES, LOOK_NAMES, SHOT_BUTTONS, STAGE_BACKDROPS, STAGE_LIGHTS, STAGE_LOOKS,
  type StageBackdrop, type StageLight, type StageLook, type StageScene,
} from '../lib/embodiment/scene.js';

const BACKDROP_ICONS: Readonly<Record<StageBackdrop, LucideIcon>> = { apartment: Sofa, studio: Spotlight, picture: ImagePlus };
const LIGHT_ICONS: Readonly<Record<StageLight, LucideIcon>> = { day: Sun, sunset: Sunset, evening: LampFloor, night: Moon };
const LOOK_ICONS: Readonly<Record<StageLook, LucideIcon>> = { anime: Sparkles, natural: Camera };

/** A figure, bright as far down as the picture will show her. */
function ShotIcon({ shot }: { shot: StageShot }) {
  const { filled } = SHOT_BUTTONS[shot];
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d={FIGURE_PATH} opacity={0.32} />
      <svg width={24} height={filled} viewBox={`0 0 24 ${filled}`}><path d={FIGURE_PATH} /></svg>
    </svg>
  );
}

/** One question with a few answers, all in sight. */
function Choice<Word extends string>({ title, words, names, icons, chosen, onChoose }: {
  title: string;
  words: readonly Word[];
  names: Readonly<Record<Word, string>>;
  icons: Readonly<Record<Word, LucideIcon>>;
  chosen: Word;
  onChoose: (word: Word) => void;
}) {
  const id = useId();
  return (
    <div className="stage-choice" role="group" aria-labelledby={id}>
      <h3 id={id}>{title}</h3>
      <div>
        {words.map((word) => {
          const Icon: LucideIcon = icons[word];
          return (
            <button type="button" key={word} aria-pressed={word === chosen} onClick={() => { onChoose(word); }}>
              <Icon aria-hidden />
              <span>{names[word]}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

interface Wardrobe {
  readonly options: readonly { id: string; variant?: string; outfit?: string }[];
  readonly problem: string | null;
  readonly worn: string;
  readonly changing: string | null;
  choose: (id: string) => void;
}

function WardrobePicker({ options, worn, changing, choose, problem }: Wardrobe) {
  const selected = options.find(option => option.id === worn) ?? options[0];
  const variants = [...new Set(options.map(option => option.variant))];
  const outfits = options.filter(option => option.variant === selected?.variant);
  const next = options.find(option => option.id === changing);
  return (
    <div className="stage-place stage-wardrobe" role="dialog" aria-label="Wardrobe">
      {variants.length > 1 && <div className="stage-choice stage-outfits" role="group" aria-label="Model" aria-busy={changing !== null}>
        <h3>Model</h3>
        <div>
          {variants.map(variant => {
            const first = options.find(option => option.variant === variant)!;
            const current = selected?.variant === variant;
            return (
              <button type="button" key={first.id} aria-pressed={current} aria-disabled={changing !== null}
                onClick={() => { if (!current && changing === null) choose(first.id); }}>
                <span>{!current && next?.id === first.id ? 'Loading…' : variant ?? 'Original'}</span>
              </button>
            );
          })}
        </div>
      </div>}
      {outfits.length > 1 && <div className="stage-choice stage-outfits" role="group" aria-label="Outfit" aria-busy={changing !== null}>
        <h3>Outfit</h3>
        <div>
          {outfits.map(({ id, outfit }) => (
            <button type="button" key={id} aria-pressed={worn === id} aria-disabled={changing !== null}
              onClick={() => { if (worn !== id && changing === null) choose(id); }}>
              <span>{changing === id ? 'Changing…' : outfit ?? 'Original'}</span>
            </button>
          ))}
        </div>
      </div>}
      {problem && <p role="alert">{problem}</p>}
    </div>
  );
}

const CAMERA_ICONS: Record<RoomMode, LucideIcon> = { live: SwitchCamera, photo: Camera, selfie: ScanFace, scene: GalleryHorizontal };

function BackgroundFile({ input, onPicture }: { input: Ref<HTMLInputElement>; onPicture: (file: File) => void }) {
  return (
    <input ref={input} type="file" accept="image/*" hidden aria-label="Picture for the background"
      onChange={({ currentTarget }) => {
        const file = currentTarget.files?.[0];
        currentTarget.value = '';
        if (file) onPicture(file);
      }} />
  );
}

function PosePicker({ poses }: { poses: PhotoPoseControls }) {
  return (
    <select className="room-pose" aria-label="Photo pose" value={poses.selected}
      onChange={event => { poses.choose(event.currentTarget.value); }}>
      {poses.choices.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
    </select>
  );
}

function PoseMoment({ poses }: { poses: PhotoPoseControls }) {
  if (poses.moment === undefined) return null;
  return (
    <label className="pose-moment">Moment
      <input type="range" min={0} max={100} value={Math.round(poses.moment * 100)}
        onChange={event => { poses.choose(poses.selected, event.currentTarget.valueAsNumber / 100); }} />
    </label>
  );
}

/** What she stands in: the room, its light, and how she is drawn. */
function PlacePanel({ scene, hasPicture, problem, live, poses, onLive, ar, onAR, xr, onXR, onScene, onPicture }: {
  scene: StageScene;
  hasPicture: boolean;
  problem: string | null;
  live: LiveRoomState | null;
  poses: PhotoPoseControls | null;
  onLive: (mode?: RoomMode) => void;
  ar: QuickLookState | null;
  onAR: () => void;
  xr: PassthroughState | null;
  onXR: () => void;
  onScene: (change: Partial<StageScene>) => void;
  onPicture: (file: File) => void;
}): ReactNode {
  const fileRef = useRef<HTMLInputElement>(null);
  const { backdrop, light, look } = scene;
  // A second press on one's own picture is the way to another one.
  const place = (next: StageBackdrop): void => {
    if (next === 'picture' && (!hasPicture || backdrop === 'picture')) fileRef.current?.click();
    else onScene({ backdrop: next });
  };
  return (
    <div className="stage-place" role="dialog" aria-label="Room and light">
      <Choice title="Room" words={STAGE_BACKDROPS} names={BACKDROP_NAMES} icons={BACKDROP_ICONS} chosen={backdrop} onChoose={place} />
      <BackgroundFile input={fileRef} onPicture={onPicture} />
      {problem && <p role="alert">{problem}</p>}
      {live && (!xr || xr.phase === 'ready') && (
        <div className="stage-choice stage-camera" role="group" aria-label="Photos and AR">
          <h3>Photos and AR</h3>
          <div>
            {Object.entries(roomNames(live.native)).map(([mode, name]) => {
              if (live.cameraAvailable === false && mode !== 'scene') return null;
              const Icon = CAMERA_ICONS[mode as RoomMode];
              return <button type="button" key={mode} onClick={() => { onLive(mode as RoomMode); }}>
                <Icon aria-hidden /><span>{name}</span>
              </button>;
            })}
          </div>
          {live.problem && <p role="alert">{live.problem}</p>}
        </div>
      )}
      {ar && !live?.native && (
        <details className="stage-xr stage-floor" onToggle={event => {
          if (!event.currentTarget.open && poses?.selected) poses.choose('');
        }}>
          <summary>Floor placement</summary>
          {poses && <div className="stage-pose">
            <label>AR pose<PosePicker poses={poses} /></label>
            <PoseMoment poses={poses} />
          </div>}
          {ar.href && <a rel="ar" href={ar.href} aria-label="Place on floor"><img src={AR_ICON} alt="" width="24" height="24" /></a>}
          <button type="button" onClick={onAR} disabled={ar.preparing}>
            {ar.preparing ? 'Preparing…' : ar.href ? 'Refresh pose' : 'Prepare AR pose'}
          </button>
          {ar.problem && <p role="alert">{ar.problem}</p>}
        </details>
      )}
      {xr && (
        <div className="stage-xr">
          <button type="button" onClick={onXR} aria-pressed={xr.phase === 'active'}
            disabled={xr.phase === 'starting' || xr.phase === 'ending'}>
            <Glasses aria-hidden />
            {xr.phase === 'active' ? 'Exit XR' : xr.phase === 'starting' ? 'Starting XR…' : xr.phase === 'ending' ? 'Leaving XR…' : 'XR passthrough'}
          </button>
          {xr.problem && <p role="alert">{xr.problem}</p>}
        </div>
      )}
      <Choice title="Light" words={STAGE_LIGHTS} names={LIGHT_NAMES} icons={LIGHT_ICONS} chosen={light} onChoose={(next) => { onScene({ light: next }); }} />
      <Choice title="Look" words={STAGE_LOOKS} names={LOOK_NAMES} icons={LOOK_ICONS} chosen={look} onChoose={(next) => { onScene({ look: next }); }} />
    </div>
  );
}

/** How much of her is in the picture, and what she stands in. On a phone one button opens the shots. */
export function StageControls({ scene, wardrobe, onShot, onCenter, onTracking, onTurn, ...place }: {
  wardrobe?: Wardrobe | null;
  scene: StageScene;
  /** The person has a picture of their own for behind her. */
  hasPicture: boolean;
  /** Why the last choice of a room did not work. */
  problem: string | null;
  live: LiveRoomState | null;
  poses: PhotoPoseControls | null;
  onLive: (mode?: RoomMode) => void;
  ar: QuickLookState | null;
  onAR: () => void;
  xr: PassthroughState | null;
  onXR: () => void;
  onCenter: () => void;
  onTracking: () => void;
  onTurn: (direction: -1 | 0 | 1) => void;
  /** Also called with the shot that is chosen already: the camera then finds its way back to it. */
  onShot: (shot: StageShot) => void;
  onScene: (change: Partial<StageScene>) => void;
  onPicture: (file: File) => void;
}) {
  const [open, setOpen] = useState<'shots' | 'place' | 'wardrobe' | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const wardrobeButton = useRef<HTMLButtonElement>(null);
  const { live, poses } = place;
  if (live && live.phase !== 'ready') {
    const active = live.phase === 'active';
    const { photos, mode = 'live' } = live;
    const names = live.native ? roomNames(true) : ROOM_MODES;
    const action = !active ? 'Cancel' : mode === 'live' ? live.native ? 'Exit AR' : 'Exit overlay' : 'Exit photo mode';
    const waiting = Boolean(live.floor && live.floor.tracking !== 'placed');
    const floorHint = live.floor?.message ?? (live.floor?.tracking === 'failed' ? 'Floor tracking stopped. Reopen the camera.'
      : live.floor?.tracking === 'limited' ? 'Tracking paused. Bring the floor back into view.'
        : waiting ? 'Move your phone slowly over a clear patch of floor.' : undefined);
    const status = photos?.problem ?? live.problem ?? floorHint;
    return (
      <div className="room-ui" role="group" aria-label={names[mode]}>
        <div className="room-bar">
          <button type="button" className="room-exit fades" aria-label={action}
            title={action} onClick={() => { setOpen(null); place.onLive(); }}><X aria-hidden /></button>
          {active && (
            <div className="room-composition fades">
              <label><span>Mode</span>
                <select aria-label="Photo mode" value={mode} disabled={live.switching || photos?.busy || photos?.recording}
                  onChange={event => { place.onLive(event.currentTarget.value as RoomMode); }}>
                  {Object.entries(names).map(([key, name]) => (live.cameraAvailable !== false || key === 'scene')
                    && <option key={key} value={key}>{name}</option>)}
                </select>
              </label>
              {poses && <label><span>Pose</span><PosePicker poses={poses} /></label>}
            </div>
          )}
          {active && (
            <details className="room-menu room-settings fades" name="room-menu">
              <summary aria-label="AR settings" title="AR settings"><SlidersHorizontal aria-hidden /></summary>
              <div className="room-options">
                <button type="button" onClick={onCenter}>Center</button>
                {live.swapSides && <button type="button" onClick={live.swapSides}>Swap sides</button>}
                {mode === 'scene' && <>
                  <select aria-label="Scene background" value={scene.backdrop}
                    onChange={event => { place.onScene({ backdrop: event.currentTarget.value as StageBackdrop }); }}>
                    {STAGE_BACKDROPS.filter(key => key !== 'picture' || place.hasPicture).map(key =>
                      <option key={key} value={key}>{BACKDROP_NAMES[key]}</option>)}
                  </select>
                  <BackgroundFile input={fileRef} onPicture={place.onPicture} />
                  <button type="button" aria-label="Choose scene picture" title="Choose scene picture"
                    onClick={() => { fileRef.current?.click(); }}><ImagePlus aria-hidden /></button>
                  {place.problem && <span role="alert">{place.problem}</span>}
                </>}
                {live.tracking && <button type="button" aria-pressed={live.tracking === 'on'} disabled={live.tracking === 'waiting'} onClick={onTracking}>
                  {live.tracking === 'waiting' ? 'Waiting…' : live.tracking === 'on' ? 'Stop tracking' : 'Follow phone'}
                </button>}
                {poses && <PoseMoment poses={poses} />}
              </div>
            </details>
          )}
        </div>
        {(status || !photos?.selected) &&
          <p role="status" key={mode + live.phase + String(live.switching) + (status ?? photos?.saved ?? '')}
            data-hint={active && !live.switching && !status || undefined}>
            {status ?? photos?.saved ?? (active && !live.switching ? roomHint(mode, Boolean(live.floor)) : 'Opening camera…')}
          </p>}
        {active && !live.switching && <div className="room-dock">
          {photos?.selected && (
            <details className="room-menu room-gallery" name="room-menu">
              <summary aria-label="View photos" title="View photos">
                <img src={photos.selected.href} alt="" /><span>{photos.shots.length}</span>
              </summary>
              <div className="room-photos" role="group" aria-label="Camera photos">
                <div className="room-thumbnails" key={photos.shots.length} aria-live="polite">
                  {photos.shots.map((shot, i) => (
                    <button type="button" key={shot.href} aria-label={`Photo ${photos.shots.length - i}`} aria-pressed={photos.selected === shot}
                      disabled={photos.busy} onClick={() => { photos.select(shot); }}>
                      <img src={shot.href} alt="" />
                    </button>
                  ))}
                </div>
                {photos.share
                  ? <button type="button" onClick={photos.share} disabled={photos.busy}>Share</button>
                  : <a href={photos.selected.href} download={photos.selected.file.name}>Download</a>}
                <button type="button" aria-label="Remove photo" disabled={photos.busy} onClick={photos.remove} title="Remove photo"><Trash2 aria-hidden /></button>
              </div>
            </details>
          )}
          {photos?.toggleRecording && <button type="button" className="room-record"
            aria-label={photos.recording ? 'Stop recording' : 'Record video'} aria-pressed={photos.recording}
            disabled={photos.busy || (waiting && !photos.recording)} onClick={photos.toggleRecording}><span aria-hidden /></button>}
          <div className="room-turns fades" role="group" aria-label="Turn avatar">
            <button type="button" aria-label="Turn left" onClick={() => { onTurn(-1); }}><RotateCcw aria-hidden /></button>
            <button type="button" onClick={() => { onTurn(0); }}>Face me</button>
            <button type="button" aria-label="Turn right" onClick={() => { onTurn(1); }}><RotateCw aria-hidden /></button>
          </div>
          {photos && <button type="button" className="room-shutter" aria-label="Take photo" title="Take photo"
            disabled={waiting || photos.busy} onClick={photos.take}><Camera aria-hidden /></button>}
        </div>}
      </div>
    );
  }
  const toggle = (part: 'shots' | 'place' | 'wardrobe'): void => {
    if (open === 'place' && poses?.selected) poses.choose('');
    setOpen(open === part ? null : part);
  };
  return (
    <div className="stage-controls fades" data-open={open ?? 'nothing'} onKeyDown={(event) => {
      if (event.key !== 'Escape' || !open) return;
      event.preventDefault();
      if (open === 'wardrobe') wardrobeButton.current?.focus();
      toggle(open);
    }}>
      {wardrobe && <button type="button" ref={wardrobeButton} className="stage-wardrobe-toggle" aria-label="Wardrobe" title="Wardrobe"
        aria-expanded={open === 'wardrobe'} onClick={() => { toggle('wardrobe'); }}>
        {open === 'wardrobe' ? <X aria-hidden /> : <Shirt aria-hidden />}
      </button>}
      {wardrobe && open === 'wardrobe' && <WardrobePicker {...wardrobe} />}
      <button type="button" className="stage-place-toggle" aria-label="Room and light" title="Room and light" aria-expanded={open === 'place'}
        onClick={() => { toggle('place'); }}>
        {open === 'place' ? <X aria-hidden /> : <LampFloor aria-hidden />}
      </button>
      {open === 'place' && <PlacePanel scene={scene} {...place} />}
      <button type="button" className="stage-controls-toggle" aria-label="Framing" aria-expanded={open === 'shots'} onClick={() => { toggle('shots'); }}>
        {open === 'shots' ? <X aria-hidden /> : <ShotIcon shot={scene.shot} />}
      </button>
      <div className="stage-shots" role="group" aria-label="How much of the companion to show">
        {STAGE_SHOTS.map(choice => (
          <button type="button" key={choice} aria-label={SHOT_BUTTONS[choice].label} title={SHOT_BUTTONS[choice].label}
            aria-pressed={choice === scene.shot} onClick={() => { onShot(choice); }}>
            <ShotIcon shot={choice} />
          </button>
        ))}
      </div>
    </div>
  );
}
