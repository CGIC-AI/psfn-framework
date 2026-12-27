import {
  BookOpen, Box, Camera, ChevronLeft, ChevronRight, CircleStop, Heart, LogIn, LogOut, MessageCircle,
  Mic, RefreshCw, Send, Smartphone, UserRound, Volume2, VolumeX, X, type LucideIcon,
} from 'lucide-react';
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { hudSpeech } from '../../../src/shared/utils/hud-speech.js';
import { companionAvatarUrl, type FleetRosterCompanion } from '../lib/fleet-roster.js';
import type { HubStreamState } from '../lib/stream/hub-stream.js';
import type { BodyInputs } from './avatar-view.js';
import { CompanionStage } from './companion-stage.js';
import { STATE_COPY, useSubtitles, type Presence } from './presence-panel.js';
import { SightTiles } from './sight-view.js';
import type { BrowserMicrophoneState } from './use-browser-microphone.js';
import type { useCompanionTouch } from './use-companion-touch.js';
import type { SightController } from './use-sight.js';
import { useSpriteInputs } from './use-sprite-inputs.js';
import '../styles/display-hud.css';

interface HudProps {
  label: string;
  roster: readonly FleetRosterCompanion[];
  selected: string | null;
  onSelect: (id: string) => void;
  onReconnect: () => void;
  onLogin: () => void;
  onLogout: (() => void) | undefined;
  canSend: boolean;
  presence: Presence;
  stream: HubStreamState;
  body: BodyInputs;
  mouthOpen: boolean;
  speaking: boolean;
  touch: ReturnType<typeof useCompanionTouch>;
  pending: boolean;
  microphone: BrowserMicrophoneState;
  onVoice: (() => void) | undefined;
  readAloud: boolean;
  onReadAloud: (() => void) | undefined;
  sight: SightController | undefined;
  onStop: (() => void) | undefined;
  onSend: (message: string) => boolean;
  problem: string | null;
}

