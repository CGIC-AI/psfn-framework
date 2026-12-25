import type { HubStreamState } from '$companion/stream/hub-stream.js';
import type { TurnState } from '$companion/embodiment/director.js';

/** The page's line to the gateway. `no_permission` and `signed_out` are final. */
export type PresenceLink = 'connecting' | 'open' | 'lost' | 'signed_out' | 'no_permission';

/** What is going on between her and the person right now, in one word. */
export type PresencePhase = Exclude<PresenceLink, 'open'> | 'here' | 'listening' | 'thinking' | 'speaking';

type Conversation = Pick<HubStreamState, 'phase' | 'liveAssistant' | 'liveUser' | 'messages'>;

export function phaseOf({ link, stream, speaking, hearing }: {
  link: PresenceLink;
  stream: Conversation;
  /** Her voice can be heard. */
  speaking: boolean;
  /** The microphone is on. */
  hearing: boolean;
}): PresencePhase {
  if (link !== 'open') return link;
  if (speaking || stream.liveAssistant) return 'speaking';
  if (stream.phase === 'responding') return 'thinking';
  return hearing ? 'listening' : 'here';
}

/** What her body makes of it. */
export function turnOf(phase: PresencePhase): TurnState {
  if (phase === 'speaking') return 'talking';
  return phase === 'thinking' || phase === 'listening' ? phase : 'idle';
}

/** The person's own words, while they are being said and until she answers. */
export function heardOf(stream: Conversation, phase: PresencePhase): string | null {
  if (stream.liveUser) return stream.liveUser.content;
  const last = stream.messages.at(-1);
  return phase === 'thinking' && last?.role === 'user' ? last.content : null;
}

/** Subtitles stay for as long as somebody needs to read them, and a moment after her voice ends. */
const readingMs = (text: string): number => Math.min(30_000, 3_000 + text.length * 60);
const LINGER_MS = 3_000;

/** Her current words, and until when they stay; `null` for the time while she is still saying them. */
export function subtitleOf(
  stream: Conversation,
  speaking: boolean,
  lastSpokeAtMs: number,
): { text: string; untilMs: number | null } | null {
  if (stream.liveAssistant) return { text: stream.liveAssistant.content, untilMs: null };
  const last = stream.messages.at(-1);
  if (last?.role !== 'assistant') return null;
  if (speaking) return { text: last.content, untilMs: null };
  const untilMs = Math.max(Date.parse(last.receivedAt) + readingMs(last.content), lastSpokeAtMs + LINGER_MS);
  return untilMs > Date.now() ? { text: last.content, untilMs } : null;
}
