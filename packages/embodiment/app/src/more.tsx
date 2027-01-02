import { lazy, Suspense, useEffect, useRef } from 'react';
import { Icon } from './icons.js';
import { SettingsPanel } from './settings-panel.js';
import { Worlds } from './worlds.js';

/** Hardly anybody looks at it, so it is fetched when somebody does. */
const Diagnostics = lazy(async () => ({ default: (await import('./diagnostics-panel.js')).Diagnostics }));

const SECTIONS = { worlds: ['Worlds', Worlds], settings: ['Settings', SettingsPanel], diagnostics: ['Diagnostics', Diagnostics] } as const;
export type Section = keyof typeof SECTIONS;

/** Everything that is not about her. A dialog, so that keys and screen readers stay in it. */
export function More({ section, choose, close }: { readonly section: Section; readonly choose: (section: Section) => void; readonly close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { const shown = dialog.current!; shown.showModal(); return () => { shown.close(); }; }, []);
  const [name, Content] = SECTIONS[section];
  return (
    <dialog ref={dialog} className="dialog" aria-label={name} onCancel={(event) => { event.preventDefault(); close(); }} onClick={({ target }) => { if (target === dialog.current) close(); }}>
      <div className="dialog-inside">
        <header>
          <nav className="tabs" aria-label="Sections">
            {(Object.keys(SECTIONS) as Section[]).map(id => <button key={id} type="button" aria-pressed={id === section} onClick={() => { choose(id); }}>{SECTIONS[id][0]}</button>)}
          </nav>
          <button type="button" className="plain" aria-label="Close" onClick={close}><Icon name="close" /></button>
        </header>
        <div className="dialog-content"><Suspense fallback={<p className="soft">Loading …</p>}><Content close={close} /></Suspense></div>
      </div>
    </dialog>
  );
}
