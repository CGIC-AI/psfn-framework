import { useEngine } from './context.js';
import type { Answer } from './engine.js';
import { Icon } from './icons.js';
import type { Section } from './more.js';
import type { SaveFailure } from './open-project.js';
import { NOT_SAVED } from './words.js';

/** What went wrong or what is worth knowing, and what can be done about it. */
export function Notices({ onMore }: { readonly onMore: (section: Section) => void }) {
  const engine = useEngine();
  const { notice, project, preview, leaving } = engine;
  const late = project?.status === 'readOnly' && !engine.lookingOnly;
  const unsaved = project?.status === 'failed' ? project.failure : null;
  return (
    <div className="notices">
      {engine.broken !== null && (
        <div className="notice problem" role="alert">
          <p>{engine.broken} What you have saved is safe.</p>
          <button type="button" disabled={engine.progress !== null} onClick={() => { void engine.restart(); }}>Start the picture again</button>
        </div>
      )}
      {project && late && !preview && (
        <div className="notice problem" role="alert">
          <p>{NOT_SAVED[project.failure === 'conflict' ? 'conflict' : 'readOnly']} You can look around here, but nothing is saved.</p>
          <div className="row">
            <button type="button" onClick={() => { void engine.reload(); }}>Open the newest version</button>
            <button type="button" onClick={() => { project.fork().then(({ id }) => { engine.change({ last: id }); engine.say('This is a copy of its own now.'); }, (error: unknown) => { engine.fail(error); }); }}>Keep mine as a copy</button>
            <button type="button" className="plain" onClick={() => { engine.lookOnly(true); }}>Look around</button>
          </div>
        </div>
      )}
      {project && leaving && <Leaving failure={project.failure ?? 'failed'} answer={leaving} onMore={onMore} />}
      {project && unsaved && !leaving && (
        <div className="notice problem" role="alert">
          <p>{NOT_SAVED[unsaved]}</p>
          {engine.store && (
            <div className="row">
              <button type="button" onClick={() => { void project.saveNow(); }}>Try again</button>
              <button type="button" onClick={() => { void engine.exportWorld(project.id); }}>Export the last save</button>
              {unsaved === 'quota' && <button type="button" onClick={() => { onMore('worlds'); }}>Clean up</button>}
            </div>
          )}
        </div>
      )}
      <div role={notice?.kind === 'problem' ? 'alert' : 'status'} className={notice ? `notice ${notice.kind}` : undefined}>
        {notice && <><p>{notice.text}</p><button type="button" className="plain" aria-label="Close this message" onClick={() => { engine.say(null); }}><Icon name="close" /></button></>}
      </div>
    </div>
  );
}

/** The person is about to open something else, and what is open could not be saved. */
function Leaving({ failure, answer, onMore }: { readonly failure: SaveFailure; readonly answer: (next: Answer) => void; readonly onMore: (section: Section) => void }) {
  const { store } = useEngine();
  return (
    <div className="notice problem" role="alert">
      <p>{NOT_SAVED[failure]} What you have changed since the last save would be lost.</p>
      <div className="row">
        {store && <button type="button" onClick={() => { answer('again'); }}>Try again</button>}
        {failure === 'quota' && <button type="button" onClick={() => { onMore('worlds'); }}>Clean up</button>}
        <button type="button" onClick={() => { answer('leave'); }}>Go on without them</button>
        <button type="button" onClick={() => { answer('stay'); }}>Stay here</button>
      </div>
    </div>
  );
}

export function Waiting() {
  const { leaving, progress: under } = useEngine();
  // The person is asked something, so it is not they who wait.
  const progress = leaving ? null : under;
  return (
    <div className="waiting" role="status" aria-label="Progress" data-on={progress ? '' : undefined}>
      {progress && <><span>{progress.label}{progress.of ? ` · ${progress.done} of ${progress.of}` : ' …'}</span><progress max={progress.of || 1} {...progress.of ? { value: progress.done } : {}} aria-hidden="true" /></>}
    </div>
  );
}
