import { X } from 'lucide-react';
import { useState } from 'react';
import { STAGE_SHOTS, type StageShot } from '../lib/embodiment/framing.js';
import { FIGURE_PATH, SHOT_BUTTONS } from '../lib/embodiment/scene.js';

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

/** How much of her is in the picture. On a phone one button opens the others. */
export function StageControls({ shot, onShot }: {
  shot: StageShot;
  /** Also called with the shot that is chosen already: the camera then finds its way back to it. */
  onShot: (shot: StageShot) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="stage-controls" data-open={open}>
      <button type="button" className="stage-controls-toggle" aria-label="Framing" aria-expanded={open} onClick={() => { setOpen(!open); }}>
        {open ? <X aria-hidden /> : <ShotIcon shot={shot} />}
      </button>
      <div className="stage-shots" role="group" aria-label="How much of the companion to show">
        {STAGE_SHOTS.map(choice => (
          <button type="button" key={choice} aria-label={SHOT_BUTTONS[choice].label} title={SHOT_BUTTONS[choice].label}
            aria-pressed={choice === shot} onClick={() => { onShot(choice); }}>
            <ShotIcon shot={choice} />
          </button>
        ))}
      </div>
    </div>
  );
}
