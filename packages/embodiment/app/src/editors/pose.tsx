import { useCallback, useEffect, useRef, useState } from 'react';
import { EFFECTORS, parsePose, POSE_SCHEMA, type Effector, type PartState, type PinFrame, type SavedPose, type Tool } from '@cgic/psfn-embodiment';
import type { Transform } from '@cgic/psfn-embodiment/worlds';
import { said, title } from '../words.js';
import { readJson, saveJson, stemOf, wrongFile } from './files.js';
import { freeId, idOf } from './names.js';
import { Choice, FileButton, NameForm, PickList, PlaceFields, Problem, Question, SavedList, Switch, TurnFields } from './parts.js';
import { clipsWith, copyPose, holdPose, isUnsaved, removePose, renamePose, savePose, takeSaved } from './pose-steps.js';
import type { EditorProps } from './props.js';
import { seenFrom } from './turns.js';
import { useEditing, useHeard, useWorld } from './use.js';

/** One press moves what is being dragged by this much, in metres. */
const NEARER = 0.05;
const DOES_NOT_FIT = 'She cannot hold this pose: where its pins are, her arms and legs do not reach. Nothing has changed.';
const NOT_NOW = 'That did not work, and nothing has changed. She may not reach that far, something else may hold this part of her, or she sits or walks.';
const isFoot = (effector: Effector): boolean => effector === 'leftFoot' || effector === 'rightFoot';

function stateOf({ pin, missing }: PartState): string {
  const how = !pin ? 'Free' : `Pinned to ${pin.frame === 'world' ? 'the room' : 'her'}${pin.turned ? ', turn locked' : ''}`;
  const gap = Math.round(missing * 100);
  return gap > 0 ? `${how} · ${gap} cm off` : how;
}

/** Where she stands, as what is relative to her counts from there. */
function rootOn(stage: EditorProps['stage']): Transform {
  const { x = 0, z = 0, yaw = 0 } = stage.standing ?? {};
  return { p: [x, 0, z], q: [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)] };
}

