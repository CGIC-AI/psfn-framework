import { useEffect, useRef, useState } from 'react';
import { useEngine } from './context.js';
import type { Resumable } from './engine.js';
import { Icon } from './icons.js';
import { ImportFigure, ImportWorld } from './imports.js';
import type { Section } from './more.js';
import picture from './start.webp';
import { worldTitle } from './words.js';

export function Start({ onMore }: { readonly onMore: (section: Section) => void }) {
  const engine = useEngine();
  const { noPicture, resumable, starting, progress } = engine;
  const busy = progress !== null;
  return (
    <main className="start">
      <header>
        <h1>Embodiment</h1>
        <p>A figure in a room of its own. Pose it, furnish the room, and let it move. Everything stays on this device.</p>
      </header>
      <Welcome />
      {noPicture && (
        <section className="notice problem" role="alert">
          <p>This browser cannot draw in 3D right now, so nobody can be shown. A current Chrome, Edge, Firefox or Safari with graphics acceleration can. Your worlds are safe, and can be exported here.</p>
        </section>
      )}
      <fieldset className="choices" disabled={busy || starting}>
        <legend className="hidden">How to begin</legend>
        {resumable && <Resume resumable={resumable} />}
        {!noPicture && (
          <button type="button" className={resumable ? 'card' : 'card first'} onClick={() => { void engine.trySample(); }}>
            <Icon name="figure" /><span><strong>Try the sample</strong><small>A figure with clothes, motions and a furnished room</small></span>
          </button>
        )}
        {!noPicture && <ImportFigure />}
        <ImportWorld />
      </fieldset>
      <nav className="row" aria-label="More">
        <button type="button" className="plain" onClick={() => { onMore('worlds'); }}>Worlds</button>
        <button type="button" className="plain" onClick={() => { onMore('settings'); }}>Settings</button>
        <button type="button" className="plain" onClick={() => { onMore('diagnostics'); }}>Diagnostics</button>
      </nav>
    </main>
  );
}

/** The sample in its room: a picture of it at once, and the living one in the same place as soon as it is there. */
function Welcome() {
  const { canvas, noPicture, welcomes } = useEngine();
  const place = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (noPicture) return;
    place.current!.prepend(canvas);
    return () => { canvas.remove(); };
  }, [canvas, noPicture]);
  return (
    <div className="welcome" data-alive={welcomes ? '' : undefined} inert aria-hidden="true">
      <div ref={place}><img src={picture} width={768} height={896} alt="" /></div>
    </div>
  );
}

function Resume({ resumable }: { readonly resumable: NonNullable<Resumable> }) {
  const engine = useEngine();
  const [asked, setAsked] = useState(false);
  const { id, found } = resumable;
  const name = worldTitle(id, found.state === 'ready' ? found.saved.world.snapshot.name : undefined);
  if (found.state === 'ready') {
    if (engine.noPicture) return null;
    return (
      <button type="button" className="card first" onClick={() => { void engine.open(id); }}>
        <Icon name="play" /><span><strong>Resume {name}</strong><small>Saved {when(found.saved.savedAt)}</small></span>
      </button>
    );
  }
  if (found.state === 'newer') {
    return (
      <section className="card still"><Icon name="world" /><span>
        <strong>{name} needs a newer app</strong><small>A later version has written it. Nothing here changes it.</small>
        <button type="button" onClick={() => { void engine.exportWorld(id); }}>Export it</button>
      </span></section>
    );
  }
  const { prior } = found;
  return (
    <section className="card still"><Icon name="undo" /><span>
      <strong>The last save of {name} is damaged</strong>
      <small>{prior ? `The one before is whole. It was saved ${when(prior.savedAt)}.` : 'There is no older one that could be read.'}</small>
      {prior && !asked && <button type="button" onClick={() => { setAsked(true); void engine.recover(id, found); }}>Open the one before</button>}
    </span></section>
  );
}

const when = (time: number): string => new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(time);
