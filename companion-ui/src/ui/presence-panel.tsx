import { CircleStop, Keyboard, LogIn, Mic, Plus, Send } from 'lucide-react';
import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react';
import type { TurnState } from '../lib/embodiment/director.js';
import { fullScreen } from '../lib/full-screen.js';
import type { HubStreamState } from '../lib/stream/hub-stream.js';
import type { AccessState } from './companion-access.js';
import type { ComposerController } from './composer-controller.js';
import { sendDraft, type ComposerFiles, type SendMessage } from './composer-files.js';
import { AttachmentMenu } from './context-layers.js';
import { FullScreenHint } from './full-screen.js';
import { MessageContent } from './message-content.js';
import { ReadAloudButton } from './read-aloud-button.js';
import { SightButton, useControlMenu } from './sight-view.js';
import type { SightController } from './use-sight.js';
import type { BrowserMicrophoneState } from './use-browser-microphone.js';
import '../styles/presence-panel.css';

/** What is going on between her and the person right now, in one word. */
export type Presence = 'signed_out' | 'apart' | 'connecting' | 'speaking' | 'thinking' | 'listening' | 'here';

/** A reading of signals the app already has; it keeps no state of its own. */
export function presenceOf({ access, connecting, hearing, speaking, playing, stream }: {
  access: AccessState['state'];
  connecting: boolean;
  /** The microphone is on. */
  hearing: boolean;
  /** Her voice can be heard, or is about to be. */
  speaking: boolean;
  /** It can be heard at this moment. */
  playing: boolean;
  stream: Pick<HubStreamState, 'connection' | 'liveAssistant' | 'liveUser' | 'phase'>;
}): Presence {
  if (access === 'signed_out') return 'signed_out';
  if (access === 'loading' || connecting || stream.connection === 'connecting' || stream.connection === 'connected') return 'connecting';
  if (access === 'offline' || stream.connection !== 'ready') return 'apart';
  // What she has not said yet waits until nobody else talks.
  if (playing || ((speaking || stream.liveAssistant) && !stream.liveUser)) return 'speaking';
  if (stream.phase === 'responding') return 'thinking';
  return hearing ? 'listening' : 'here';
}

/** What her body makes of it. */
export function turnOf(presence: Presence): TurnState {
  return presence === 'speaking' ? 'talking' : presence === 'thinking' || presence === 'listening' ? presence : 'idle';
}

export const STATE_COPY: Readonly<Record<Presence, string | null>> = {
  signed_out: 'You are signed out',
  apart: 'Not connected',
  connecting: 'Connecting…',
  speaking: 'Speaking',
  thinking: 'Thinking…',
  listening: 'Listening…',
  here: null,
};
/** Subtitles stay for as long as somebody needs to read them, and a moment after her voice ends. */
const readingMs = (text: string): number => Math.min(30_000, 3_000 + text.length * 60);
const LINGER_MS = 3_000;

function useSubtitles(stream: HubStreamState, speaking: boolean): string | null {
  const last = stream.messages.at(-1);
  const reply = stream.liveAssistant ?? (last?.role === 'assistant' ? last : null);
  const busy = speaking || stream.liveAssistant !== null;
  const [lingerUntil, setLingerUntil] = useState(0);
  const [, lookAgain] = useState(0);
  const until = reply ? Math.max(lingerUntil, Date.parse(reply.receivedAt) + readingMs(reply.content)) : 0;
  const left = until - Date.now();
  useEffect(() => {
    if (busy) return () => { setLingerUntil(Date.now() + LINGER_MS); };
  }, [busy]);
  useEffect(() => {
    if (busy || until <= Date.now()) return;
    const timer = setTimeout(() => { lookAgain(count => count + 1); }, until - Date.now());
    return () => { clearTimeout(timer); };
  }, [busy, until]);
  return reply && (busy || left > 0) ? reply.content : null;
}

