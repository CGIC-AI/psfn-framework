import { useEffect, useReducer, useState } from 'react';
import type { ClipPlayer, Immersive, SpatialControl, SpatialRail } from '@cgic/psfn-embodiment';
import { useEngine } from './context.js';
import type { Engine, Panel } from './engine.js';
import { title } from './words.js';

/** What the person can work at from inside. Without one of them their hands move her and the things as in real life. */
const MODES: readonly (readonly [Panel, string])[] = [['pose', 'Pose'], ['room', 'Arrange room'], ['motion', 'Motions']];
/** Steps of a motion. */
const SECOND = 60;
const CANNOT = 'This motion cannot be shown right now: the figure cannot be posed, or one of the poses does not fit it.';

/** Shows her motions for the panel in the headset. Null until it is wanted and loaded. */
function usePlayer(engine: Engine, wanted: boolean): ClipPlayer | null {
  const { stage } = engine;
  const [player, setPlayer] = useState<ClipPlayer | null>(null);
  const [, again] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (!stage || !wanted) return;
    let leave: (() => void) | undefined;
    let over = false;
    stage.editing().then(({ clips }) => {
      if (over) return;
      leave = clips.onChange(again);
      setPlayer(clips);
    }, (error: unknown) => { engine.fail(error); });
    return () => { over = true; leave?.(); };
  }, [engine, stage, wanted]);
  return wanted ? player : null;
}

/** Play, stop and a rail for the time of one motion. */
function playback(engine: Engine, player: ClipPlayer | null, chosen: string | null, choose: (id: string) => void): readonly (SpatialControl | SpatialRail)[] {
  const { project, stopped } = engine;
  const { clips = [], poses = new Map() } = project?.world ?? {};
  const state = player?.state ?? null;
  const index = Math.max(0, clips.findIndex(({ id }) => id === (state?.clip ?? chosen)));
  const clip = clips[index];
  if (!player || !clip) return [{ id: 'play', label: clip ? 'Loading' : 'No motion yet', disabled: true, press: () => undefined }];
  const show = (tick: number): boolean => {
    const shown = player.seek(clip, poses, tick);
    if (!shown) engine.fail(new Error(CANNOT));
    return shown;
  };
  const tick = state?.tick ?? 0;
  return [
    { id: 'play', label: state?.playing ? 'Hold' : 'Play', on: state?.playing ?? false, disabled: stopped, press: () => { if (player.state?.playing) player.pause(); else if (player.state || show(0)) player.play(false); } },
    { id: 'end', label: 'End motion', disabled: !state, press: () => { player.stop(); } },
    { id: 'next', label: 'Next motion', disabled: clips.length < 2, press: () => { player.stop(); choose(clips[(index + 1) % clips.length]!.id); } },
    { id: 'time', label: `${title(clip.id)}, ${(tick / SECOND).toFixed(1)} s`, at: tick / clip.duration, slide: (to) => { show(to * clip.duration); } },
  ];
}

/** The way into a headset. It is there only where the browser offers it. */
export function Headset() {
  const engine = useEngine();
  const { stage, stopped, edits, caption, notice, panel } = engine;
  const [immersive, setImmersive] = useState<Immersive | null>(null);
  const [active, setActive] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  useEffect(() => {
    const { xr } = navigator;
    if (!stage || !xr) return;
    let over = false;
    let leave: (() => void) | undefined;
    const prepare = async (): Promise<void> => {
      // Many browsers know of headsets where there is none. Nothing of it is loaded then.
      if (!await xr.isSessionSupported('immersive-vr').catch(() => false) || over) return;
      const found = await stage.immersive();
      if (!await found.supported() || over) return;
      leave = found.onChange(() => {
        setActive(found.active);
        // Who takes the headset off may not come back to this page.
        if (found.away) void engine.edits?.saveNow();
      });
      setImmersive(found);
      setActive(found.active);
    };
    prepare().catch((error: unknown) => { console.error('The way into a headset could not be prepared.', error); });
    return () => { over = true; leave?.(); };
  }, [engine, stage]);
  const player = usePlayer(engine, active && panel === 'motion');
  // Hands in the room want something to take her by. Poses bring handles of their own.
  useEffect(() => {
    if (!active || panel !== 'interact') return;
    stage?.setPosing(true);
    return () => { stage?.setPosing(false); };
  }, [active, panel, stage]);
  const [undoable, redoable] = [edits?.undoable ?? null, edits?.redoable ?? null];
  useEffect(() => {
    if (!active) return;
    // What can always be done in there, such as to recenter, pause and leave, is on that panel anyway.
    immersive?.setPanel({
      // The page itself cannot be read from in there.
      caption: caption ?? notice?.text ?? '',
      controls: [
        ...MODES.map(([mode, label]) => ({ id: mode, label, on: panel === mode, press: () => { engine.choose(panel === mode ? 'interact' : mode); } })),
        ...(panel === 'motion' ? playback(engine, player, chosen, setChosen) : []),
        { id: 'stop', label: stopped ? 'Resume' : 'Stop', on: stopped, press: () => { engine.setStopped(!stopped); } },
        { id: 'undo', label: 'Undo', disabled: undoable === null, press: () => { edits?.undo(); } },
        { id: 'redo', label: 'Redo', disabled: redoable === null, press: () => { edits?.redo(); } },
      ],
    });
  });
  if (!immersive) return null;
  return (
    <div className="group headset">
      <h3>Headset</h3>
      <button type="button" onClick={() => { (active ? immersive.exit() : immersive.enter()).catch((error: unknown) => { engine.fail(error); }); }}>{active ? 'Leave the headset' : 'Step into the room'}</button>
    </div>
  );
}
