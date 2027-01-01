import { useEngine } from './context.js';
import { Icon, type IconName } from './icons.js';

/** What has to be in reach at any moment, without opening or dragging anything. */
export function Toolbar() {
  const engine = useEngine();
  const { paused, stopped, muted, link, stage, edits } = engine;
  const button = (name: IconName, label: string, press: () => void, { disabled = false, pressed }: { readonly disabled?: boolean; readonly pressed?: boolean } = {}) => (
    <button type="button" className="tool" aria-label={label} title={label} disabled={disabled} aria-pressed={pressed} onClick={press}><Icon name={name} /></button>
  );
  return (
    <div className="toolbar" role="toolbar" aria-label="Always at hand">
      {button(paused ? 'play' : 'pause', paused ? 'Go on' : 'Pause', () => { engine.setPaused(!paused); }, { disabled: !stage })}
      {button(stopped ? 'resume' : 'stop', stopped ? 'Resume' : 'Stop everything', () => { engine.setStopped(!stopped); }, { disabled: !stage })}
      <span className="gap" />
      {button('undo', edits?.undoable ? `Undo ${edits.undoable}` : 'Undo', () => { edits?.undo(); }, { disabled: !edits?.undoable })}
      {button('redo', edits?.redoable ? `Redo ${edits.redoable}` : 'Redo', () => { edits?.redo(); }, { disabled: !edits?.redoable })}
      <span className="gap" />
      {button('view', 'Reset view', () => { stage?.resetView(); }, { disabled: !stage })}
      {button(muted ? 'muted' : 'sound', muted ? 'Turn sound on' : 'Mute', () => { void engine.setMuted(!muted); }, { disabled: !stage })}
      {link !== 'off' && button('disconnect', 'Disconnect the controller', () => { engine.disconnect(); }, { pressed: true })}
    </div>
  );
}
