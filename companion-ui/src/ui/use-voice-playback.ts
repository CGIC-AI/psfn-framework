import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createWebAudioClipSource,
  VoicePlaybackController,
  type AudioContextLike,
} from '../lib/audio/voice-playback-controller.js';
import type { HubStreamStore, VoicePlaybackState } from '../lib/stream/hub-stream.js';

/** Browser AudioContext surface this hook drives, beyond the clip-source needs. */
type ManagedAudioContext = AudioContextLike & {
  resume?: () => Promise<void>;
  close?: () => Promise<void>;
  createAnalyser?: () => AnalyserNode;
};

/** What browsers take for a deliberate act of the person, after which a page may make a sound. */
const TOUCHES = ['pointerup', 'touchend', 'keydown'] as const;

type AudioContextCtor = new () => ManagedAudioContext;

function resolveAudioContextCtor(): AudioContextCtor | null {
  const scope = globalThis as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return (scope.AudioContext ?? scope.webkitAudioContext) ?? null;
}

/**
 * Drive spoken-reply playback + v1 mouth lipsync from the reassembled audio
 * queue. Fail-closed and dormant by default: it does nothing until the session
 * advertises the `streamed_audio` ceiling and a reply is buffered, and it does
 * nothing when Web Audio is unavailable (text stays the source of truth).
 * Returns the current playback presentation.
 */
export interface VoicePlaybackPresentation {
  readonly mouthOpen: boolean;
  /**
   * She is speaking: a clip plays, or the next one is on its way. Quiet passages
   * and the gap between two clips count, so that she can be interrupted there.
   */
  readonly active: boolean;
  /** Hears everything she says, for a mouth that follows the sound itself. Null until she may speak. */
  readonly analyser: AnalyserNode | null;
  /** To be called inside a touch: a phone lets a page make a sound only after one. */
  readonly prepare: () => void;
}

export function useVoicePlayback(
  voicePlayback: VoicePlaybackState,
  store: HubStreamStore | null,
  /** Her voice is wanted whatever the person does next: any touch then makes the page ready to be heard. */
  readAloud = false,
): VoicePlaybackPresentation {
  const [mouthOpen, setMouthOpen] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);
  const controllerRef = useRef<VoicePlaybackController | null>(null);
  const contextRef = useRef<ManagedAudioContext | null>(null);
  const resetGenerationRef = useRef(voicePlayback.resetGeneration);

  const prepare = useCallback(() => {
    if (!controllerRef.current) {
      const Ctor = resolveAudioContextCtor();
      if (!Ctor) return;
      let context: ManagedAudioContext;
      try {
        context = new Ctor();
      } catch {
        return;
      }
      contextRef.current = context;
      const listener = context.createAnalyser?.();
      listener?.connect(context.destination as AudioNode);
      setAnalyser(listener ?? null);
      controllerRef.current = new VoicePlaybackController({
        source: createWebAudioClipSource(context, listener),
        onMouthOpen: (open) => setMouthOpen(open),
        onPlaybackActive: setPlaying,
      });
    }
    void contextRef.current?.resume?.();
  }, []);

  useEffect(() => {
    if (!readAloud) return undefined;
    // Caught on the way down: her body keeps its touches to itself.
    for (const touch of TOUCHES) window.addEventListener(touch, prepare, true);
    return () => { for (const touch of TOUCHES) window.removeEventListener(touch, prepare, true); };
  }, [prepare, readAloud]);

  useEffect(() => () => {
    controllerRef.current?.dispose();
    controllerRef.current = null;
    void contextRef.current?.close?.();
    contextRef.current = null;
  }, []);

  useEffect(() => {
    // The audio device outlives the connection: a phone gives another one only for another touch.
    if (resetGenerationRef.current !== voicePlayback.resetGeneration || !voicePlayback.supported) {
      resetGenerationRef.current = voicePlayback.resetGeneration;
      controllerRef.current?.stop();
    }
    if (voicePlayback.queue.length === 0 || !store) return;
    prepare();
    if (!controllerRef.current) return;
    for (const utterance of voicePlayback.queue) {
      controllerRef.current.enqueue(utterance);
      store.consumeVoiceUtterance(utterance.id);
    }
  }, [prepare, store, voicePlayback]);

  const moreToCome = resolveAudioContextCtor() !== null
    && (voicePlayback.bracketOpen || voicePlayback.queue.length > 0);
  return { mouthOpen, active: playing || moreToCome, analyser, prepare };
}
