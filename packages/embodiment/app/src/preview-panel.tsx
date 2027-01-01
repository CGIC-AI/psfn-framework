import { useState } from 'react';
import { useEngine } from './context.js';
import { title } from './words.js';

/** Somebody new is on the stage. Nothing of her is kept before the person says so. */
export function PreviewPanel() {
  const engine = useEngine();
  const { candidate: { title: name, notes, world }, lacks, abilities } = engine.preview!;
  const busy = engine.progress !== null;
  const [mayShare, setMayShare] = useState(world.files.every(file => file.mayShare));
  const can = abilities ? [
    abilities.poses ? 'She can be posed.' : 'She cannot be posed, because limbs are missing in her skeleton.',
    abilities.travels ? 'She can walk, sit and stand.' : 'She cannot walk.',
    abilities.calm ? 'She keeps still, so she makes no gestures now.' : abilities.gestures.length > 0 ? `Gestures: ${abilities.gestures.map(title).join(', ')}.` : 'She has no gestures.',
  ] : ['She has no skeleton that could be moved. She can only be looked at.'];
  return (
    <section className="panel" aria-label="Preview">
      <h2>{title(name)}</h2>
      <p className="soft">This is only a preview. Nothing is saved yet.</p>
      <h3>What she can do</h3>
      <ul>{can.map(line => <li key={line}>{line}</li>)}</ul>
      {abilities && lacks.length > 0 && <><h3>What she has to do without</h3><ul>{lacks.map(line => <li key={line}>{title(line.split(':')[0]!)}{line.includes(':') && `:${line.split(':').slice(1).join(':')}`}</li>)}</ul></>}
      <h3>Who made her</h3>
      <ul>{notes.map(line => <li key={line}>{line}</li>)}</ul>
      <label className="check"><input type="checkbox" checked={mayShare} onChange={({ target }) => { setMayShare(target.checked); }} /><span>I may pass her files on. Without this an exported world only names them.</span></label>
      <div className="row">
        <button type="button" className="main" disabled={busy} onClick={() => { void engine.accept(mayShare); }}>Keep her</button>
        <button type="button" disabled={busy} onClick={() => { void engine.takeBack(); }}>Take back</button>
      </div>
    </section>
  );
}
