import { useState } from 'react';
import type { AnchorKind, RoomEdit, Scene, SceneAnchor, SceneObject, Transform } from '@cgic/psfn-embodiment/worlds';
import { title } from '../words.js';
import { NumberField, PickList, PlaceFields, TurnFields } from './parts.js';
import { anchorsWrong, withAnchor } from './room-steps.js';
import { turnedPlace } from './turns.js';

const KINDS = ['approach', 'seat', 'surface', 'grip', 'focus'] as const satisfies readonly AnchorKind[];
const PURPOSE: Readonly<Record<AnchorKind, string>> = {
  approach: 'She stands here to use it, and looks along z.', seat: 'She sits here, and looks along z.', surface: 'Something can be put down here.',
  grip: 'A hand takes it here.', focus: 'She can look at this.',
};
const SIDES = ['Width x', 'Height y', 'Depth z'] as const;

interface ObjectFieldsProps {
  readonly scene: Scene;
  readonly object: SceneObject;
  readonly selected: string | null;
  readonly onSelect: (id: string) => void;
  readonly onEdit: (edit: RoomEdit) => void;
  readonly onProblem: (why: string) => void;
}

/** Everything about one thing in numbers, with its anchors. */
export function ObjectFields({ scene, object, selected, onSelect, onEdit, onProblem }: ObjectFieldsProps) {
  const { id, shape, size, world, mass, anchors, asset } = object;
  const [kind, setKind] = useState<AnchorKind>('surface');
  const anchor = anchors.find(one => one.id === selected);
  const move = (next: Transform): void => { onEdit({ kind: 'move', id, world: next }); };
  const fasten = (next: readonly SceneAnchor[]): void => {
    const why = anchorsWrong(next);
    if (why) onProblem(why); else onEdit({ kind: 'anchors', id, anchors: next });
  };
  const fix = (local: Transform): void => { fasten(anchors.map(one => (one.id === selected ? { ...one, local } : one))); };
  /** How far its lowest corner is below its middle. */
  const below = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].reduce((sum, way, axis) => sum + Math.abs(turnedPlace(world.q, way as unknown as Transform['p'])[1]) * size[axis]! / 2, 0);
  return (
    <div className="editor-box" role="group" aria-label={title(id)}>
      <h4>{title(id)}</h4>
      {asset && <p className="editor-hint">Drawn from {asset}. Its size here is what she bumps into.</p>}
      <fieldset className="editor-three">
        <legend>Size</legend>
        {shape === 'cylinder' ? (
          <>
            <NumberField label="Across" unit="m" value={size[0]} min={0.01} max={50} onCommit={(wide) => { onEdit({ kind: 'resize', id, size: [wide, size[1], wide] }); }} />
            <NumberField label="Height y" unit="m" value={size[1]} min={0.01} max={50} onCommit={(high) => { onEdit({ kind: 'resize', id, size: [size[0], high, size[2]] }); }} />
          </>
        ) : SIDES.map((label, axis) => (
          <NumberField
            key={label} label={label} unit="m" value={size[axis]!} min={0.01} max={50}
            onCommit={(next) => { onEdit({ kind: 'resize', id, size: [axis === 0 ? next : size[0], axis === 1 ? next : size[1], axis === 2 ? next : size[2]] }); }}
          />
        ))}
      </fieldset>
      <PlaceFields legend="Place of its middle" value={world.p} onCommit={(p) => { move({ p, q: world.q }); }} />
      <TurnFields value={world.q} onCommit={(q) => { move({ p: world.p, q }); }} />
      <fieldset className="editor-three">
        <legend>Weight</legend>
        <NumberField label="Mass" unit="kg" value={mass} step={0.1} min={0} max={1000} onCommit={(next) => { onEdit({ kind: 'weigh', id, mass: next }); }} />
      </fieldset>
      <p className="editor-hint">With 0 kg it is fixed. She can carry light things that have a grip.</p>
      <div className="editor-row">
        <button type="button" onClick={() => { move({ p: [world.p[0], below, world.p[2]], q: world.q }); }}>Put it on the floor</button>
        <button type="button" onClick={() => { onEdit({ kind: 'remove', id }); }}>Remove {title(id).toLowerCase()}</button>
      </div>
      <h4>Anchors</h4>
      <PickList label="Anchors" selected={selected} empty="None yet. Anchors tell her what she can do here." items={anchors.map(one => ({ id: one.id, note: title(one.kind) }))} onSelect={onSelect} />
      {anchor && (
        <div role="group" aria-label={title(anchor.id)}>
          <p className="editor-hint">{PURPOSE[anchor.kind]} Counted from the middle of {title(id).toLowerCase()}.</p>
          <PlaceFields value={anchor.local.p} onCommit={(p) => { fix({ p, q: anchor.local.q }); }} />
          <TurnFields value={anchor.local.q} onCommit={(q) => { fix({ p: anchor.local.p, q }); }} />
          <div className="editor-row"><button type="button" onClick={() => { fasten(anchors.filter(one => one !== anchor)); }}>Remove {title(anchor.id).toLowerCase()}</button></div>
        </div>
      )}
      <div className="editor-row">
        <label className="editor-select">
          <span>New anchor</span>
          <select value={kind} onChange={(event) => { setKind(KINDS.find(one => one === event.target.value)!); }}>{KINDS.map(one => <option key={one} value={one}>{title(one)}</option>)}</select>
        </label>
        <button type="button" onClick={() => { fasten(withAnchor(scene, object, kind)); }}>Add anchor</button>
      </div>
    </div>
  );
}