/** The roster picture is optional. The little face needs neither a sprite sheet nor WebGL. */
function Portrait({ reference, stream, mouthOpen, happy }: {
  reference: string | undefined; stream: HubStreamState; mouthOpen: boolean; happy: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const src = reference && companionAvatarUrl(reference);
  const { base, toolPhase } = useSpriteInputs(stream.emotion, stream.toolActivity.at(-1) ?? null);
  if (src && !failed) return <img src={src} alt="" data-expression={base ?? undefined} data-tool-active={toolPhase === 'started'} referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
  const smile = happy || base === 'happy' || base === 'love' || base === 'laughing' || base === 'excited';
  const sad = base === 'sad' || base === 'anxious';
  return (
    <svg viewBox="0 0 100 100" aria-hidden fill="none" stroke="currentColor" strokeWidth="5" strokeLinecap="round">
      <path d="M16 48Q16 15 50 15T84 48V62C84 91 16 91 16 62Z" />
      <path d="M42 16Q47 31 66 31" />
      <g className="hud-eyes">
        {smile ? <path d="M29 53q5-10 10 0m22 0q5-10 10 0" /> : <path d="M34 48v6m32-6v6" />}
      </g>
      <path d="M25 61h5m40 0h5" stroke="#ffacbb" />
      {mouthOpen ? <ellipse cx="50" cy="66" rx="5" ry="4" fill="currentColor" />
        : <path d={sad ? 'M44 68q6-6 12 0' : 'M44 64q6 6 12 0'} strokeWidth="4" />}
    </svg>
  );
}

interface Action {
  key: string;
  label: string;
  icon: LucideIcon;
  run: () => void;
}

type Panel = 'quiet' | 'menu' | 'write' | 'voice' | 'camera' | 'companions' | 'logout' | 'read';

/** Swipes arrive as arrow keys, a pinch as Enter. Keep one choice visible at a time.
 * Remember the action by name so a change in capabilities cannot retarget a pinch. */
export function DisplayHud(props: HudProps) {
  const { label, canSend, presence, stream, touch, body, microphone, sight, onVoice, onReadAloud, onLogout, onStop } = props;
  const [panel, setPanel] = useState<Panel>('quiet');
  const [choice, setChoice] = useState('');
  const [hint, setHint] = useState(true);
  const [model, setModel] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [pages, setPages] = useState<string[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const reply = useSubtitles(stream, props.speaking);
  const petted = useMemo(() => touch.petted ? { kind: 'headpat' as const } : null, [touch.petted]);
  const listening = microphone.phase === 'active' || microphone.phase === 'requesting';
  const looking = Boolean(sight?.feeds.camera || sight?.requesting);
  const recording = listening || looking;
  const signedOut = presence === 'signed_out';
  const portrait = props.roster.find(item => item.companionId === props.selected)?.avatarRef;
  const caption = stream.liveUser?.content || hudSpeech(reply ?? '', Boolean(stream.liveAssistant));
  const latest = stream.messages.at(-1);
  const lastSpeech = latest?.role === 'assistant' ? hudSpeech(latest.content) : '';
  const issue = props.problem ?? sight?.problem ?? (microphone.phase === 'error' ? 'Mic unavailable. Try Message or check permissions.' : null);
  const showModel = model && canSend && body.avatar;

  useEffect(() => {
    if (!canSend) { setPanel('quiet'); return; }
    const timer = window.setTimeout(() => setHint(false), 5000);
    return () => window.clearTimeout(timer);
  }, [canSend]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => { if (issue) setNotice(issue); }, [issue]);
  useEffect(() => {
    if (panel === 'write') { input.current?.focus(); return; }
    if (panel === 'quiet') return;
    const timer = window.setTimeout(() => setPanel('quiet'), panel === 'read' ? 20_000 : 8000);
    return () => window.clearTimeout(timer);
  }, [panel, choice]);

  function close() { setPanel('quiet'); setHint(false); }
  function stopRecording() {
    if (listening) onVoice?.();
    if (looking) sight?.stop();
    close();
  }

  const actions: Action[] = [];
  function add(key: string, label: string, icon: LucideIcon, run: () => void) {
    actions.push({ key, label, icon, run });
  }
  function open(next: Panel, key: string) {
    setHint(false);
    setChoice(key);
    setPanel(next);
  }
  const confirm = panel === 'voice' || panel === 'camera' || panel === 'logout';
  if (confirm) {
    if (panel === 'voice' && onVoice && !listening) add('start', 'Start listening', Mic, onVoice);
    if (panel === 'camera' && sight && !looking) add('start', 'Start camera', Camera, () => sight.toggle('camera'));
    if (panel === 'logout' && onLogout) add('start', 'Sign out', LogOut, onLogout);
    add('cancel', 'Cancel', X, close);
  } else if (panel === 'read') {
    for (let i = 0; i < pages.length; i++) add(String(i), `Close · ${i + 1} / ${pages.length}`, X, close);
  } else if (panel === 'companions') {
    for (const person of props.roster) {
      add(person.companionId, person.displayName, UserRound, () => props.onSelect(person.companionId));
    }
    add('cancel', 'Cancel', X, close);
  } else {
    if (canSend) {
      add('write', 'Message', MessageCircle, () => open('write', ''));
      if (onVoice) add('voice', listening ? 'Stop microphone' : 'Talk', Mic, listening ? onVoice : () => open('voice', 'start'));
      if (sight?.choices.includes('camera')) {
        add('camera', looking ? 'Stop camera' : 'Camera', Camera, looking ? () => sight.stop() : () => open('camera', 'start'));
      }
      if (sight?.feeds.camera) add('look', 'What do you see?', Camera, () => { props.onSend('What do you see?'); });
      if (listening && looking) add('stop-capture', 'Stop both', CircleStop, stopRecording);
      add('pat', 'Headpat', Heart, touch.headpat);
      if (lastSpeech) {
        add('read', 'Last reply', BookOpen, () => {
          setPages(captionPages(lastSpeech));
          open('read', '0');
        });
      }
      if (onStop) add('stop', 'Stop reply', CircleStop, onStop);
      if (onReadAloud) add('hear', props.readAloud ? 'Mute replies' : 'Hear replies', props.readAloud ? VolumeX : Volume2, onReadAloud);
      if (body.avatar) add('model', model ? 'Mini avatar' : '3D avatar', Box, () => setModel(!model));
    } else if (signedOut) add('login', 'Sign in', LogIn, props.onLogin);
    else if (presence === 'apart') add('retry', 'Reconnect', RefreshCw, props.onReconnect);
    if (props.roster.length > 1) add('who', 'Switch companion', UserRound, () => open('companions', props.selected ?? 'cancel'));
    add('exit', 'Exit HUD', Smartphone, () => window.location.assign('/companion-ui/'));
    if (onLogout) add('logout', 'Sign out', LogOut, () => open('logout', 'cancel'));
  }

  const index = actions.findIndex(action => action.key === choice);
  const visible = panel !== 'quiet' && panel !== 'write';
  const action = visible ? actions[index] : undefined;
  function move(step: number) {
    const next = index < 0 ? 0 : (index + step + actions.length) % actions.length;
    open(visible ? panel : 'menu', actions[visible ? next : step < 0 ? actions.length - 1 : 0]!.key);
  }
  function pinch() {
    if (action) { close(); action.run(); }
    else if (sight?.feeds.camera) open('menu', 'look');
    else if (recording) stopRecording();
    else if (!canSend && (signedOut || presence === 'apart')) actions[0]!.run();
    else move(1);
  }

  const keyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.defaultPrevented) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (panel === 'quiet' && recording) stopRecording();
      else close();
      return;
    }
    if (panel === 'write' || document.hidden) return;
    if (event.key === 'Enter' && event.target instanceof HTMLButtonElement && event.target.matches(':focus-visible')) return;
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
    if (!step && event.key !== 'Enter') return;
    event.preventDefault();
    if (step) move(step);
    else if (!event.repeat) pinch();
  });
  useEffect(() => {
    const hide = () => { if (document.hidden) close(); };
    window.addEventListener('keydown', keyDown);
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.removeEventListener('keydown', keyDown);
      document.removeEventListener('visibilitychange', hide);
    };
  }, []);

  const question = panel === 'voice' ? 'Send microphone audio for transcription until you stop?'
    : panel === 'camera' ? 'Send stills to the vision provider with messages and while you speak?'
      : panel === 'logout' ? 'Sign out of Companion on this device?' : null;
  const status = STATE_COPY[presence] ?? 'Here';
  const Icon = action?.icon;
  const stopLabel = listening && looking ? 'Stop mic and camera' : listening ? 'Stop mic' : 'Stop camera';
  return (
    <main className="display-hud" aria-label="Glasses HUD" data-presence={presence}>
      <div className="hud-square">
        <button type="button" className="hud-wake" onClick={() => panel === 'quiet' ? pinch() : close()}
          aria-label={panel === 'quiet' ? 'Show controls' : 'Hide controls'} />
        <header>
          {showModel ? (
            <div className="hud-model">
              <CompanionStage {...body} avatar={showModel} label={label} active animated hud touch={petted}
                scene={{ ...body.scene, backdrop: 'studio', shot: 'bust', quality: 'light' }}
                onTouch={() => false} onOtherAppearance={() => {
                  setModel(false);
                  setNotice('3D unavailable. Using the mini avatar.');
                }} />
            </div>
          ) : (
            <div className="hud-portrait" data-talking={props.mouthOpen}>
              <Portrait reference={portrait} stream={stream} mouthOpen={props.mouthOpen} happy={touch.petted} />
            </div>
          )}
          <div className="hud-name">
            <strong>{label}</strong>
            <span>{status}</span>
            {canSend && props.pending && <small>Review on phone</small>}
          </div>
          {touch.petted && <Heart className="hud-heart" fill="currentColor" aria-hidden />}
        </header>
        {sight?.feeds.camera && <SightTiles sight={sight} label={label} />}
        <div className="hud-bottom">
          {sight?.feeds.camera && (
            <div className="hud-sight" role="status">
              {sight.delivery ?? (panel === 'quiet' ? 'Pinch for photo options' : 'Camera on')}
            </div>
          )}
          {recording && <button type="button" className="hud-stop" onClick={stopRecording}>
            <CircleStop aria-hidden />{stopLabel}
          </button>}
          <div role="status" aria-live="polite" className="hud-caption"
            data-dialogue={panel === 'read' || Boolean(!question && !notice && !stream.liveUser && caption)}>
            {panel === 'read' && canSend ? pages[index] : question ?? notice ?? (canSend && caption ? compactCaption(caption) : null)}
          </div>
          {panel === 'write' && <form onSubmit={event => {
            event.preventDefault();
            if (!draft.trim() || !canSend) return;
            if (!props.onSend(draft.trim())) return;
            setDraft('');
            close();
          }}>
            <input ref={input} type="text" enterKeyHint="send" aria-label={`Message ${label}`} placeholder="Your message"
              value={draft} onChange={event => setDraft(event.target.value)} />
            <button type="submit" aria-label="Send" disabled={!canSend || !draft.trim()}><Send aria-hidden /></button>
          </form>}
          {action && Icon ? (
            <div className="hud-controls" role="group" aria-label="HUD controls">
              <button type="button" aria-label="Previous" onClick={() => move(-1)}><ChevronLeft /></button>
              <button type="button" className="hud-choice" aria-live="polite" onClick={pinch}>
                <Icon aria-hidden /><span>{action.label}</span>
              </button>
              <button type="button" aria-label="Next" onClick={() => move(1)}><ChevronRight /></button>
            </div>
          ) : panel === 'quiet' && !recording && (
            signedOut || presence === 'apart' ? <button type="button" className="hud-choice" onClick={pinch}>{actions[0]!.label}</button>
              : hint && canSend && <span className="hud-hint">Pinch for controls</span>
          )}
        </div>
      </div>
    </main>
  );
}

/** Keep the newest words on screen while an answer streams. */
function compactCaption(content: string): string {
  const words = content.trim().replace(/\s+/gu, ' ');
  if (words.length <= 82) return words;
  const tail = Array.from(words.slice(-83)).slice(-78).join('');
  return '…' + tail.replace(/^\S{0,18}\s/u, '');
}

/** Reopen the last answer after it fades, including words that scrolled past. */
function captionPages(content: string): string[] {
  const characters = Array.from(content.trim().replace(/\s+/gu, ' '));
  const pages: string[] = [];
  for (let start = 0; start < characters.length;) {
    let end = Math.min(start + 60, characters.length);
    if (end < characters.length) {
      const gap = characters.slice(start, end).lastIndexOf(' ');
      if (gap > 40) end = start + gap + 1;
    }
    pages.push(characters.slice(start, end).join('').trim());
    start = end;
  }
  return pages;
}
