import { FileText, Film, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { COMPANION_FILE_ACCEPT, COMPANION_UPLOAD_COUNT } from '../../../src/shared/contracts/companion-attachments.js';
import { prepareFile, type DraftFile } from '../lib/chat-files.js';
import '../styles/composer-files.css';

/** Lives only in the keyed composer. A switch of person, companion or thread drops every draft file. */
export function useComposerFiles() {
  const [files, setFiles] = useState<readonly DraftFile[]>([]);
  const [problem, setProblem] = useState('');
  const [reading, setReading] = useState(false);
  const photos = useRef<HTMLInputElement>(null);
  const browse = useRef<HTMLInputElement>(null);
  async function add(selected: readonly File[]) {
    if (reading || !selected.length) return;
    setProblem('');
    if (files.length + selected.length > COMPANION_UPLOAD_COUNT) {
      setProblem('Choose up to four files per message.');
      return;
    }
    setReading(true);
    try {
      const next = [...files];
      for (const file of selected) next.push(await prepareFile(file, next));
      setFiles(next);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'This selection could not be opened.');
    } finally { setReading(false); }
  }
  function clear() { setFiles([]); setProblem(''); }
  function choose(input: HTMLInputElement) {
    const selected = Array.from(input.files ?? []);
    input.value = '';
    void add(selected);
  }
  return { files, reading, add, clear, setProblem,
    pick: {
      photos: () => photos.current?.click(),
      browse: () => browse.current?.click(),
      disabled: reading || files.length >= COMPANION_UPLOAD_COUNT,
    },
    controls: (
      <>
        <input type="file" hidden ref={photos} accept="image/*,video/*" multiple aria-label="Choose photos or videos"
          onChange={event => choose(event.currentTarget)} />
        <input type="file" hidden ref={browse} accept={COMPANION_FILE_ACCEPT} multiple aria-label="Choose files"
          onChange={event => choose(event.currentTarget)} />
        {(files.length > 0 || reading || problem) && (
          <div className="composer-files" aria-label="Message attachments" role="group">
            {files.length > 0 && <div className="composer-files-list">
              {files.map((file, index) => (
                <div key={index} className="composer-file">
                  {file.mimeType.startsWith('image/') ? <img src={`data:${file.mimeType};base64,${file.data}`} alt="" />
                    : file.mimeType.startsWith('video/') ? <Film aria-hidden /> : <FileText aria-hidden />}
                  <span title={file.name}>{file.name}</span>
                  <button type="button" aria-label={'Remove ' + file.name} disabled={reading}
                    onClick={() => { setFiles(files.filter((_, i) => i !== index)); setProblem(''); }}><X aria-hidden /></button>
                </div>
              ))}
            </div>}
            {reading && <span role="status">Preparing attachments…</span>}
            {problem && <div role="alert">{problem}
              <button type="button" aria-label="Dismiss attachment message" onClick={() => setProblem('')}><X aria-hidden /></button>
            </div>}
          </div>
        )}
      </>
    ),
  };
}
