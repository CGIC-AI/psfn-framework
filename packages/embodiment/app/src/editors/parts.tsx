import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { Transform } from '@cgic/psfn-embodiment/worlds';
import { title } from '../words.js';
import './editors.css';
import { degreesOf, sameTurn, turnOf } from './turns.js';

/** What all panels are made of. */

interface NumberFieldProps {
  readonly label: string;
  readonly unit?: string;
  readonly value: number;
  readonly step?: number;
  readonly min?: number;
  readonly max?: number;
  readonly digits?: number;
  readonly disabled?: boolean;
  /** Once for everything that was typed, or for as long as an arrow key was held. */
  readonly onCommit: (value: number) => void;
}

export function NumberField({ label, unit, value, step = 0.01, min = -Infinity, max = Infinity, digits = 2, disabled, onCommit }: NumberFieldProps) {
  const [draft, setDraft] = useState<string | null>(null);
  /** What stood there when somebody came to write. She moves meanwhile, and a number that changes under the hand loses what is selected. */
  const [still, setStill] = useState<string | null>(null);
  const now = String(Number(value.toFixed(digits)));
  const shown = still ?? now;
  const hold = (): void => { setStill(shown); };
  const finish = (): void => {
    setDraft(null);
    setStill(null);
    const typed = draft === null || draft.trim() === '' ? NaN : Number(draft);
    const next = Math.min(max, Math.max(min, typed));
    // What was only looked at keeps the digits that are not shown.
    if (Number.isFinite(next) && next !== Number(shown)) onCommit(next);
  };
  const key = (event: KeyboardEvent): void => {
    if (event.key === 'Enter') { event.preventDefault(); finish(); }
    if (event.key === 'Escape' && draft !== null) { event.stopPropagation(); setDraft(null); }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
      if (event.key !== 'Enter' && event.key !== 'Escape') hold();
      return;
    }
    event.preventDefault();
    const by = step * (event.key === 'ArrowUp' ? 1 : -1) * (event.shiftKey ? 10 : 1);
    setDraft(String(Number(Math.min(max, Math.max(min, Number(draft ?? shown) + by)).toFixed(digits))));
  };
  return (
    <label className="editor-number">
      <span>{label} {unit && <small>{unit}</small>}</span>
      <input
        type="number" step="any" value={draft ?? shown} disabled={disabled}
        onChange={(event) => { setDraft(event.target.value); }} onFocus={hold} onPointerDown={hold} onBlur={finish} onKeyDown={key}
        onKeyUp={(event) => { if (event.key === 'ArrowUp' || event.key === 'ArrowDown') finish(); }}
      />
    </label>
  );
}

const AXES = ['x', 'y', 'z'] as const;
interface ThreeProps { readonly disabled?: boolean | undefined; readonly legend?: string }

export function PlaceFields({ value, onCommit, legend = 'Place', disabled }: ThreeProps & { readonly value: Transform['p']; readonly onCommit: (p: Transform['p']) => void }) {
  return (
    <fieldset className="editor-three" disabled={disabled}>
      <legend>{legend}</legend>
      {AXES.map((axis, at) => (
        <NumberField
          key={axis} label={axis} unit="m" value={value[at]!} min={-50} max={50}
          onCommit={(next) => { onCommit([at === 0 ? next : value[0], at === 1 ? next : value[1], at === 2 ? next : value[2]]); }}
        />
      ))}
    </fieldset>
  );
}

const WAYS = ['lean x', 'turn y', 'roll z'] as const;

/** Shows degrees. The same turn can be written in several ways, so what a person has written stays as it is. */
export function TurnFields({ value, onCommit, legend = 'Turn', disabled }: ThreeProps & { readonly value: Transform['q']; readonly onCommit: (q: Transform['q']) => void }) {
  const [written, setWritten] = useState<{ readonly q: Transform['q']; readonly degrees: Transform['p'] } | null>(null);
  const degrees = written && sameTurn(written.q, value) ? written.degrees : degreesOf(value);
  return (
    <fieldset className="editor-three" disabled={disabled}>
      <legend>{legend}</legend>
      {WAYS.map((way, at) => (
        <NumberField
          key={way} label={way} unit="°" value={degrees[at]!} step={1} digits={1} min={-360} max={360}
          onCommit={(next) => {
            const all: Transform['p'] = [at === 0 ? next : degrees[0], at === 1 ? next : degrees[1], at === 2 ? next : degrees[2]];
            const q = turnOf(all);
            setWritten({ q, degrees: all });
            onCommit(q);
          }}
        />
      ))}
    </fieldset>
  );
}

interface RangeFieldProps {
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step?: number;
  readonly say: (value: number) => string;
  /** When the slider is let go. */
  readonly onCommit: (value: number) => void;
}

export function RangeField({ label, value, min, max, step = 0.05, say, onCommit }: RangeFieldProps) {
  const [draft, setDraft] = useState<number | null>(null);
  const finish = (): void => {
    setDraft(null);
    if (draft !== null && draft !== value) onCommit(draft);
  };
  return (
    <label className="editor-range">
      <span>{label}</span>
      <input
        type="range" min={min} max={max} step={step} value={draft ?? value} aria-valuetext={say(draft ?? value)}
        onChange={(event) => { setDraft(Number(event.target.value)); }}
        onPointerUp={finish} onKeyUp={finish} onBlur={finish} onPointerCancel={() => { setDraft(null); }}
      />
      <output>{say(draft ?? value)}</output>
    </label>
  );
}

