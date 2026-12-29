import { decodeBase64ToBytes } from './base64.js';
import type { OpenBrowserMicrophone } from './browser-microphone.js';
import { COMPANION_PCM_CHUNK_BYTES } from './pcm16-downsampler.js';
import type { AudioClipSource } from './voice-playback-controller.js';

interface VoicePort {
  postMessage(message: { action: 'listen' | 'unlisten' | 'play' | 'stop'; id: string; samples?: string }): Promise<unknown>;
}

/** Only the installed phone app provides this handler. The server still decides who may send audio. */
export function phoneVoice(): VoicePort | undefined {
  const host = globalThis as { webkit?: { messageHandlers?: { companionVoice?: VoicePort } } };
  const port = host.webkit?.messageHandlers?.companionVoice;
  return typeof port?.postMessage === 'function' ? port : undefined;
}

export async function openPhoneMicrophone(port: VoicePort, options: {
  signal?: AbortSignal;
  pcm: (bytes: Uint8Array) => void;
  failed: (error: Error) => void;
}): Promise<OpenBrowserMicrophone> {
  const id = crypto.randomUUID();
  let active = false;
  let closed = false;
  const receive = (event: Event) => {
    const detail: unknown = (event as CustomEvent<unknown>).detail;
    if (closed || !detail || typeof detail !== 'object' || !('id' in detail) || detail.id !== id) return;
    if ('error' in detail) {
      options.failed(new Error('Microphone interrupted.'));
      return;
    }
    if (!active || !('pcm' in detail) || typeof detail.pcm !== 'string') return;
    try {
      const bytes = decodeBase64ToBytes(detail.pcm);
      if (!bytes.length || bytes.length % COMPANION_PCM_CHUNK_BYTES) throw new Error('Invalid audio batch');
      for (let i = 0; i < bytes.length && !closed; i += COMPANION_PCM_CHUNK_BYTES) {
        options.pcm(bytes.subarray(i, i + COMPANION_PCM_CHUNK_BYTES));
      }
    } catch {
      options.failed(new Error('Could not read microphone audio.'));
    }
  };
  const close = async () => {
    if (closed) return;
    closed = true;
    options.signal?.removeEventListener('abort', cancel);
    window.removeEventListener('psfn-voice', receive);
    await port.postMessage({ action: 'unlisten', id });
  };
  const cancel = () => { void close().catch(() => undefined); };
  options.signal?.throwIfAborted();
  options.signal?.addEventListener('abort', cancel);
  window.addEventListener('psfn-voice', receive);
  try {
    await port.postMessage({ action: 'listen', id });
  } catch (error) {
    await close().catch(() => undefined);
    throw new Error(error instanceof Error && /permission/i.test(error.message)
      ? 'Microphone permission denied.' : 'Could not start the iPhone microphone.');
  }
  return { activate() { if (!closed) active = true; }, close };
}

// The phone and the decoder agree on 24 kHz mono, the rate of the companion's voice.
// The offline decoder never opens a competing WebKit output or takes over the recording route.
const VOICE_SAMPLE_RATE = 24_000;
function encodeSamples(samples: Float32Array): string {
  const data = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  const slices: string[] = [];
  for (let i = 0; i < data.length; i += 8192) {
    slices.push(String.fromCharCode(...data.subarray(i, i + 8192)));
  }
  return btoa(slices.join(''));
}

export function createPhoneClipSource(port: VoicePort): AudioClipSource {
  const decoder = new OfflineAudioContext(1, 1, VOICE_SAMPLE_RATE);
  return {
    async decode(bytes) {
      const buffer = await decoder.decodeAudioData(bytes.slice().buffer);
      return { samples: buffer.getChannelData(0), sampleRate: buffer.sampleRate };
    },
    play(pcm) {
      const id = crypto.randomUUID();
      const samples = encodeSamples(pcm.samples);
      const started = performance.now();
      const finished = port.postMessage({ action: 'play', id, samples }).then(() => undefined);
      return {
        finished,
        elapsedMs: () => performance.now() - started,
        stop() {
          void port.postMessage({ action: 'stop', id }).catch(() => undefined);
        },
      };
    },
  };
}
