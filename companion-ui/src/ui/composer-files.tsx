import { FileText, Film, X } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { COMPANION_FILE_ACCEPT, COMPANION_UPLOAD_COUNT, type CompanionUpload } from '../../../src/shared/contracts/companion-attachments.js';
import { nativePhotos, prepareFile, type DraftFile } from '../lib/chat-files.js';
import '../styles/composer-files.css';

export type ComposerFiles = ReturnType<typeof useComposerFiles>;
export type SendMessage = (text: string, attachments?: readonly CompanionUpload[]) => boolean | void;

export function sendDraft(text: string, uploads: ComposerFiles | undefined, send: SendMessage): boolean {
  if (uploads?.reading) return false;
  if (!uploads?.files.length) return Boolean(text) && send(text) !== false;
  const files = uploads.files.map(({ name, mimeType, data }) => ({ name, mimeType, data }));
  try {
    if (send(text || (files.length === 1 ? 'Please take a look at this.' : 'Please take a look at these.'), files) === false) return false;
    uploads.clear();
    return true;
  } catch {
    uploads.setProblem('Could not send. Your attachments are still here. Try again.');
    return false;
  }
}

/** The two views share one draft. Ignore a delayed Photos export after a change of recipient. */
export function useComposerFiles(scope: string) {
  const [files, setFiles] = useState<readonly DraftFile[]>([]);
  const [problem, setProblem] = useState('');
  const [reading, setReading] = useState(false);
  const photos = useRef<HTMLInputElement>(null);
  const browse = useRef<HTMLInputElement>(null);
  const conversion = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setFiles([]);
    setProblem('');
    setReading(false);
    return () => { conversion.current?.abort(); };
  }, [scope]);
  async function add(selection: readonly File[] | Promise<readonly File[]>, gallery = false) {
    if (reading) return;
    const task = new AbortController();
    conversion.current = task;
    setProblem('');
    setReading(true);
    try {
      const selected = await selection;
      if (task.signal.aborted || !selected.length) return;
      if (files.length + selected.length > COMPANION_UPLOAD_COUNT) throw new Error('Choose up to four files per message.');
      const next = [...files];
      for (const file of selected) {
        next.push(await prepareFile(file, next, gallery, task.signal));
        if (task.signal.aborted) return;
      }
      setFiles(next);
    } catch (error) {
      if (!task.signal.aborted) setProblem(error instanceof Error ? error.message : 'This selection could not be opened.');
    } finally {
      if (!task.signal.aborted) setReading(false);
    }
  }
  function clear() { setFiles([]); setProblem(''); }
  function choose(input: HTMLInputElement) {
    const selected = Array.from(input.files ?? []);
    input.value = '';
    void add(selected, input === photos.current);
  }
  return { files, reading, add, clear, setProblem,
    pick: {
      photos: () => {
        const selection = nativePhotos(files);
        if (selection) void add(selection, true);
        else photos.current?.click();
      },
      browse: () => browse.current?.click(),
      disabled: reading || files.length >= COMPANION_UPLOAD_COUNT,
    },
    controls: (
      <>
        <input type="file" hidden ref={photos} accept="image/*,video/*" multiple aria-label="Choose photos or videos"
          onChange={event => choose(event.currentTarget)} />
        <input type="file" hidden ref={browse} accept={COMPANION_FILE_ACCEPT + ',image/*,video/*'} multiple aria-label="Choose files"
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