/** Everything needed to be with her without leaving her: her words, a voice, a way to stop, a way to write. */
export function PresencePanel({
  label, presence, stream, speaking, microphone, voiceAvailable, readAloud, composer, sight, uploads,
  onToggleVoice, onToggleReadAloud, onSend, onSignIn, onStop,
}: {
  label: string;
  presence: Presence;
  stream: HubStreamState;
  speaking: boolean;
  microphone: BrowserMicrophoneState;
  voiceAvailable: boolean;
  readAloud: boolean;
  composer: Pick<ComposerController, 'input' | 'setInput' | 'clearInput'>;
  /** Undefined where she cannot look. */
  sight?: SightController | undefined;
  onToggleVoice: () => void;
  /** Undefined where she has no voice. */
  onToggleReadAloud?: (() => void) | undefined;
  uploads?: ComposerFiles | undefined;
  onSend: SendMessage;
  onSignIn: () => void;
  /** Undefined while there is nothing to stop. */
  onStop?: (() => void) | undefined;
}) {
  const [writing, setWriting] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const attached = Boolean(uploads?.files.length);
  const subtitles = useSubtitles(stream, speaking);
  const last = stream.messages.at(-1);
  const heard = stream.liveUser?.content ?? (presence === 'thinking' && last?.role === 'user' ? last.content : null);
  // A reply counts from its first word on.
  const saidSoFar = stream.messages.length + (stream.liveAssistant ? 1 : 0);
  useEffect(() => { fullScreen.wake(); }, [saidSoFar]);
  const connected = !['signed_out', 'apart', 'connecting'].includes(presence);
  const hearing = microphone.phase === 'active';
  // That she listens is said already. This is left for what somebody has to know or do.
  const microphoneDetail = microphone.phase === 'requesting' || microphone.phase === 'error'
    || (hearing && (!microphone.wakeLockHeld || !connected))
    ? microphone.detail : null;

  function submit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (!connected || !sendDraft(composer.input.trim(), uploads, onSend)) return;
    composer.clearInput();
    // On a phone the keyboard would go on hiding her.
    if (window.matchMedia?.('(pointer: coarse)').matches) setWriting(false);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      setWriting(false);
    }
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  }

  return (
    <div className="presence-panel" data-presence={presence}>
      {STATE_COPY[presence] && <p className={`presence-state ${connected ? 'fades' : ''}`} role="status">{STATE_COPY[presence]}</p>}
      {heard && <p className="presence-heard">{heard}</p>}
      {subtitles && (
        <div className="presence-subtitles" aria-live="polite" aria-busy={stream.liveAssistant !== null} aria-label={`${label} says`} role="region" tabIndex={0}>
          <MessageContent content={subtitles} />
        </div>
      )}
      {uploads?.controls}
      {(writing || attached) && (
        <form className="presence-composer" onSubmit={submit}>
          <textarea
            ref={input}
            autoFocus={writing}
            onFocus={() => setWriting(true)}
            onPaste={event => {
              if (!uploads || !event.clipboardData.files.length) return;
              event.preventDefault();
              void uploads.add(Array.from(event.clipboardData.files));
            }}
            rows={1}
            value={composer.input}
            onChange={event => { composer.setInput(event.target.value); }}
            onKeyDown={handleKeyDown}
            placeholder={`Write to ${label}…`}
            aria-label={`Write to ${label}`}
          />
          <button type="submit" aria-label={`Send to ${label}`} disabled={!connected || uploads?.reading || (!attached && !composer.input.trim())}><Send aria-hidden /></button>
        </form>
      )}
      {microphoneDetail && <p className="presence-detail" role="status">{microphoneDetail}</p>}
      <FullScreenHint />
      {presence === 'signed_out' ? (
        <button type="button" className="presence-sign-in" onClick={onSignIn}><LogIn aria-hidden /> Sign in</button>
      ) : (
        <div className="presence-controls">
          <div className="presence-showing fades">
            {sight && <SightButton sight={sight} disabled={!connected} />}
            {uploads && <AttachButton uploads={uploads} disabled={!connected} />}
          </div>
          <button type="button" className={`presence-voice fades ${hearing ? 'active' : ''}`} aria-pressed={hearing} data-in-use={hearing || undefined}
            aria-label={hearing ? 'Stop hands-free voice' : 'Start hands-free voice'}
            disabled={!voiceAvailable && !hearing} onClick={onToggleVoice}><Mic aria-hidden /></button>
          <div className="presence-hearing fades" data-in-use={onStop ? true : undefined}>
            {onToggleReadAloud && <ReadAloudButton className="read-aloud" on={readAloud} onToggle={onToggleReadAloud} />}
            {onStop && (
              <button type="button" className="presence-stop" onClick={onStop}
                aria-label={speaking ? `Stop ${label} speaking` : 'Stop this reply'}><CircleStop aria-hidden /></button>
            )}
            <button type="button" className="presence-write" aria-expanded={writing} aria-label="Write a message" disabled={!connected && !writing}
              onClick={() => {
                if (writing) input.current?.blur();
                else input.current?.focus();
                setWriting(!writing);
              }}><Keyboard aria-hidden /></button>
          </div>
        </div>
      )}
    </div>
  );
}

function AttachButton({ uploads, disabled }: { uploads: ComposerFiles; disabled: boolean }) {
  const { anchor, open, setOpen } = useControlMenu();
  return (
    <div ref={anchor} className="composer-menu-wrap" onKeyDown={event => {
      if (open && event.key === 'Escape') { event.preventDefault(); setOpen(false); }
    }}>
      <button type="button" aria-label="Open attachment menu" aria-expanded={open} disabled={disabled || uploads.pick.disabled}
        onClick={() => setOpen(!open)}><Plus aria-hidden /></button>
      {open && <AttachmentMenu pick={uploads.pick} onChosen={() => setOpen(false)} />}
    </div>
  );
}
