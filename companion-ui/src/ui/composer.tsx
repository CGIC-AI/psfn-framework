import {
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  CircleStop,
  Mic,
  Plus,
  Send,
} from 'lucide-react';
import type { ComposerController } from './composer-controller.js';
import type { CompanionUpload } from '../../../src/shared/contracts/companion-attachments.js';
import { useComposerFiles } from './composer-files.js';
import { AttachmentMenu } from './context-layers.js';
import { ReadAloudButton } from './read-aloud-button.js';
import type { SightController } from './use-sight.js';

export function Composer({
  canSend,
  takesFiles,
  voiceStopActive,
  generationStopActive,
  controller,
  micActive,
  onSendText,
  onStopGeneration,
  onStopVoicePlayback,
  onToggleMic,
  readAloud,
  onToggleReadAloud,
  sight,
  targetLabel,
}: {
  canSend: boolean;
  takesFiles?: boolean;
  voiceStopActive: boolean;
  generationStopActive: boolean;
  controller: ComposerController;
  micActive: boolean;
  onSendText: (text: string, attachments?: readonly CompanionUpload[]) => boolean | void;
  onStopGeneration: () => void;
  onStopVoicePlayback: () => void;
  onToggleMic: () => void;
  readAloud: boolean;
  /** Undefined where she has no voice. */
  onToggleReadAloud?: (() => void) | undefined;
  /** Undefined where she cannot look. */
  sight?: SightController | undefined;
  targetLabel?: string;
}) {
  const uploads = useComposerFiles();
  const attached = uploads.files.length > 0;
  const available = takesFiles && !targetLabel;
  function submit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    const text = controller.input.trim();
    if (!canSend || uploads.reading || (!text && !attached) || (attached && !available)) return;
    const files = uploads.files.map(({ name, mimeType, data }) => ({ name, mimeType, data }));
    try {
      const sent = attached
        ? onSendText(text || (files.length === 1 ? 'Please take a look at this.' : 'Please take a look at these.'), files)
        : onSendText(text);
      if (sent !== false) { controller.clearInput(); uploads.clear(); controller.setAttachmentMenuOpen(false); }
    } catch (error) {
      if (!attached) throw error;
      uploads.setProblem('Could not send. Your attachments are still here. Try again.');
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  }

  return (
    <form className="composer-shell" onSubmit={submit}
      onDragOver={event => { if (available && event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
      onDrop={event => {
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        if (available) void uploads.add(Array.from(event.dataTransfer.files));
      }}>
      {available && uploads.controls}
      <div className="composer-menu-wrap">
        <button
          className="composer-button"
          type="button"
          disabled={!sight && !available}
          onClick={() => controller.setAttachmentMenuOpen((value) => !value)}
          aria-expanded={controller.attachmentMenuOpen}
          aria-label="Open attachment menu"
        >
          <Plus aria-hidden />
        </button>
        {controller.attachmentMenuOpen && (sight || available) && (
          <AttachmentMenu sight={sight} pick={available ? uploads.pick : undefined} onChosen={() => { controller.setAttachmentMenuOpen(false); }} />
        )}
      </div>
      <textarea
        ref={controller.inputRef}
        value={controller.input}
        onChange={(event) => controller.setInput(event.target.value)}
        onKeyDown={handleKeyDown}
        onPaste={event => {
          if (!available || !event.clipboardData.files.length) return;
          event.preventDefault();
          void uploads.add(Array.from(event.clipboardData.files));
        }}
        placeholder={targetLabel ? `Message shard ${targetLabel}...` : 'Message your companion...'}
        rows={1}
        disabled={!canSend}
        aria-label={targetLabel ? `Message shard ${targetLabel}` : 'Message your companion'}
      />
      <div className="composer-voice">
        {onToggleReadAloud && (
          <ReadAloudButton className="composer-button read-aloud" on={readAloud} onToggle={onToggleReadAloud} />
        )}
        <div className="mic-control">
          <button
            className={`composer-button mic-button ${micActive ? 'active' : ''} voice`}
            type="button"
            onClick={onToggleMic}
            disabled={!canSend && !micActive}
            title="Voice chat sends spoken turns to your companion"
            aria-label="Toggle voice chat"
          >
            <Mic aria-hidden />
          </button>
          <span className="mic-mode">Voice</span>
        </div>
      </div>
      <StopOrSendButton
        canSend={canSend && !uploads.reading && (!attached || Boolean(available))}
        generationStopActive={generationStopActive}
        hasText={Boolean(controller.input.trim()) || attached}
        onStopGeneration={onStopGeneration}
        onStopVoicePlayback={onStopVoicePlayback}
        voiceStopActive={voiceStopActive}
      />
    </form>
  );
}

/**
 * Voice playback stop keeps priority; otherwise an in-flight companion turn
 * with no drafted text exposes an explicit stop-generation control so people
 * can interrupt without sending a new message or disconnecting. Drafted text
 * keeps the send affordance, which already talks over speech on send.
 */
function StopOrSendButton({
  canSend,
  generationStopActive,
  hasText,
  onStopGeneration,
  onStopVoicePlayback,
  voiceStopActive,
}: {
  canSend: boolean;
  generationStopActive: boolean;
  hasText: boolean;
  onStopGeneration: () => void;
  onStopVoicePlayback: () => void;
  voiceStopActive: boolean;
}) {
  const stopGenerationActive = !voiceStopActive && generationStopActive && !hasText;
  const stopActive = voiceStopActive || stopGenerationActive;
  const onStop = voiceStopActive ? onStopVoicePlayback : onStopGeneration;
  return (
    <button
      className={`send-button ${stopActive ? 'stop-playback' : ''}`}
      type={stopActive ? 'button' : 'submit'}
      onClick={stopActive ? onStop : undefined}
      disabled={!stopActive && (!canSend || !hasText)}
      aria-label={voiceStopActive
        ? 'Stop voice playback'
        : stopGenerationActive
          ? 'Stop generating'
          : 'Send message'}
    >
      {stopActive ? <CircleStop aria-hidden /> : <Send aria-hidden />}
    </button>
  );
}
