import { useEffect, useState } from 'react';
import { useEngine } from './context.js';
import { report, type Measured } from './diagnostics.js';

/** So many pictures are remembered, about four seconds of them. */
const PICTURES = 240;
const SHOW_MS = 500;

/** Counts pictures while somebody looks at the numbers, and at no other time. */
export function Diagnostics() {
  const engine = useEngine();
  const [lines, setLines] = useState<ReturnType<typeof report>>([]);
  const [copied, setCopied] = useState('');
  useEffect(() => {
    const frames: number[] = [];
    let [request, last] = [0, 0];
    const tick = (now: number): void => {
      if (last > 0) { frames.push(now - last); if (frames.length > PICTURES) frames.shift(); }
      last = now;
      request = requestAnimationFrame(tick);
    };
    const show = (): void => {
      const { stage, actions, project, paused, settings, link, lastError } = engine;
      const now = performance.now();
      const taken = (stage?.steps ?? 0) - since.steps;
      const measured: Measured = {
        frames, stepMs: stage?.stats?.milliseconds ?? null, points: stage?.stats?.points ?? null,
        steps: taken, due: stage && !paused && since.steps > 0 ? (now - since.at) * 60 / 1000 : 0,
        profile: stage?.deviceClass ?? 'none', quality: settings.quality, contacts: stage?.touches.length ?? 0, speech: actions?.speech?.state().phase ?? 'off',
        controller: link, save: project?.status ?? 'none', lastError, offline: Boolean(navigator.serviceWorker?.controller),
      };
      setLines(report(measured));
    };
    const since = { at: performance.now(), steps: engine.stage?.steps ?? 0 };
    request = requestAnimationFrame(tick);
    const timer = setInterval(show, SHOW_MS);
    show();
    return () => { cancelAnimationFrame(request); clearInterval(timer); };
  }, [engine]);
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
      <div className="row"><button type="button" onClick={copy}>Copy</button><span role="status">{copied}</span></div>
    </section>
  );
}
