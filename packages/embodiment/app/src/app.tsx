import { useEffect, useState } from 'react';
import { useEngine } from './context.js';
import { isTyping, shortcutOf } from './keys.js';
import { More, type Section } from './more.js';
import { Notices, Waiting } from './notices.js';
import { PreviewPanel } from './preview-panel.js';
import { Start } from './start.js';
import { Workspace } from './workspace.js';

export function App() {
  const engine = useEngine();
  const [more, setMore] = useState<Section | null>(null);
  useEffect(() => {
    const press = (event: KeyboardEvent): void => {
      const shortcut = shortcutOf(event);
      if (!shortcut || isTyping(event.target) || document.querySelector('dialog[open]') || !engine.project) return;
      event.preventDefault();
      if (shortcut === 'save') void engine.project.saveNow();
      else engine.edits?.[shortcut]();
    };
    addEventListener('keydown', press);
    return () => { removeEventListener('keydown', press); };
  }, [engine]);
  const { project, preview } = engine;
  return (
    <>
      {project || preview ? <Workspace onMore={setMore}>{preview && <PreviewPanel key={preview.candidate.world.avatar.id} />}</Workspace> : <Start onMore={setMore} />}
      <Notices onMore={setMore} />
      <Waiting />
      {more && <More section={more} choose={setMore} close={() => { setMore(null); }} />}
    </>
  );
}
