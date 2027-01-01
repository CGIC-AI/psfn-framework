import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useEngine } from './context.js';
import { Panels } from './panels.js';
import type { Panel } from './engine.js';
import { Headset } from './headset.js';
import { Icon, type IconName } from './icons.js';
import type { Section } from './more.js';
import { Toolbar } from './toolbar.js';
import { STATUS, worldTitle } from './words.js';

const PANELS: readonly (readonly [Panel & IconName, string])[] = [['interact', 'Interact'], ['pose', 'Pose'], ['room', 'Room'], ['motion', 'Motion'], ['look', 'Look']];

/** The stage with its controls. `children` takes the place of the panel, for as long as somebody new is only a preview. */
export function Workspace({ onMore, children }: { readonly onMore: (section: Section) => void; readonly children?: ReactNode }) {
  const engine = useEngine();
  const { project, panel, caption, settings: { captions }, canvas, noPicture } = engine;
  const called = project && worldTitle(project.id, project.world.snapshot.name);
  const [open, setOpen] = useState(true);
  const place = useRef<HTMLDivElement>(null);
  // The canvas outlives the page parts around it, so that her picture is never made anew.
  useEffect(() => { place.current!.prepend(canvas); return () => { canvas.remove(); }; }, [canvas]);
  const shown = open || Boolean(children);
  return (
    <div className="workspace" data-open={shown ? '' : undefined}>
      <header className="bar">
        <button type="button" className="world" onClick={() => { onMore('worlds'); }} aria-label={called ? `Worlds. ${called} is open` : 'Worlds'}>
          <strong>{called && !children ? called : 'Preview'}</strong><Icon name="down" />
        </button>
        {project && !children && (
          <>
            <span className="status" role="status" aria-label="Save status" data-state={project.status}>{STATUS[project.status]}</span>
            {(project.status === 'dirty' || project.status === 'failed') && <button type="button" className="plain save" onClick={() => { void project.saveNow(); }}>Save now</button>}
            {project.status === 'readOnly' && engine.lookingOnly && <button type="button" className="plain save" onClick={() => { engine.lookOnly(false); }}>Choose</button>}
          </>
        )}
        <button type="button" className="plain more" aria-label="Settings and more" onClick={() => { onMore('settings'); }}><Icon name="more" /></button>
      </header>
      {!children && (
        <nav className="modes" aria-label="Modes">
          {PANELS.map(([id, label]) => (
            <button
              key={id} type="button" aria-pressed={panel === id} aria-expanded={panel === id && open} aria-controls="inspector"
              onClick={() => { if (panel === id) setOpen(!open); else { engine.choose(id); setOpen(true); } }}
            ><Icon name={id} /><span>{label}</span></button>
          ))}
        </nav>
      )}
      <main className="stage" ref={place}>
        {noPicture && <p className="empty">There is no picture, because this browser cannot draw in 3D right now.</p>}
        {captions && <p className="caption" role="status" aria-label="Caption">{caption}</p>}
        <Toolbar />
      </main>
      <aside key={children ? 'preview' : panel} className="inspector" id="inspector" aria-label={children ? 'Preview' : `${PANELS.find(([id]) => id === panel)![1]} panel`} hidden={!shown}>
        {children ?? (project && <><Panels panel={panel} project={project} /><Headset /></>)}
      </aside>
    </div>
  );
}
