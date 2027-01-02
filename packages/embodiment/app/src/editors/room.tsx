import { useCallback, useEffect, useRef, useState } from 'react';
import type { RoomEditing, Tool } from '@cgic/psfn-embodiment';
import { checkFile, digestOf, editRoom, WORLD_LIMITS, type Assets, type Edited, type RoomEdit, type Scene, type SceneObject, type World } from '@cgic/psfn-embodiment/worlds';
import { said, title } from '../words.js';
import { stemOf } from './files.js';
import { sizeOfModel } from './glb.js';
import { freeId } from './names.js';
import { ObjectFields } from './object-fields.js';
import { Choice, FileButton, NumberField, PickList, Problem, Question, Switch } from './parts.js';
import type { EditorProps } from './props.js';
import { headingOf, isTaken, losses, NEW_THINGS, newThing, ownerOf, settled, sizeRoom, whyNot, withoutSpareFiles } from './room-steps.js';
import { turnOf } from './turns.js';
import { useEditing, useHeard, useWorld } from './use.js';

const STEPS = ['0', '0.05', '0.1', '0.25'] as const;
const ANGLES = ['0', '5', '15', '45'] as const;
const FULL = 'There is no free place for it nearby. Make the room larger or move something.';
const DOING: Readonly<Record<RoomEdit['kind'], string>> = { add: 'Add', move: 'Move', resize: 'Resize', weigh: 'Change the weight of', anchors: 'Change the anchors of', remove: 'Remove', name: 'Rename' };
const nameOf = (edit: RoomEdit): string => `${DOING[edit.kind]} ${title(edit.kind === 'add' ? edit.object.id : edit.id).toLowerCase()}`;

