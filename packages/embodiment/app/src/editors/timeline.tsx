import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { Clip, ClipKey } from '@cgic/psfn-embodiment/worlds';
import { title } from '../words.js';
import { reachOf, SECOND, secondsOf } from './clip-steps.js';

/** Room beside the track for half a key, in CSS pixels. */
const EDGE = 22;
const ZOOMS = [1, 2, 4, 8, 16] as const;
/** Marks on the ruler are at least so far apart, in CSS pixels, and count so many steps. */
const MARK_ROOM = 44;
const MARKS = [6, 15, 30, 60, 120, 300, 600, 1800] as const;

export const focusName = (focus: string | undefined): string => (focus === undefined ? 'Where she likes' : focus === 'viewer' ? 'You' : title(focus));
export const faceOf = ({ expressions }: ClipKey): string => (
  expressions.length === 0 ? 'Calm' : expressions.map(({ id, weight }) => `${title(id)} ${Math.round(weight * 100)} %`).join(', '));

interface TimelineProps {
  readonly clip: Clip;
  /** Where the mark is, in steps. */
  readonly mark: number;
  readonly selected: number;
  readonly onSelect: (index: number) => void;
  readonly onMark: (tick: number) => void;
  readonly onMove: (index: number, tick: number) => void;
  readonly onRemove: (index: number) => void;
}
/** A key on its way, by a hand or by the arrow keys. */
interface Moving { readonly index: number; readonly tick: number; /** The pointer, and where it took the key. */ readonly grip: { readonly id: number; readonly x: number } | null }

/** The keys of a motion along the time. Every key moves between its neighbours, and a move is one edit, however long it took. */
export function Timeline({ clip, mark, selected, onSelect, onMark, onMove, onRemove }: TimelineProps) {
  const view = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(320);
  const [zoom, setZoom] = useState<typeof ZOOMS[number]>(1);
  const [moving, setMoving] = useState<Moving | null>(null);
  const { keys, duration } = clip;

  useLayoutEffect(() => {
    const box = view.current!;
    const measure = (): void => { if (box.clientWidth > 0) setWidth(box.clientWidth); };
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(box);
    return () => { watch.disconnect(); };
  }, []);

  const scale = Math.max(1, width - 2 * EDGE) * zoom / duration;
  const at = (tick: number): number => EDGE + tick * scale;
  useEffect(() => {
    const box = view.current!;
    if (at(mark) < box.scrollLeft + EDGE || at(mark) > box.scrollLeft + box.clientWidth - EDGE) box.scrollLeft = at(mark) - box.clientWidth / 2;
  // Only a mark that moves, or another zoom, moves the view. Scrolling away by hand is fine.
  }, [mark, scale]);

  const within = (index: number, tick: number): number => {
    const [least, most] = reachOf(clip, index);
    return Math.min(most, Math.max(least, Math.round(tick)));
  };
  const finish = (): void => {
    setMoving(null);
    if (moving && moving.tick !== keys[moving.index]?.tick) onMove(moving.index, moving.tick);
  };
  const take = (event: PointerEvent<HTMLElement>, index: number): void => {
    onSelect(index);
    if (event.button !== 0 || index === 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setMoving({ index, tick: keys[index]!.tick, grip: { id: event.pointerId, x: event.clientX } });
  };
  const drag = (event: PointerEvent): void => {
    if (moving?.grip?.id !== event.pointerId) return;
    setMoving({ ...moving, tick: within(moving.index, keys[moving.index]!.tick + (event.clientX - moving.grip.x) / scale) });
  };
  const press = (event: KeyboardEvent, index: number): void => {
    const by = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -SECOND / 2, PageUp: SECOND / 2 }[event.key];
    if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); onRemove(index); }
    if (event.key === 'Escape' && moving) { event.stopPropagation(); setMoving(null); }
    if (by === undefined) return;
    event.preventDefault();
    const from = moving?.index === index ? moving.tick : keys[index]!.tick;
    setMoving({ index, tick: within(index, from + by * (event.shiftKey ? 10 : 1)), grip: null });
  };

  const tickOf = (index: number): number => (moving?.index === index ? moving.tick : keys[index]!.tick);
  const every = MARKS.find(ticks => ticks * scale >= MARK_ROOM) ?? MARKS.at(-1)!;
  const marks = Array.from({ length: Math.floor(duration / every) + 1 }, (_, index) => index * every);
  const lanes = [['Pose', (key: ClipKey) => title(key.pose)], ['Face', faceOf], ['Looks at', (key: ClipKey) => focusName(key.focus)]] as const;

  return (
    <div className="editor-timeline">
      <div className="editor-track-view" ref={view} role="group" aria-label="Timeline">
        <div className="editor-track" style={{ width: 2 * EDGE + duration * scale }}>
          <div className="editor-ruler" aria-hidden="true">{marks.map(tick => <span key={tick} style={{ left: at(tick) }}>{Number((tick / SECOND).toFixed(2))}</span>)}</div>
          <input
            className="editor-scrub" type="range" aria-label="Moment" min={0} max={duration} step={1} value={mark} aria-valuetext={secondsOf(mark)}
            onChange={(event) => { onMark(Number(event.target.value)); }}
          />
          <div className="editor-keys">
            {keys.map((key, index) => (
              <button
                // A key stays the same one while it moves, as none passes another.
                key={index} type="button" role="slider" className="editor-key" style={{ left: at(tickOf(index)) }} data-moving={moving?.index === index || undefined}
                aria-label={`Key ${index + 1}`} aria-valuemin={reachOf(clip, index)[0]} aria-valuemax={reachOf(clip, index)[1]} aria-valuenow={tickOf(index)}
                aria-valuetext={`${secondsOf(tickOf(index))}, ${title(key.pose)}`} aria-readonly={index === 0 || undefined} aria-current={index === selected || undefined}
                onFocus={() => { onSelect(index); }} onKeyDown={(event) => { press(event, index); }} onKeyUp={() => { if (moving && !moving.grip) finish(); }}
                onBlur={() => { if (moving && !moving.grip) finish(); }} onPointerDown={(event) => { take(event, index); }} onPointerMove={drag}
                onPointerUp={(event) => { if (moving?.grip?.id === event.pointerId) finish(); }} onPointerCancel={() => { setMoving(null); }}
              ><span>{index + 1}</span></button>
            ))}
          </div>
          {lanes.map(([name, say]) => (
            <div key={name} className="editor-lane" role="group" aria-label={name}>
              {keys.map((key, index) => {
                const from = at(tickOf(index));
                return <span key={index} title={say(key)} data-current={index === selected || undefined} style={{ left: from, width: at(index + 1 < keys.length ? tickOf(index + 1) : duration) - from }}>{say(key)}</span>;
              })}
            </div>
          ))}
          <div className="editor-now" aria-hidden="true" style={{ left: at(mark) }} />
        </div>
      </div>
      <p className="editor-hint">Below the keys: her pose, her face, and what she looks at.</p>
      <div className="editor-row" role="group" aria-label="Zoom">
        <button type="button" aria-label="Zoom out" disabled={zoom === ZOOMS[0]} onClick={() => { setZoom(ZOOMS[ZOOMS.indexOf(zoom) - 1]!); }}>−</button>
        <button type="button" aria-label="Zoom in" disabled={zoom === ZOOMS.at(-1)} onClick={() => { setZoom(ZOOMS[ZOOMS.indexOf(zoom) + 1]!); }}>+</button>
        <button type="button" disabled={zoom === 1} onClick={() => { setZoom(1); }}>Show all</button>
      </div>
    </div>
  );
}
