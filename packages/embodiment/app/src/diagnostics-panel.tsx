import { useEffect, useState } from 'react';
import { measureStage } from '@cgic/psfn-embodiment';
import { useEngine } from './context.js';
import { report } from './diagnostics.js';

/** So many pictures are remembered, about four seconds of them. */
const PICTURES = 240;
const SHOW_MS = 500;

/** Counts pictures while somebody looks at the numbers, and at no other time. */
export function Diagnostics() {
  const engine = useEngine();
  const [lines, setLines] = useState<ReturnType<typeof report>>([]);
  const [copied, setCopied] = useState('');
  useEffect(() => {
    const { stage } = engine;
    const frames: number[] = [];
    const measuring = stage && measureStage(stage);
    measuring?.record(({ interval }) => { if (frames.push(interval) > PICTURES) frames.shift(); });
    const show = (): void => {
      const { actions, project, settings, link, lastError } = engine;
      const stats = stage?.stats;
      setLines(report({
        frames, stepMs: stats?.stepMs ?? null, points: stats?.points ?? null, steps: stats?.steps ?? 0, dropped: stats?.dropped ?? 0,
        profile: stage?.deviceClass ?? 'none', quality: settings.quality, contacts: stats?.contacts ?? 0, speech: actions?.speech?.state().phase ?? 'off', lips: actions?.speech?.lips ?? null,
        controller: link, save: project?.status ?? 'none', lastError, offline: Boolean(navigator.serviceWorker?.controller),
      }));
    };
    const timer = setInterval(show, SHOW_MS);
    show();
    return () => { clearInterval(timer); measuring?.dispose(); };
  }, [engine, engine.stage]);
  const copy = (): void => {
    navigator.clipboard.writeText(lines.map(([name, value]) => `${name}: ${value}`).join('\n'))
      .then(() => { setCopied('Copied.'); }, () => { setCopied('This browser does not let the page copy. Select the lines instead.'); });
  };
  return (
    <section>
      <h2>Diagnostics</h2>
      {engine.noPicture && <p>There is no picture: {engine.noPicture}</p>}
      <dl className="measured">{lines.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
      <p className="soft">Exactly these lines are copied. There are no names, files, words or addresses in them.</p>
      <label className="check"><input type="checkbox" checked={engine.drawing} disabled={!engine.stage} onChange={({ target }) => { void engine.setDrawing(target.checked); }} /><span>Draw the solid shapes and the targets that the engine works with</span></label>
      <div className="row"><button type="button" onClick={copy}>Copy</button><span role="status">{copied}</span></div>
    </section>
  );
}