interface ChoiceProps<T extends string> {
  readonly legend: string;
  readonly options: readonly T[];
  readonly value: T | null;
  readonly name?: (option: T) => string;
  readonly onChoose: (option: T) => void;
}

/** One of a few, next to each other. */
export function Choice<T extends string>({ legend, options, value, name = title, onChoose }: ChoiceProps<T>) {
  const group = useId();
  return (
    <fieldset className="editor-choice">
      <legend>{legend}</legend>
      {options.map(option => (
        <label key={option}>
          <input type="radio" name={group} checked={option === value} onChange={() => { onChoose(option); }} />
          <span>{name(option)}</span>
        </label>
      ))}
    </fieldset>
  );
}

export function Switch({ label, on, disabled, onChange }: { readonly label: string; readonly on: boolean; readonly disabled?: boolean; readonly onChange: (on: boolean) => void }) {
  return (
    <label className="editor-switch">
      <input type="checkbox" checked={on} disabled={disabled} onChange={(event) => { onChange(event.target.checked); }} />
      <span>{label}</span>
    </label>
  );
}

/** Opens a file. The same one may be chosen twice. */
export function FileButton({ label, accept, onFile }: { readonly label: string; readonly accept: string; readonly onFile: (file: File) => void }) {
  return (
    <label className="editor-button">
      <span>{label}</span>
      <input
        type="file" accept={accept}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) onFile(file);
        }}
      />
    </label>
  );
}

/** What could not be done, and why. It stays there for screen readers to notice when it changes. */
export function Problem({ children }: { readonly children: string | null }) {
  return <p className="editor-problem" role="alert">{children}</p>;
}

interface QuestionProps { readonly children: ReactNode; readonly yes: string; readonly onYes: () => void; readonly onNo: () => void }

/** Asks before something is done that takes other things along. */
export function Question({ children, yes, onYes, onNo }: QuestionProps) {
  const text = useId();
  const no = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const before = document.activeElement;
    no.current?.focus();
    return () => { if (before instanceof HTMLElement && before.isConnected) before.focus(); };
  }, []);
  return (
    <div className="editor-question" role="alertdialog" aria-labelledby={text} onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); onNo(); } }}>
      <div id={text}>{children}</div>
      <div className="editor-row">
        <button type="button" ref={no} onClick={onNo}>Cancel</button>
        <button type="button" className="editor-main" onClick={onYes}>{yes}</button>
      </div>
    </div>
  );
}

interface NameFormProps { readonly label: string; readonly first?: string; readonly submit: string; readonly onName: (name: string) => void; readonly onCancel?: () => void }

export function NameForm({ label, first = '', submit, onName, onCancel }: NameFormProps) {
  const [name, setName] = useState(first);
  return (
    <form
      className="editor-name"
      onSubmit={(event) => { event.preventDefault(); if (name.trim()) { onName(name.trim()); setName(''); } }}
      onKeyDown={(event) => { if (event.key === 'Escape' && onCancel) { event.stopPropagation(); onCancel(); } }}
    >
      <label><span>{label}</span><input type="text" maxLength={60} value={name} autoFocus={onCancel !== undefined} onChange={(event) => { setName(event.target.value); }} /></label>
      <button type="submit" disabled={!name.trim()}>{submit}</button>
      {onCancel && <button type="button" onClick={onCancel}>Cancel</button>}
    </form>
  );
}

interface PickListProps {
  readonly label: string;
  /** `note` is what there is to know about it beside its name. */
  readonly items: readonly { readonly id: string; readonly name?: string; readonly note?: string; readonly within?: boolean }[];
  readonly selected: string | null;
  readonly empty: string;
  readonly onSelect: (id: string) => void;
}

export function PickList({ label, items, selected, empty, onSelect }: PickListProps) {
  if (items.length === 0) return <p className="editor-hint">{empty}</p>;
  return (
    <ul className="editor-list" aria-label={label}>
      {items.map(({ id, name = title(id), note, within }) => (
        <li key={id} data-within={within || undefined}>
          <button type="button" aria-pressed={id === selected} onClick={() => { onSelect(id); }}><span>{name}</span>{note && <small>{note}</small>}</button>
        </li>
      ))}
    </ul>
  );
}

interface SavedListProps extends PickListProps {
  /** Buttons for the one that is selected, before those that every list has. */
  readonly children?: ReactNode;
  readonly onRename: (id: string, name: string) => void;
  readonly onDuplicate: (id: string) => void;
  readonly onExport: (id: string) => void;
  readonly onRemove: (id: string) => void;
}

/** Things with names that a person keeps. */
export function SavedList({ children, onRename, onDuplicate, onExport, onRemove, ...list }: SavedListProps) {
  const [renaming, setRenaming] = useState<string | null>(null);
  const id = list.items.some(one => one.id === list.selected) ? list.selected : null;
  return (
    <>
      <PickList {...list} />
      {id !== null && (renaming === id
        ? <NameForm key={id} label={`New name for ${title(id)}`} first={title(id)} submit="Rename" onName={(name) => { setRenaming(null); onRename(id, name); }} onCancel={() => { setRenaming(null); }} />
        : (
          <div className="editor-row" role="group" aria-label={title(id)}>
            {children}
            <button type="button" onClick={() => { setRenaming(id); }}>Rename</button>
            <button type="button" onClick={() => { onDuplicate(id); }}>Duplicate</button>
            <button type="button" onClick={() => { onExport(id); }}>Export</button>
            <button type="button" onClick={() => { onRemove(id); }}>Remove</button>
          </div>
        ))}
    </>
  );
}
