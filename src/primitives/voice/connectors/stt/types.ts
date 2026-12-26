export type SttAudioEncoding = 'pcm_s16le' | 'opus';

export interface SttStreamConfig {
  sampleRateHz: number;
  channels: number;
  encoding: SttAudioEncoding;
  language?: string;
  interimResults?: boolean;
  /**
   * Asks for the first words while they are being said, for a consumer that
   * stops talking when somebody talks over it. Costs a service that only takes
   * whole recordings one more request per turn.
   */
  earlyWords?: boolean;
}

export interface SttTranscriptChunk {
  type: 'partial' | 'final';
  /** Empty in a partial when the words before it turned out not to be any, and in a final that only ends the ones before it. */
  text: string;
  /** Provider-confirmed end of one spoken utterance within a continuous stream. */
  utteranceFinal?: boolean;
  confidence?: number;
  startMs?: number;
  endMs?: number;
}

export interface SttStreamSession {
  transcripts: AsyncIterable<SttTranscriptChunk>;
  writeAudio(chunk: Uint8Array): Promise<void>;
  endInput(): Promise<void>;
  cancel(reason?: string): Promise<void>;
}

export interface StreamingSttConnector {
  id: string;
  startStream(config: SttStreamConfig, signal?: AbortSignal): Promise<SttStreamSession>;
}