export function RoomPanel({ project, stage }: EditorProps) {
  const { scene } = useWorld(project);
  const { editing, failed } = useEditing(stage);
  const room = editing?.room;
  useHeard(room?.onChange);
  const [problem, setProblem] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ readonly lines: readonly string[]; readonly go: () => void } | null>(null);
  const [snap, setSnap] = useState({ step: '0.05' as typeof STEPS[number], angle: '15' as typeof ANGLES[number], floor: true });
  const [mayShare, setMayShare] = useState(false);
  const newest = useRef<Scene | null>(null);

  /** One step in the saved world, or a reason why not. Gives back the room that came of it. */
  const change = useCallback((label: string, make: (world: World) => Edited<World>, retry: (() => void) | null, added?: Assets): Scene | null => {
    let result: Edited<World> | undefined;
    project.commit(label, (world) => {
      result = make(world);
      return result.ok ? withoutSpareFiles(result.world) : world;
    }, added);
    if (!result?.ok) {
      if (result?.reason === 'referenced') { setAsking({ lines: losses(result), go: retry ?? (() => undefined) }); setProblem(null); }
      else if (result) setProblem(whyNot(result));
      return null;
    }
    setProblem(null);
    setAsking(null);
    return newest.current = result.world.scene;
  }, [project]);

  const show = useCallback((editor: RoomEditing, next: Scene | null): void => {
    if (!next) return;
    editor.show(next).catch((error: unknown) => {
      setProblem(said(error));
      // A room that cannot be shown is not kept, unless something newer has come meanwhile.
      if (newest.current === next && project.world.scene === next) project.undo();
    });
  }, [project]);

  useEffect(() => {
    if (!room) return;
    room.enable(true);
    const end = room.onEdit((edit) => {
      const next = change(nameOf(edit), world => editRoom(world, edit), () => {
        show(room, change(nameOf(edit), world => editRoom(world, edit, true), null));
      });
      // The drag has to hear the answer before the room is shown anew.
      queueMicrotask(() => { show(room, next); });
      return next;
    });
    return () => { end(); room.enable(false); };
  }, [room, change, show]);
  useEffect(() => { room?.setSnap({ step: Number(snap.step), angle: Number(snap.angle) * Math.PI / 180, floor: snap.floor }); }, [room, snap]);

  if (failed) return <section className="editor" aria-label="Room"><Problem>{failed}</Problem></section>;
  if (!room) return <section className="editor" aria-label="Room"><p className="editor-hint">Loading …</p></section>;

  const apply = (edit: RoomEdit, clear = false): void => {
    show(room, change(nameOf(edit), world => editRoom(world, edit, clear), () => { apply(edit, true); }));
  };
  const add = (wanted: SceneObject, file?: { readonly bytes: ArrayBuffer; readonly sha256: string }): void => {
    const object = settled(project.world, wanted);
    if (!object) { setProblem(FULL); return; }
    const next = change(`Add ${title(object.id).toLowerCase()}`, (world) => {
      const result = editRoom(world, { kind: 'add', object });
      if (!result.ok || !file || world.files.some(one => one.ownerKind === 'scene' && one.path === object.asset)) return result;
      const entry = { ownerKind: 'scene' as const, ownerId: world.scene.id, path: object.asset!, bytes: file.bytes.byteLength, sha256: file.sha256, mayShare };
      return { ok: true, world: { ...result.world, files: [...result.world.files, entry] } };
    }, null, file && new Map([[file.sha256, file.bytes]]));
    show(room, next);
    if (next) room.select(object.id);
  };
  const open = async (file: File): Promise<void> => {
    try {
      if (file.size > WORLD_LIMITS.file) throw new Error(`${file.name} is larger than ${WORLD_LIMITS.file / 1024 / 1024} MB.`);
      const bytes = await file.arrayBuffer();
      const size = sizeOfModel(bytes);
      const sha256 = await digestOf(bytes);
      const { scene: into, files } = project.world;
      const id = freeId(stemOf(file), isTaken(into));
      const path = `things/${id}.glb`;
      // What an export would refuse is refused before the room has it.
      checkFile(path, new Uint8Array(bytes));
      const known = files.find(one => one.ownerKind === 'scene' && one.sha256 === sha256)?.path;
      add({ id, shape: 'box', size, world: { p: [0, size[1] / 2, 0], q: [0, 0, 0, 1] }, mass: 0, asset: known ?? path, anchors: [] }, { bytes, sha256 });
    } catch (error) { setProblem(said(error)); }
  };
  const resize = (label: string, next: Partial<Pick<Scene, 'size' | 'spawn'>>): void => { show(room, change(label, world => sizeRoom(world, next), null)); };

  const object = ownerOf(scene, room.selected);
  const { size: [width, depth], spawn } = scene;
  const heading = headingOf(spawn.q);
  const start = (x: number, z: number, degrees: number): void => { resize('Move the start', { spawn: { p: [x, 0, z], q: turnOf([0, degrees, 0]) } }); };
  const items = scene.objects.flatMap(({ id, name, mass, anchors }) => [
    { id, ...(name !== undefined && { name }), note: mass > 0 ? `${mass} kg` : 'Fixed' },
    ...(object?.id === id ? anchors.map(anchor => ({ id: anchor.id, note: title(anchor.kind), within: true })) : []),
  ]);

  return (
    <section className="editor" aria-label="Room">
      <Problem>{problem}</Problem>
      {asking && (
        <Question yes="Do it anyway" onNo={() => { setAsking(null); }} onYes={() => { setAsking(null); asking.go(); }}>
          <p>This would take something else along:</p>
          <ul>{asking.lines.map(line => <li key={line}>{line}</li>)}</ul>
        </Question>
      )}
      <h3>Add</h3>
      <div className="editor-row" role="group" aria-label="Add">
        {NEW_THINGS.map(kind => <button key={kind} type="button" onClick={() => { add(newThing(project.world.scene, kind)); }}>{title(kind)}</button>)}
        <FileButton label="GLB file" accept=".glb,model/gltf-binary" onFile={(file) => { void open(file); }} />
      </div>
      <Switch label="I may pass the GLB on with this room" on={mayShare} onChange={setMayShare} />
      <h3>Things</h3>
      <PickList label="Things" items={items} selected={room.selected} empty="The room is empty." onSelect={(id) => { room.select(id === room.selected ? null : id); }} />
      {object && <ObjectFields key={object.id} scene={scene} object={object} selected={room.selected} onSelect={(id) => { room.select(id); }} onEdit={apply} onProblem={setProblem} />}
      <h3>By hand</h3>
      <Choice<Tool> legend="Dragging" options={['move', 'turn']} value={room.tool} name={tool => (tool === 'move' ? 'Moves it' : 'Turns it')} onChoose={(tool) => { room.setTool(tool); }} />
      <Choice legend="Steps" options={STEPS} value={snap.step} name={step => (step === '0' ? 'None' : `${Number(step) * 100} cm`)} onChoose={(step) => { setSnap({ ...snap, step }); }} />
      <Choice legend="Turns in steps of" options={ANGLES} value={snap.angle} name={angle => (angle === '0' ? 'None' : `${angle}°`)} onChoose={(angle) => { setSnap({ ...snap, angle }); }} />
      <Switch label="Keep it on the floor" on={snap.floor} onChange={(floor) => { setSnap({ ...snap, floor }); }} />
      <div className="editor-row"><button type="button" onClick={() => { room.cancel(); }}>Cancel dragging</button></div>
      <h3>The room</h3>
      <fieldset className="editor-three">
        <legend>Size</legend>
        <NumberField label="Width x" unit="m" value={width} step={0.5} min={1} max={50} onCommit={(next) => { resize('Resize the room', { size: [next, depth] }); }} />
        <NumberField label="Depth z" unit="m" value={depth} step={0.5} min={1} max={50} onCommit={(next) => { resize('Resize the room', { size: [width, next] }); }} />
      </fieldset>
      <fieldset className="editor-three">
        <legend>Where the figure starts</legend>
        <NumberField label="x" unit="m" value={spawn.p[0]} step={0.1} min={-25} max={25} onCommit={(x) => { start(x, spawn.p[2], heading); }} />
        <NumberField label="z" unit="m" value={spawn.p[2]} step={0.1} min={-25} max={25} onCommit={(z) => { start(spawn.p[0], z, heading); }} />
        <NumberField label="Looks to" unit="°" value={heading} step={5} digits={1} min={-180} max={180} onCommit={(degrees) => { start(spawn.p[0], spawn.p[2], degrees); }} />
      </fieldset>
      <div className="editor-row">
        <button type="button" disabled={!stage.standing} onClick={() => { const { x, z, yaw } = stage.standing!; start(x, z, yaw * 180 / Math.PI); }}>Start where the figure is now</button>
      </div>
    </section>
  );
}
