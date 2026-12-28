import type { CompletedUtterance } from './frame-reassembly.js';
import {
  createWebAudioClipSource,
  VoicePlaybackController,
  type AudioContextLike,
} from './voice-playback-controller.js';

type AudioDevice = AudioContextLike & Partial<Pick<AudioContext, 'resume' | 'close' | 'createAnalyser'>>;

function audioDevice(): (new () => AudioDevice) | undefined {
  const scope = globalThis as { AudioContext?: new () => AudioDevice; webkitAudioContext?: new () => AudioDevice };
  return scope.AudioContext ?? scope.webkitAudioContext;
}

/** False in a browser without Web Audio. What she says is there to read all the same. */
export const canPlaySpeech = (): boolean => audioDevice() !== undefined;

/** Her voice on a page, on one audio device that stays until the page is done with it. */
export class SpeechPlayer {
  private device: AudioDevice | null = null;
  private controller: VoicePlaybackController | null = null;
  /** Hears everything she says, for a mouth that follows the sound itself. Null until the device is open. */
  analyser: AnalyserNode | null = null;

  constructor(
    private readonly onSpeaking: (speaking: boolean) => void,
    private readonly onMouthOpen: (open: boolean) => void = () => undefined,
    private readonly onCaption?: (text: string | null) => void,
  ) {}

  /**
   * To be called inside a touch: a phone lets a page make a sound only after one.
   * False without an audio device: nobody can hear her on this page.
   */
  open(): boolean {
    if (!this.controller) {
      const Device = audioDevice();
      if (!Device) return false;
      try {
        this.device = new Device();
      } catch {
        return false;
      }
      this.analyser = this.device.createAnalyser?.() ?? null;
      this.analyser?.connect(this.device.destination as AudioNode);
      this.controller = new VoicePlaybackController({
        source: createWebAudioClipSource(this.device, this.analyser ?? undefined),
        onMouthOpen: (open) => { this.onMouthOpen(open); },
        onPlaybackActive: this.onSpeaking,
        onCaption: this.onCaption,
      });
    }
    void this.device?.resume?.();
    return true;
  }

  play(clip: CompletedUtterance): void {
    this.controller?.enqueue(clip);
  }

  stop(): void {
    this.controller?.stop();
  }

  close(): void {
    this.controller?.dispose();
    void this.device?.close?.();
    this.controller = null;
    this.device = null;
    this.analyser = null;
  }
}
