/** Chunks of 20 ms under way at once: a round trip to the other end of the world takes half a second. The gateway accepts 32. */
export const MAX_UNANSWERED_PCM_CHUNKS = 28;

/** The gateway has ended this stream: what was said last was not understood. The connection and the chat go on. */
export class PcmAudioNotUnderstoodError extends Error {
  constructor() {
    super('Speech could not be transcribed');
    this.name = 'PcmAudioNotUnderstoodError';
  }
}

export interface PcmAudioStream {
  /** Names this stream when another one goes on with it. */
  readonly id: string;
  /**
   * For a stream that goes on with another one: so many chunks of that one are answered or will be, and are not
   * to be sent again. Absent where the gateway does not know; then none of them is.
   */
  readonly taken?: number;
}

/** A cohesive optional transport capability for continuous PCM microphone audio. */
export interface PcmAudioStreamPort {
  /** `former` names the stream of a lost connection that this one goes on with. */
  start(former?: string): Promise<PcmAudioStream>;
  write(pcm: Uint8Array): Promise<void>;
  stop(): Promise<void>;
}
