import { useState } from 'react';
import { useEngine } from './context.js';
import { title } from './words.js';

/** Somebody new is on the stage. Nothing of her is kept before the person says so. */
export function PreviewPanel() {
  const engine = useEngine();
  const { candidate: { title: name, notes }, lacks, abilities } = engine.preview!;
  const busy = engine.progress !== null;
  const [mayShare, setMayShare] = useState(false);
  const can = abilities ? [
    abilities.poses ? 'It can be posed.' : 'It cannot be posed, because limbs are missing in its skeleton.',
    abilities.travels ? 'It can walk, sit and stand.' : 'It cannot walk.',
    abilities.calm ? 'It keeps still, so it makes no gestures now.' : abilities.gestures.length > 0 ? `Gestures: ${abilities.gestures.map(title).join(', ')}.` : 'It has no gestures.',
  ] : ['It has no skeleton that could be moved. It can only be looked at.'];
  return (
    <section className="panel" aria-label="Preview">
      <h2>{title(name)}</h2>
      <p className="soft">This is only a preview. Nothing is saved yet.</p>
      <h3>What this figure can do</h3>
      <ul>{can.map(line => <li key={line}>{line}</li>)}</ul>
      {abilities && lacks.length > 0 && <><h3>What it has to do without</h3><ul>{lacks.map(line => <li key={line}>{title(line.split(':')[0]!)}{line.includes(':') && `:${line.split(':').slice(1).join(':')}`}</li>)}</ul></>}
      <h3>Who made it</h3>
      <ul>{notes.map(line => <li key={line}>{line}</li>)}</ul>
      <label className="check"><input type="checkbox" checked={mayShare} onChange={({ target }) => { setMayShare(target.checked); }} /><span>I may pass these files on. Without this an exported world only names them.</span></label>
      <div className="row">
        <button type="button" className="main" disabled={busy} onClick={() => { void engine.accept(mayShare); }}>Keep it</button>
        <button type="button" disabled={busy} onClick={() => { void engine.takeBack(); }}>Take back</button>
      </div>
    </section>
  );
}
