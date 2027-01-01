import { SPEECH } from './speech.js';
import type { SoundTimeline, SoundTrack } from './timeline.js';

const FADE = 0.015;
/** Milliseconds after which a browser that does not answer will not play. */
const PATIENCE = 2000;
/** A device that claims to lag further behind than this, in seconds, does not know. */
const LONGEST_LAG = 1;

/** The loudspeaker of this device. */
export interface Speaker extends SoundTimeline {
  /** Mutes her for good; a line under way fails with `audioUnavailable`. */
  close: () => void;
}

/** Turns the sound on. Call it while the person presses something, or the browser refuses and this fails. */
export async function openSpeaker(): Promise<Speaker> {
  // At the rate of the speech, so that pieces meet without being converted one by one.
  const context = new AudioContext({ sampleRate: SPEECH.rate, latencyHint: 'interactive' });
  await Promise.race([context.resume(), new Promise((resolve) => { setTimeout(resolve, PATIENCE); })]);
  if (context.state !== 'running') {
    void context.close();
    throw new Error('This browser does not play sound yet.');
  }
  return speakerOn(context);
}

/** When the sound leaves the device. Where the browser cannot tell, it is estimated from the delay it names. */
function heardOn(context: AudioContext): number {
  const now = context.currentTime;
  const { contextTime = 0, performanceTime = 0 } = context.getOutputTimestamp();
  const measured = contextTime + (performance.now() - performanceTime) / 1000;
  if (performanceTime > 0 && measured > now - LONGEST_LAG && measured < now + LONGEST_LAG) return Math.min(now, measured);
  return now - (context.outputLatency || context.baseLatency || 0);
}

export function speakerOn(context: AudioContext): Speaker {
  return {
    get now() { return context.currentTime; },
    get heard() { return heardOn(context); },
    get running() { return context.state === 'running'; },
    open: () => trackOn(context),
    close() { void context.close(); },
  };
}

function trackOn(context: AudioContext): SoundTrack {
  const volume = new GainNode(context);
  volume.connect(context.destination);
  const playing = new Set<AudioBufferSourceNode>();
  let stopped = false;
  const leave = (): void => { if (stopped && playing.size === 0) volume.disconnect(); };
  return {
    play(wave, at) {
      const buffer = new AudioBuffer({ length: wave.length, sampleRate: SPEECH.rate });
      buffer.copyToChannel(wave, 0);
      const source = new AudioBufferSourceNode(context, { buffer });
      source.connect(volume);
      source.addEventListener('ended', () => {
        source.disconnect();
        playing.delete(source);
        leave();
      }, { once: true });
      playing.add(source);
      source.start(at);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      const now = context.currentTime;
      volume.gain.setValueAtTime(1, now);
      volume.gain.linearRampToValueAtTime(0, now + FADE);
      for (const source of playing) source.stop(now + FADE);
      leave();
    },
  };
}