export function PosePanel({ project, stage }: EditorProps) {
  const world = useWorld(project);
  const { editing, failed } = useEditing(stage);
  const pose = editing?.pose;
  useHeard(pose?.onChange);
  const [problem, setProblem] = useState<string | null>(null);
  const [listed, setListed] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ readonly text: string; readonly yes: string; readonly go: () => void } | null>(null);
  /** What the next finished edit is called. */
  const label = useRef<string | null>(null);

  useEffect(() => {
    if (!pose) return;
    pose.enable(true);
    const end = pose.onEdit((next) => {
      const { selected, tool } = pose;
      const doing = label.current ?? `${title(tool)} ${selected ? title(selected).toLowerCase() : 'her'}`;
      project.commit(doing, one => holdPose(one, next));
    });
    return () => { end(); pose.enable(false); };
  }, [pose, project]);

  /** Names an edit that is made here and not by dragging. */
  const edit = useCallback((name: string, go: () => boolean): void => {
    label.current = name;
    try { setProblem(go() ? null : NOT_NOW); } finally { label.current = null; }
  }, []);

  if (failed) return <section className="editor" aria-label="Pose"><Problem>{failed}</Problem></section>;
  if (!pose) return <section className="editor" aria-label="Pose"><p className="editor-hint">Loading …</p></section>;

  /** She may have moved since the numbers were drawn. What nobody has written counts from where she is now. */
  const place = (effector: Effector, change: (now: Transform) => Transform, frame: PinFrame): void => {
    const { target, actual } = pose.parts.find(one => one.effector === effector)!;
    const now = target ?? actual;
    edit(`Place ${title(effector).toLowerCase()}`, () => pose.place(effector, change(frame === 'world' ? now : seenFrom(rootOn(stage), now)), frame));
  };
  const { poses, snapshot } = world;
  const saved = [...poses.keys()].filter(id => !isUnsaved(id));
  const names = new Set(saved);
  const part = pose.parts.find(({ effector }) => effector === pose.selected);

  const take = (id: string | null): void => {
    if (!stage.takePose(id === null ? null : poses.get(id)!)) { setProblem(DOES_NOT_FIT); return; }
    setProblem(null);
    project.commit(id === null ? 'Back to her own movements' : `Take ${title(id)}`, one => takeSaved(one, id));
  };
  const keep = (id: string, held: SavedPose): void => {
    project.commit(`Save ${title(id)}`, one => savePose(one, id, held));
    setListed(id);
    setProblem(null);
  };
  const save = (name: string): void => {
    const held = stage.pose();
    const id = idOf(name);
    if (!held) setProblem('She cannot be posed right now, so there is nothing to save.');
    else if (!id || isUnsaved(id)) setProblem('This name cannot be used. Begin it with a letter from A to Z.');
    else if (names.has(id)) setAsking({ text: `There is a pose called ${title(id)}. Motions that show it will show the new one.`, yes: 'Replace it', go: () => { keep(id, held); } });
    else keep(id, held);
  };
  const open = async (file: File): Promise<void> => {
    try {
      const given = await readJson(file);
      const read = parsePose(given);
      if (!read) throw new Error(wrongFile(given, POSE_SCHEMA));
      if (!stage.takePose(read)) throw new Error(DOES_NOT_FIT);
      const id = freeId(stemOf(file), one => project.world.poses.has(one));
      project.commit(`Import ${title(id)}`, one => savePose(one, id, read));
      setListed(id);
      setProblem(null);
    } catch (error) { setProblem(said(error)); }
  };
  const remove = (id: string): void => {
    const go = (): void => { project.commit(`Remove ${title(id)}`, one => removePose(one, id)); };
    const used = clipsWith(world, id);
    if (used.length === 0) { go(); return; }
    setAsking({ text: `${used.map(clip => title(clip.id)).join(', ')} ${used.length === 1 ? 'shows' : 'show'} this pose. Its keys there go too, and a motion that has no others.`, yes: 'Remove both', go });
  };
  const rename = (id: string, name: string): void => {
    const to = idOf(name);
    if (!to || isUnsaved(to)) { setProblem('This name cannot be used. Begin it with a letter from A to Z.'); return; }
    if (title(to) === title(id)) return;
    if (poses.has(to)) { setProblem(`There is a pose called ${title(to)} already.`); return; }
    project.commit(`Rename ${title(id)}`, one => renamePose(one, id, to));
    setListed(to);
    setProblem(null);
  };

  return (
    <section className="editor" aria-label="Pose">
      <Problem>{problem}</Problem>
      {asking && <Question yes={asking.yes} onNo={() => { setAsking(null); }} onYes={() => { setAsking(null); asking.go(); }}>{asking.text}</Question>}
      <h3>Parts of her</h3>
      <PickList
        label="Parts of her" selected={pose.selected} empty="She cannot be posed right now. She has to stand still, and to have all of her limbs."
        items={EFFECTORS.flatMap((effector) => { const one = pose.parts.find(given => given.effector === effector); return one ? [{ id: effector, note: stateOf(one) }] : []; })}
        onSelect={(id) => { pose.select(id === pose.selected ? null : EFFECTORS.find(one => one === id)!); }}
      />
      <Choice<Tool> legend="Dragging" options={['move', 'turn']} value={pose.tool} name={tool => (tool === 'move' ? 'Moves it' : 'Turns it')} onChoose={(tool) => { pose.setTool(tool); }} />
      <div className="editor-row" role="group" aria-label="While you drag">
        <button type="button" onClick={() => { pose.depth(-NEARER); }}>Nearer</button>
        <button type="button" onClick={() => { pose.depth(NEARER); }}>Farther</button>
        <button type="button" onClick={() => { pose.cancel(); }}>Cancel</button>
      </div>
      {part && <PartFields key={part.effector} part={part} root={rootOn(stage)} onPlace={(change, frame) => { place(part.effector, change, frame); }} onPin={(pin) => { edit(`${pin ? 'Pin' : 'Free'} ${title(part.effector).toLowerCase()}`, () => pose.pin(part.effector, pin)); }} />}
      <h3>Saved poses</h3>
      <p className="editor-hint">{snapshot.pose === undefined ? 'She follows her own movements.' : isUnsaved(snapshot.pose) ? 'She holds a pose that is not saved yet.' : `She holds ${title(snapshot.pose)}.`}</p>
      <NameForm label="Name" submit="Save pose" onName={save} />
      <SavedList
        label="Saved poses" items={saved.map(id => ({ id, ...(snapshot.pose === id && { note: 'Now' }) }))} selected={listed} onSelect={setListed}
        empty="Nothing saved yet. Drag one of her hands, give the pose a name and save it."
        onRename={rename} onRemove={remove}
        onDuplicate={(id) => { project.commit(`Duplicate ${title(id)}`, one => copyPose(one, id)); }}
        onExport={(id) => { saveJson(`${id}.pose.json`, poses.get(id)); }}
      >
        <button type="button" className="editor-main" onClick={() => { take(listed); }}>Take it</button>
      </SavedList>
      <div className="editor-row">
        <button type="button" disabled={snapshot.pose === undefined && !pose.parts.some(({ pin }) => pin)} onClick={() => { take(null); }}>Back to her own movements</button>
        <FileButton label="Import a pose" accept=".json,application/json" onFile={(file) => { void open(file); }} />
      </div>
    </section>
  );
}

