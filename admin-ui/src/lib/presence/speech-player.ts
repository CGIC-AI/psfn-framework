import type { CompletedUtterance } from '$companion/audio/frame-reassembly.js';
import {
  createWebAudioClipSource,
  VoicePlaybackController,
  type AudioContextLike,
} from '$companion/audio/voice-playback-controller.js';

/**
 * Her voice on this page: the PWA's player on one audio context, which has to
 * be opened by a click or the browser keeps it silent.
 */
export class SpeechPlayer {
  private context: AudioContext | null = null;
  private controller: VoicePlaybackController | null = null;
  /** Hears everything she says, for a mouth that follows the sound itself. */
  analyser: AnalyserNode | null = null;

  constructor(private readonly onSpeaking: (speaking: boolean) => void) {}

  /** Call this from a click. */
  open(): void {
    if (!this.context) {
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.connect(context.destination);
      this.context = context;
      this.analyser = analyser;
      this.controller = new VoicePlaybackController({
        source: createWebAudioClipSource(context as unknown as AudioContextLike, analyser),
        onMouthOpen: () => undefined,
        onPlaybackActive: this.onSpeaking,
      });
    }
    void this.context.resume();
  }

  play(clip: CompletedUtterance): void {
    this.controller?.enqueue(clip);
  }

  stop(): void {
    this.controller?.stop();
  }

  close(): void {
    this.controller?.dispose();
    void this.context?.close();
    this.controller = null;
    this.context = null;
    this.analyser = null;
  }
}
