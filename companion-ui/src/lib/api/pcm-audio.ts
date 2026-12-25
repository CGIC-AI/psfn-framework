/** The gateway has ended this stream: what was said last was not understood. The connection and the chat go on. */
export class PcmAudioNotUnderstoodError extends Error {
  constructor() {
    super('Speech could not be transcribed');
    this.name = 'PcmAudioNotUnderstoodError';
  }
}

/** A cohesive optional transport capability for continuous PCM microphone audio. */
export interface PcmAudioStreamPort {
  start(): Promise<void>;
  write(pcm: Uint8Array): Promise<void>;
  stop(): Promise<void>;
}