interface PartFieldsProps {
  readonly part: PartState;
  readonly root: Transform;
  readonly onPlace: (change: (now: Transform) => Transform, frame: PinFrame) => void;
  readonly onPin: (pin: PartState['pin']) => void;
}

function PartFields({ part: { effector, pin, target, actual, missing }, root, onPlace, onPin }: PartFieldsProps) {
  /** What the next pin of a part that is free shall be. */
  const [next, setNext] = useState<NonNullable<PartState['pin']>>({ frame: 'world', turned: isFoot(effector) });
  const { frame, turned } = pin ?? next;
  const change = (more: Partial<NonNullable<PartState['pin']>>): void => {
    const wanted = { frame, turned, ...more };
    setNext(wanted);
    if (pin) onPin(wanted);
  };
  const shown = frame === 'world' ? target ?? actual : seenFrom(root, target ?? actual);
  const { p: real } = frame === 'world' ? actual : seenFrom(root, actual);
  return (
    <div className="editor-box" role="group" aria-label={title(effector)}>
      <h4>{title(effector)}</h4>
      <Choice<PinFrame> legend="Counted from" options={['world', 'root']} value={frame} name={one => (one === 'world' ? 'The room' : 'Her')} onChoose={(one) => { change({ frame: one }); }} />
      <p className="editor-hint">{frame === 'world' ? 'x and z run along the floor, y is up.' : 'x is to her left, y is up, z is the way she looks.'}</p>
      <PlaceFields value={shown.p} onCommit={([x, y, z]) => { onPlace(({ p, q }) => ({ p: [x === shown.p[0] ? p[0] : x, y === shown.p[1] ? p[1] : y, z === shown.p[2] ? p[2] : z], q }), frame); }} />
      <TurnFields value={shown.q} onCommit={(q) => { onPlace(({ p }) => ({ p, q }), frame); }} />
      <p className="editor-facts">It is at {real.map(one => one.toFixed(2)).join(', ')} m, <strong>{(missing * 100).toFixed(1)} cm</strong> from where it shall be.</p>
      <Switch label="Lock its turn" on={turned} onChange={(on) => { change({ turned: on }); }} />
      <Switch label="Pin it" on={pin !== null} onChange={(on) => { onPin(on ? { frame, turned } : null); }} />
    </div>
  );
}
