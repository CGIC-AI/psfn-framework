import type { SpeechSource } from '../lib/embodiment/mouth.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { canPlaySpeech, SpeechPlayer } from '../lib/audio/speech-player.js';
import type { HubStreamStore, VoicePlaybackState } from '../lib/stream/hub-stream.js';

/** What browsers take for a deliberate act of the person, after which a page may make a sound. */
const TOUCHES = ['pointerup', 'touchend', 'keydown'] as const;

export interface VoicePlaybackPresentation {
  readonly caption: string | null;
  readonly mouthOpen: boolean;
  /**
   * She is speaking: a clip plays, or the next one is on its way. Quiet passages
   * and the gap between two clips count, so that she can be stopped there.
   */
  readonly active: boolean;
  /** A clip plays at this moment. */
  readonly playing: boolean;
  /** Hears everything she says, for a mouth that follows the sound itself. Null until she may speak. */
  readonly analyser: SpeechSource | null;
  /** False once it is known that this browser has no audio device for her. */
  readonly audible: boolean;
  /** To be called inside a touch: a phone lets a page make a sound only after one. Returns `audible`. */
  readonly prepare: () => boolean;
}

/**
 * Drive spoken-reply playback + v1 mouth lipsync from the reassembled audio
 * queue. Fail-closed and dormant by default: it does nothing until the session
 * advertises the `streamed_audio` ceiling and a reply is buffered, and it makes
 * no sound when Web Audio is unavailable (text stays the source of truth).
 * Returns the current playback presentation.
 */
export function useVoicePlayback(
  voicePlayback: VoicePlaybackState,
  store: HubStreamStore | null,
  /** Her voice is wanted whatever the person does next: any touch then makes the page ready to be heard. */
  readAloud = false,
  onError?: (message: string) => void,
): VoicePlaybackPresentation {
  const [mouthOpen, setMouthOpen] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [caption, setCaption] = useState<string | null>(null);
  const [analyser, setAnalyser] = useState<SpeechSource | null>(null);
  const [audible, setAudible] = useState(canPlaySpeech);
  const playerRef = useRef<SpeechPlayer | null>(null);
  const resetGenerationRef = useRef(voicePlayback.resetGeneration);

  const prepare = useCallback(() => {
    playerRef.current ??= new SpeechPlayer(setPlaying, setMouthOpen, setCaption, onError);
    const opened = playerRef.current.open();
    setAudible(opened);
    const source = playerRef.current.analyser;
    setAnalyser(() => source);
    return opened;
  }, [onError]);

  useEffect(() => {
    if (!readAloud) return undefined;
    // Caught on the way down: her body keeps its touches to itself.
    for (const touch of TOUCHES) window.addEventListener(touch, prepare, true);
    return () => { for (const touch of TOUCHES) window.removeEventListener(touch, prepare, true); };
  }, [prepare, readAloud]);

  useEffect(() => () => {
    playerRef.current?.close();
    playerRef.current = null;
  }, []);

  useEffect(() => {
    // The audio device outlives the connection: a phone gives another one only for another touch.
    if (resetGenerationRef.current !== voicePlayback.resetGeneration || !voicePlayback.supported) {
      resetGenerationRef.current = voicePlayback.resetGeneration;
      playerRef.current?.stop();
    }
    if (voicePlayback.queue.length === 0 || !store) return;
    prepare();
    for (const utterance of voicePlayback.queue) {
      playerRef.current?.play(utterance);
      store.consumeVoiceUtterance(utterance.id);
    }
  }, [prepare, store, voicePlayback]);

  const moreToCome = audible
    && (voicePlayback.bracketOpen || voicePlayback.queue.length > 0);
  return { mouthOpen, caption, active: playing || moreToCome, playing, analyser, audible, prepare };
}
