import { useCallback, useEffect, useState } from 'react';
import type { Arrival, WorldEntry } from '@cgic/psfn-embodiment/worlds';
import { useEngine } from './context.js';
import { Arrived, ImportFigure, ImportWorld } from './imports.js';
import { said, worldTitle } from './words.js';

interface Kept { readonly saved: readonly WorldEntry[]; readonly arrived: readonly string[] }

export function Worlds({ close }: { readonly close: () => void }) {
  const engine = useEngine();
  const { store, project, progress, leaving, noPicture } = engine;
  // A question to the person waits just for what can be done here.
  const busy = progress !== null && leaving === null;
  const [kept, setKept] = useState<Kept | null>(null);
  const [space, setSpace] = useState<string | null>(null);
  const [asked, setAsked] = useState<{ readonly id: string; readonly to: 'rename' | 'remove' } | null>(null);
  const [arrival, setArrival] = useState<Arrival | null>(null);
  const look = useCallback(async () => {
    if (!store) return;
    setKept(await store.worlds());
    const { usage = 0, quota = 0 } = await navigator.storage?.estimate?.() ?? {};
    if (quota > 0) setSpace(`${megabytes(usage)} used of ${megabytes(quota)} that this browser offers.`);
  }, [store]);
  const open = project?.id;
  // Nothing is saved or opened any more while a name is looked for.
  useEffect(() => { if (!busy) look().catch((error: unknown) => { engine.fail(error); }); }, [look, open, busy, engine]);
  if (!store) return <p>This browser keeps no worlds. That can be because of a private window.</p>;
  const leave = (task: Promise<unknown>): void => { close(); void task; };
  return (
    <section>
      <h2>Your worlds</h2>
      {kept?.saved.length === 0 && <p className="soft">There are none yet.</p>}
      <ul className="worlds">
        {kept?.saved.map(({ id, name: given }) => {
          const here = id === open;
          const name = worldTitle(id, given);
          return (
            <li key={id} data-open={here ? '' : undefined}>
              <span className="name"><strong>{name}</strong>{here && <small>Open now</small>}</span>
              <span className="row">
                {!here && !noPicture && <button type="button" aria-label={`Open ${name}`} onClick={() => { leave(engine.open(id)); }}>Open</button>}
                <button type="button" aria-label={`Export ${name}`} onClick={() => { leave(engine.exportWorld(id)); }}>Export</button>
                <button type="button" aria-label={`Rename ${name}`} disabled={here && project?.status === 'readOnly'} onClick={() => { setAsked({ id, to: 'rename' }); }}>Rename</button>
                {!here && <button type="button" aria-label={`Remove ${name}`} onClick={() => { setAsked({ id, to: 'remove' }); }}>Remove</button>}
              </span>
              {asked?.id === id && asked.to === 'remove' && (
                <div className="question" role="group" aria-label={`Remove ${name}?`}>
                  <p>Remove {name} from this device? This cannot be taken back. An export would keep it.</p>
                  <div className="row">
                    <button type="button" className="danger" onClick={() => { setAsked(null); engine.remove(id).then(look).catch((error: unknown) => { engine.fail(error); }); }}>Remove it</button>
                    <button type="button" autoFocus onClick={() => { setAsked(null); }}>Keep it</button>
                  </div>
                </div>
              )}
              {asked?.id === id && asked.to === 'rename' && (
                <form className="question" onSubmit={(event) => {
                  event.preventDefault();
                  const wanted = String(new FormData(event.currentTarget).get('name'));
                  setAsked(null);
                  void engine.rename(id, wanted);
                }}>
                  <label className="field"><span>New name for {name}</span><input name="name" defaultValue={name} required maxLength={64} autoFocus autoComplete="off" /></label>
                  <div className="row"><button type="submit" className="main">Rename</button><button type="button" onClick={() => { setAsked(null); }}>Cancel</button></div>
                </form>
              )}
            </li>
          );
        })}
      </ul>
      {space && <p className="soft">{space}</p>}
      {kept && kept.arrived.length > 0 && (
        <>
          <h3>Imported and not opened yet</h3>
          <ul className="worlds">
            {kept.arrived.map(id => <li key={id}><span className="name"><strong>{worldTitle(id)}</strong></span><button type="button" aria-label={`Look into ${worldTitle(id)}`} onClick={() => { store.arrival(id).then(setArrival, (error: unknown) => { engine.fail(new Error(said(error))); }); }}>Look into it</button></li>)}
          </ul>
          {arrival && <Arrived arrival={arrival} change={(next) => { setArrival(next); look().catch((error: unknown) => { engine.fail(error); }); }} />}
        </>
      )}
      <h3>Something new</h3>
      <div className="choices" onChange={({ target }) => { if (target instanceof HTMLInputElement && target.accept !== '.zip,application/zip') close(); }}>
        {!noPicture && <ImportFigure />}
        <ImportWorld />
      </div>
    </section>
  );
}

const megabytes = (bytes: number): string => (bytes > 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.ceil(bytes / 1e6)} MB`);
