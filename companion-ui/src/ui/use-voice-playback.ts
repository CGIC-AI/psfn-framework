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
 * Returns the current playback presentation. Playback activity is separate
 * from mouth amplitude so barge-in remains armed during quiet audio frames.
 */
export interface VoicePlaybackPresentation {
  readonly mouthOpen: boolean;
  readonly active: boolean;
  /** Hears everything she says, for a mouth that follows the sound itself. Null until she has spoken. */
  readonly analyser: AnalyserNode | null;
  readonly stop: () => void;
}

export function useVoicePlayback(
  voicePlayback: VoicePlaybackState,
  store: HubStreamStore | null,
): VoicePlaybackPresentation {
  const [mouthOpen, setMouthOpen] = useState(false);
  const [active, setActive] = useState(false);
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);
  const controllerRef = useRef<VoicePlaybackController | null>(null);
  const contextRef = useRef<ManagedAudioContext | null>(null);
  const resetGenerationRef = useRef(voicePlayback.resetGeneration);
  const stop = useCallback(() => {
    controllerRef.current?.stop();
    setMouthOpen(false);
    setActive(false);
  }, []);

  function teardown(): void {
    controllerRef.current?.dispose();
    controllerRef.current = null;
    void contextRef.current?.close?.();
    contextRef.current = null;
    setAnalyser(null);
    setMouthOpen(false);
    setActive(false);
  }

  useEffect(() => () => teardown(), []);

  useEffect(() => {
    if (resetGenerationRef.current !== voicePlayback.resetGeneration) {
      resetGenerationRef.current = voicePlayback.resetGeneration;
      controllerRef.current?.stop();
      setMouthOpen(false);
      setActive(false);
    }
    if (!voicePlayback.supported) {
      if (controllerRef.current) teardown();
      return;
    }
    if (voicePlayback.queue.length === 0 || !store) return;
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) return;
    if (!controllerRef.current) {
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
        onPlaybackActive: setActive,
      });
    }
    void contextRef.current?.resume?.();
    for (const utterance of voicePlayback.queue) {
      controllerRef.current.enqueue(utterance);
      store.consumeVoiceUtterance(utterance.id);
    }
  }, [store, voicePlayback]);

  return { mouthOpen, active, analyser, stop };
}
