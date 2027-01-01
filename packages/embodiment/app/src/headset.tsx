import { useEffect, useState } from 'react';
import type { Immersive } from '@cgic/psfn-embodiment';
import { useEngine } from './context.js';

/** The way into a headset. It is there only where the browser offers it. */
export function Headset() {
  const engine = useEngine();
  const { stage, stopped, edits, caption, panel } = engine;
  const [immersive, setImmersive] = useState<Immersive | null>(null);
  const [active, setActive] = useState(false);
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
      leave = found.onChange(() => { setActive(found.active); });
      setImmersive(found);
      setActive(found.active);
    };
    prepare().catch((error: unknown) => { console.error('The way into a headset could not be prepared.', error); });
    return () => { over = true; leave?.(); };
  }, [stage]);
  const [undoable, redoable] = [edits?.undoable ?? null, edits?.redoable ?? null];
  useEffect(() => {
    if (!active) return;
    // Recenter, pause and exit are on that panel anyway.
    immersive?.setPanel({
      caption: caption ?? '',
      controls: [
        { id: 'pose', label: 'Pose her', on: panel === 'pose', press: () => { engine.choose(panel === 'pose' ? 'interact' : 'pose'); } },
        { id: 'stop', label: stopped ? 'Resume' : 'Stop', on: stopped, press: () => { engine.setStopped(!stopped); } },
        { id: 'undo', label: 'Undo', disabled: undoable === null, press: () => { edits?.undo(); } },
        { id: 'redo', label: 'Redo', disabled: redoable === null, press: () => { edits?.redo(); } },
      ],
    });
  }, [active, caption, engine, immersive, panel, edits, redoable, stopped, undoable]);
  if (!immersive) return null;
  const enter = (): Promise<void> => {
    // Her room is arranged and her motions are made on the flat page only.
    if (panel === 'room' || panel === 'motion') engine.choose('interact');
    return immersive.enter();
  };
  return (
    <div className="group headset">
      <h3>Headset</h3>
      <button type="button" onClick={() => { (active ? immersive.exit() : enter()).catch((error: unknown) => { engine.fail(error); }); }}>{active ? 'Leave the headset' : 'Step into her room'}</button>
    </div>
  );
}
