import type { SpeechSource } from '../embodiment/mouth.js';
import type { CompletedUtterance } from './frame-reassembly.js';
import { createPhoneClipSource, phoneVoice } from './phone-voice.js';
import {
  createWebAudioClipSource,
  VoicePlaybackController,
  type AudioClipSource,
  type AudioContextLike,
} from './voice-playback-controller.js';
import { keepAudioRunning, registerWebAudio } from './web-audio-session.js';

type AudioDevice = AudioContextLike & Partial<Pick<AudioContext, 'resume' | 'close' | 'createAnalyser' | 'state'>>;

function audioDevice(): (new () => AudioDevice) | undefined {
  const scope = globalThis as { AudioContext?: new () => AudioDevice; webkitAudioContext?: new () => AudioDevice };
  return scope.AudioContext ?? scope.webkitAudioContext;
}

function nativeOutput() {
  return typeof OfflineAudioContext === 'function' ? phoneVoice() : undefined;
}

export const canPlaySpeech = (): boolean => Boolean(nativeOutput() || audioDevice());

/** One output per page. A phone call must never open a second WebKit speaker route. */
export class SpeechPlayer {
  private device: AudioDevice | null = null;
  private controller: VoicePlaybackController | null = null;
  private unwatch?: () => void;
  private level = 0;
  analyser: SpeechSource | null = null;

  constructor(
    private readonly onSpeaking: (speaking: boolean) => void,
    private readonly onMouthOpen: (open: boolean) => void = () => undefined,
    private readonly onCaption?: (text: string | null) => void,
    private readonly onError?: (message: string) => void,
  ) {}

  private source(): AudioClipSource | undefined {
    const port = nativeOutput();
    if (port) {
      const source = createPhoneClipSource(port);
      this.analyser = () => this.level;
      return source;
    }
    const Device = audioDevice();
    if (!Device) return undefined;
    this.device = new Device();
    this.unwatch = keepAudioRunning(this.device);
    const analyser = this.device.createAnalyser?.();
    analyser?.connect(this.device.destination as AudioNode);
    this.analyser = analyser ?? null;
    return createWebAudioClipSource(this.device, analyser);
  }

  /** Call inside a touch to unlock playback on browsers with autoplay restrictions. */
  open(): boolean {
    if (!this.controller) {
      try {
        const source = this.source();
        if (!source) return false;
        this.controller = new VoicePlaybackController({
          source,
          onMouthOpen: this.onMouthOpen,
          onLevel: (value) => { this.level = value; },
          onPlaybackActive: (active) => {
            if (this.device) registerWebAudio(this.device, active ? 'playback' : 'auto');
            this.onSpeaking(active);
          },
          onCaption: this.onCaption,
          onError: () => this.onError?.('Couldn’t play her voice.'),
        });
      } catch {
        this.close();
        return false;
      }
    }
    void Promise.resolve(this.device?.resume?.()).catch(() => this.onError?.('Couldn’t resume audio.'));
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
    this.unwatch?.();
    this.unwatch = undefined;
    void Promise.resolve(this.device?.close?.()).catch(() => undefined);
    this.controller = null;
    this.device = null;
    this.analyser = null;
  }
}
