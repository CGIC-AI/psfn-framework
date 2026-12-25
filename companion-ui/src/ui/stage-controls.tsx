import { Camera, ImagePlus, Shirt, LampFloor, Moon, Sofa, Sparkles, Spotlight, Sun, Sunset, X, type LucideIcon } from 'lucide-react';
import { useId, useRef, useState, type ReactNode } from 'react';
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
  readonly options: readonly { id: string; outfit?: string }[];
  readonly worn: string;
  readonly changing: string | null;
  choose: (id: string) => void;
}

/** What she stands in: the room, its light, and how she is drawn. */
function PlacePanel({ scene, wardrobe, hasPicture, problem, onScene, onPicture }: {
  wardrobe: Wardrobe | null;
  scene: StageScene;
  hasPicture: boolean;
  problem: string | null;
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
      <input ref={fileRef} type="file" accept="image/*" hidden aria-label="Picture for the background"
        onChange={({ currentTarget }) => {
          const file = currentTarget.files?.[0];
          currentTarget.value = '';
          if (file) onPicture(file);
        }} />
      {problem && <p role="alert">{problem}</p>}
      <Choice title="Light" words={STAGE_LIGHTS} names={LIGHT_NAMES} icons={LIGHT_ICONS} chosen={light} onChoose={(next) => { onScene({ light: next }); }} />
      <Choice title="Look" words={STAGE_LOOKS} names={LOOK_NAMES} icons={LOOK_ICONS} chosen={look} onChoose={(next) => { onScene({ look: next }); }} />
      {wardrobe && <div className="stage-choice stage-outfits" role="group" aria-label="Outfit" aria-busy={wardrobe.changing !== null}>
        <h3>Outfit</h3>
        <div>
          {wardrobe.options.map(({ id, outfit }) => (
            <button type="button" key={id} aria-pressed={wardrobe.worn === id} disabled={wardrobe.changing !== null}
              onClick={() => { if (wardrobe.worn !== id) wardrobe.choose(id); }}>
              <Shirt aria-hidden />
              <span>{wardrobe.changing === id ? 'Changing…' : outfit ?? 'Original'}</span>
            </button>
          ))}
        </div>
      </div>}
    </div>
  );
}

/** How much of her is in the picture, and what she stands in. On a phone one button opens the shots. */
export function StageControls({ scene, onShot, ...place }: {
  wardrobe: Wardrobe | null;
  scene: StageScene;
  /** The person has a picture of their own for behind her. */
  hasPicture: boolean;
  /** Why the last choice of a room did not work. */
  problem: string | null;
  /** Also called with the shot that is chosen already: the camera then finds its way back to it. */
  onShot: (shot: StageShot) => void;
  onScene: (change: Partial<StageScene>) => void;
  onPicture: (file: File) => void;
}) {
  const [open, setOpen] = useState<'shots' | 'place' | null>(null);
  const toggle = (part: 'shots' | 'place'): void => { setOpen(open === part ? null : part); };
  return (
    <div className="stage-controls" data-open={open ?? 'nothing'} onKeyDown={(event) => { if (event.key === 'Escape') setOpen(null); }}>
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
