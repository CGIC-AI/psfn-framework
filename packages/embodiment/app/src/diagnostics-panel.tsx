import { useEffect, useRef, useState } from 'react';
import { measureStage } from '@cgic/psfn-embodiment';
import { useEngine } from './context.js';
import { abilitiesOf, deviceOf, versions } from './device-facts.js';
import { deviceLines, figureLines, report, type Lines } from './diagnostics.js';
import type { Engine } from './engine.js';
import { factsOf } from './figure-facts.js';
import { offline } from './offline.js';

/** So many pictures are remembered, about four seconds of them. */
const PICTURES = 240;
const SHOW_MS = 500;

function figureOf({ shown, stage }: Engine): Lines {
  if (!shown) return [];
  const { avatar: { files, model } } = shown.world;
  const data = shown.assets.get(files.find(({ path }) => path === model)?.sha256 ?? '');
  return data ? figureLines(factsOf(data), stage?.wardrobe?.choices.length ?? 0, stage?.wardrobe?.sliders.length ?? 0) : [];
}

/** Counts pictures while somebody looks at the numbers, and at no other time. Nothing of it is sent or stored. */
export function Diagnostics() {
  const engine = useEngine();
  const { stage, shown } = engine;
  const [lines, setLines] = useState<Lines>([]);
  const [figure, setFigure] = useState<Lines>([]);
  const [device, setDevice] = useState<Lines>([]);
  const [copied, setCopied] = useState('');
  const all = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const frames: number[] = [];
    const measuring = stage && measureStage(stage, { queuedSpeech: () => engine.actions?.speech?.queued ?? null });
    measuring?.record(({ interval }) => { if (frames.push(interval) > PICTURES) frames.shift(); });
    const show = (): void => {
      const { actions, project, settings, link, lastError, phase, plays } = engine;
      const stats = measuring?.read() ?? null;
      setLines(report({
        phase, frames, stepMs: stats?.stepMs ?? null, points: stats?.points ?? null, steps: stats?.steps ?? 0, dropped: stats?.dropped ?? 0,
        calls: stats?.calls ?? null, triangles: stats?.triangles ?? null, textures: stats?.textures ?? null, gpuMs: stats?.gpuMs ?? null,
        profile: stage?.deviceClass ?? 'none', quality: settings.quality, contacts: stats?.contacts ?? 0,
        pose: plays ? 'motion' : project?.world.snapshot.pose === undefined ? 'own' : 'pose', owners: stats?.owners ?? [],
        speech: actions?.speech?.state().phase ?? 'off', lips: actions?.speech?.lips ?? null, queuedSpeech: stats?.queuedSpeech ?? null,
        controller: link, save: project?.status ?? 'none', lastError, offline: offline.state,
      }));
    };
    const timer = setInterval(show, SHOW_MS);
    show();
    return () => { clearInterval(timer); measuring?.dispose(); };
  }, [engine, stage]);
  useEffect(() => { setFigure(figureOf(engine)); }, [engine, shown]);
  useEffect(() => {
    let here = true;
    void abilitiesOf(engine.canvas).then((abilities) => { if (here) setDevice(deviceLines(versions, abilities, deviceOf(engine.canvas))); });
    return () => { here = false; };
  }, [engine]);
  // What is folded up has not been seen, so it is not copied either.
  const copy = (): void => {
    const seen = [...all.current!.querySelectorAll('details[open] .measured > div, :scope > .measured > div')].map(line => [...line.children].map(({ textContent }) => textContent).join(': '));
    navigator.clipboard.writeText(seen.join('\n'))
      .then(() => { setCopied('Copied.'); }, () => { setCopied('This browser does not let the page copy. Select the lines instead.'); });
  };
  return (
    <section>
      <h2>Diagnostics</h2>
      {engine.noPicture && <p>There is no picture: {engine.noPicture}</p>}
      <div ref={all} className="group">
        <Measures lines={lines} />
        {figure.length > 0 && <details><summary>This figure</summary><Measures lines={figure} /></details>}
        {device.length > 0 && <details><summary>This device</summary><Measures lines={device} /></details>}
      </div>
      <p className="soft">All of this stays here. Copying takes exactly the lines that are open. There are no names, files, words or addresses in them. Only what you open under “This device” could tell your device from others.</p>
      <label className="check"><input type="checkbox" checked={engine.drawing} disabled={!stage} onChange={({ target }) => { void engine.setDrawing(target.checked); }} /><span>Draw the solid shapes and the targets that the engine works with</span></label>
      <div className="row"><button type="button" onClick={copy}>Copy</button><span role="status">{copied}</span></div>
    </section>
  );
}

const Measures = ({ lines }: { readonly lines: Lines }) => <dl className="measured">{lines.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>;
