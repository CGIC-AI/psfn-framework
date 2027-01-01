import { useState } from 'react';
import type { Arrival } from '@cgic/psfn-embodiment/worlds';
import { fromArchive, fromFolder, fromModel } from './candidate.js';
import { useEngine } from './context.js';
import { Icon } from './icons.js';
import { said, title, worldTitle } from './words.js';

/** A button that asks for files. The same one can be chosen twice. */
export function FileButton({ label, accept, folder = false, className, take, children }: {
  readonly label: string; readonly accept?: string; readonly folder?: boolean; readonly className?: string;
  readonly take: (files: readonly File[]) => void; readonly children?: React.ReactNode;
}) {
  return (
    <label className={`file ${className ?? 'button'}`}>
      <input
        type="file" aria-label={label} accept={accept} {...folder ? { webkitdirectory: '' } : {}}
        onChange={({ currentTarget }) => {
          const files = [...currentTarget.files ?? []];
          currentTarget.value = '';
          if (files.length > 0) take(files);
        }}
      />
      {children ?? label}
    </label>
  );
}

export function ImportFigure() {
  const engine = useEngine();
  return (
    <div className="split">
      <FileButton label="Import a figure" accept=".vrm,.glb,.zip" className="card" take={([file]) => { void engine.tryOut(progress => (/\.zip$/iu.test(file!.name) ? fromArchive(file!, progress) : fromModel(file!))); }}>
        <Icon name="figure" /><span><strong>Import a figure</strong><small>A .vrm or .glb file, or a package as .zip. You see her before anything is kept</small></span>
      </FileButton>
      <FileButton label="Import the folder of an avatar package" folder className="card side" take={(files) => { void engine.tryOut(progress => fromFolder(files, progress)); }}>
        <Icon name="folder" /><small>Package folder</small>
      </FileButton>
    </div>
  );
}

export function ImportWorld() {
  const engine = useEngine();
  const [arrival, setArrival] = useState<Arrival | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const read = (file: File): void => {
    setProblem(null);
    engine.receive(file).then(setArrival, (error: unknown) => { setProblem(`This world cannot be opened. ${said(error)} Nothing was changed.`); });
  };
  return (
    <>
      <FileButton label="Import a world" accept=".zip,application/zip" className="card" take={([file]) => { read(file!); }}>
        <Icon name="world" /><span><strong>Import a world</strong><small>A .zip that was exported here or on another device</small></span>
      </FileButton>
      {problem && <p className="problem" role="alert">{problem}</p>}
      {arrival && <Arrived arrival={arrival} change={setArrival} />}
    </>
  );
}

/** What has come, and what is still missing, before any of it is used. */
export function Arrived({ arrival, change }: { readonly arrival: Arrival; readonly change: (next: Arrival | null) => void }) {
  const engine = useEngine();
  const [wrong, setWrong] = useState<string | null>(null);
  const { id, missing, world: { avatar, scene, poses, clips, snapshot } } = arrival;
  const supply = async (files: readonly File[]): Promise<void> => {
    setWrong(null);
    try {
      const taken = await Promise.all(files.map(async file => engine.store!.supply(id, await file.arrayBuffer())));
      if (taken.includes(false)) setWrong('That is not one of the files that are missing.');
    } catch (error) { setWrong(said(error)); }
    change(await engine.store!.arrival(id));
  };
  const count = (number: number, one: string, many: string): string => `${number} ${number === 1 ? one : many}`;
  return (
    <section className="arrival" aria-label="What is in this world">
      <h2>{worldTitle(id, snapshot.name)}</h2>
      <dl>
        <dt>Figure</dt><dd>{title(avatar.id)}</dd>
        <dt>Licence</dt><dd>{avatar.license}</dd>
        <dt>Room</dt><dd>{title(scene.id)}, {scene.size[0]} × {scene.size[1]} m, {count(scene.objects.length, 'thing', 'things')}</dd>
        <dt>Saved</dt><dd>{count(poses.size, 'pose', 'poses')}, {count(clips.length, 'motion', 'motions')}</dd>
      </dl>
      {missing.length > 0 && (
        <>
          <p>{count(missing.length, 'file is', 'files are')} only named in it, because nobody has said that they may be passed on. Choose them from this device to go on.</p>
          <ul className="missing">{missing.map(({ path, sha256 }) => <li key={sha256 + path}>{path} <code title={sha256}>{sha256.slice(0, 8)}</code></li>)}</ul>
          <FileButton label="Choose missing files" take={(files) => { void supply(files); }} />
        </>
      )}
      {wrong && <p className="problem" role="alert">{wrong}</p>}
      <div className="row">
        <button type="button" className="main" disabled={missing.length > 0 || engine.stage === null} onClick={() => { change(null); void engine.activate(id); }}>Open it</button>
        <button type="button" onClick={() => { change(null); void engine.remove(id); }}>Discard</button>
      </div>
    </section>
  );
}
