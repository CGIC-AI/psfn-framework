import { useEffect, useMemo, useState } from 'react';
import { hudSpeech } from '../../../src/shared/utils/hud-speech.js';
import { captionPages } from '../lib/audio/captions.js';
import type { HubStreamState } from '../lib/stream/hub-stream.js';

/** The active clip wins over queued speech and over text racing ahead of the voice. */
export function useHudCaption(stream: HubStreamState, spoken: string | null, speaking: boolean): string {
  const last = stream.messages.at(-1);
  const reply = stream.liveAssistant ?? (last?.role === 'assistant' ? last : null);
  const streaming = Boolean(stream.liveAssistant);
  const text = reply?.content ?? '';
  const pages = useMemo(() => captionPages(hudSpeech(text, streaming)), [text, streaming]);
  const key = reply?.receivedAt;
  const [shown, setShown] = useState<{ key?: string; index: number; heard?: string }>();
  const page = shown?.key === key ? shown : undefined;
  const index = page?.index ?? 0;
  const heard = page?.heard;
  const current = pages[index];
  const historical = Boolean(key && !page && !streaming && !speaking && Date.now() - Date.parse(key) > 10_000);

  useEffect(() => {
    if (spoken) {
      setShown({ key, index: 0, heard: spoken });
      return;
    }
    if (!key || historical || speaking || streaming || (!current && !heard)) return;
    // Hold the last audible page briefly. Never restart an answer after voice playback.
    const delay = heard ? 2400 : Math.max(1550, (current?.length ?? 0) * 68);
    const timer = window.setTimeout(() => {
      setShown({ key, index: heard ? pages.length : index + 1 });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [key, historical, spoken, heard, current, pages.length, index, speaking, streaming]);

  if (stream.liveUser?.content) return captionPages(stream.liveUser.content).at(-1) ?? '';
  if (spoken) return spoken;
  if (!reply || stream.phase === 'interrupted') return '';
  if (heard) return heard;
  if (historical) return '';
  return current ?? '';
}
