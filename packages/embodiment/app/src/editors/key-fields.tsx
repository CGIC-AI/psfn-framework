import { useState } from 'react';
import { EMBODIMENT_EXPRESSIONS } from '@cgic/psfn-embodiment';
import type { ClipKey, Scene } from '@cgic/psfn-embodiment/worlds';
import { title } from '../words.js';
import { SECOND } from './clip-steps.js';
import { NumberField, RangeField } from './parts.js';
import { focusName } from './timeline.js';

interface KeyFieldsProps {
  readonly name: string;
  /** The one at the beginning, which stays there. */
  readonly first: boolean;
  readonly at: ClipKey;
  readonly poses: readonly string[];
  readonly scene: Scene;
  readonly onMove: (tick: number) => void;
  readonly onChange: (change: Partial<Omit<ClipKey, 'tick'>>) => void;
  readonly onDuplicate: () => void;
  readonly onRemove: () => void;
}

/** What happens at one key. */
export function KeyFields({ name, first, at, poses, scene, onMove, onChange, onDuplicate, onRemove }: KeyFieldsProps) {
  const { tick, pose, focus, expressions } = at;
  const left = EMBODIMENT_EXPRESSIONS.filter(id => id !== 'neutral' && !expressions.some(one => one.id === id));
  const [next, setNext] = useState<string>('joy');
  const adding = left.find(id => id === next) ?? left[0];
  return (
    <div className="editor-box" role="group" aria-label={name}>
      <h4>{name}</h4>
      <div className="editor-row">
        <NumberField label="Time" unit="s" value={tick / SECOND} step={0.1} min={0} disabled={first} onCommit={(seconds) => { onMove(seconds * SECOND); }} />
        <label className="editor-select">
          <span>Pose</span>
          <select value={pose} onChange={(event) => { onChange({ pose: event.target.value }); }}>{poses.map(id => <option key={id} value={id}>{title(id)}</option>)}</select>
        </label>
        <label className="editor-select">
          <span>Looks at</span>
          <select value={focus ?? ''} onChange={(event) => { onChange({ focus: event.target.value || undefined }); }}>
            <option value="">{focusName(undefined)}</option>
            <option value="viewer">{focusName('viewer')}</option>
            {scene.objects.filter(({ anchors }) => anchors.length > 0).map(({ id, anchors }) => (
              <optgroup key={id} label={title(id)}>{anchors.map(anchor => <option key={anchor.id} value={anchor.id}>{title(anchor.id)}</option>)}</optgroup>
            ))}
          </select>
        </label>
      </div>
      {first && <p className="editor-hint">The first key stays at the beginning.</p>}
      <h5>Expressions</h5>
      {expressions.length === 0 && <p className="editor-hint">None: her face is calm here.</p>}
      {expressions.map(({ id, weight }) => (
        <div key={id} className="editor-with-button">
          <RangeField
            label={title(id)} value={weight} min={0} max={1} say={share => `${Math.round(share * 100)} %`}
            onCommit={(share) => { onChange({ expressions: expressions.map(one => (one.id === id ? { id, weight: share } : one)) }); }}
          />
          <button type="button" aria-label={`Remove ${title(id).toLowerCase()}`} onClick={() => { onChange({ expressions: expressions.filter(one => one.id !== id) }); }}>×</button>
        </div>
      ))}
      {adding && (
        <div className="editor-row">
          <label className="editor-select">
            <span>Expression</span>
            <select value={adding} onChange={(event) => { setNext(event.target.value); }}>{left.map(id => <option key={id} value={id}>{title(id)}</option>)}</select>
          </label>
          <button type="button" onClick={() => { onChange({ expressions: [...expressions, { id: adding, weight: 1 }] }); }}>Add expression</button>
        </div>
      )}
      <div className="editor-row">
        <button type="button" onClick={onDuplicate}>Duplicate key</button>
        <button type="button" disabled={first} onClick={onRemove}>Delete key</button>
      </div>
    </div>
  );
}
