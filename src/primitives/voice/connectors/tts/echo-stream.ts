import type {
  TtsAudioEncoding,
  TtsSynthesisRequest,
  TtsSynthesisSession,
  StreamingTtsConnector,
} from './types.js';
import { combineAbortSignal } from '../../../../shared/utils/abort-signal.js';
import { abortError, toError } from '../../../../shared/utils/errors.js';
import { responseBodyToAudioChunks, responseError } from './stream-helpers.js';

const DEFAULT_BASE_URL = 'http://localhost:8001';
const DEFAULT_VOICE = '11labs-Allison';
const ECHO_SPEECH_PATH = '/v1/audio/speech';

type EchoResponseFormat = 'mp3' | 'opus' | 'pcm';

interface SpeechRequestBody {
  input: string;
  voice: string;
  response_format: EchoResponseFormat;
}

export interface EchoStreamingTtsConfig {
  baseUrl?: string;
  voice?: string;
  preset?: string;
  model?: string;
  extraBody?: Record<string, unknown>;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  /** Provider id and name in errors, for another server with the same API. */
  id?: string;
  label?: string;
  /** Builds that server's request where Echo's own extra fields do not belong. */
  requestBody?: (speech: SpeechRequestBody) => object;
  /** Set when the server only makes headerless PCM16 at this rate. */
  pcmSampleRateHz?: number;
}

function normalizeRequestError(error: unknown, signal: AbortSignal | undefined, abortMessage: string): Error {
  const normalized = toError(error);

  if (normalized.name === 'AbortError') {
    return normalized;
  }

  if (signal?.aborted) {
    return abortError(abortMessage);
  }

  return normalized;
}

function resolveResponseFormat(encoding: TtsAudioEncoding): EchoResponseFormat {
  switch (encoding) {
    case 'opus':
      return 'opus';
    case 'pcm_s16le':
      return 'pcm';
    case 'mp3':
    default:
      return 'mp3';
  }
}

export class EchoStreamingTtsConnector implements StreamingTtsConnector {
  readonly id: string;
  readonly pcmSampleRateHz?: number;

  private readonly label: string;
  private readonly requestBody?: EchoStreamingTtsConfig['requestBody'];
  private readonly baseUrl: string;
  private readonly voice: string;
  private readonly preset?: string;
  private readonly model?: string;
  private readonly extraBody?: Record<string, unknown>;
  private readonly headers?: Record<string, string>;
  private readonly fetchImpl: typeof fetch;

  constructor(config: EchoStreamingTtsConfig = {}) {
    this.id = config.id ?? 'echo';
    this.label = config.label ?? 'Echo';
    this.requestBody = config.requestBody;
    if (config.pcmSampleRateHz) this.pcmSampleRateHz = config.pcmSampleRateHz;
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.voice = config.voice ?? DEFAULT_VOICE;
    this.preset = config.preset;
    this.model = config.model;
    this.extraBody = config.extraBody;
    this.headers = config.headers;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async synthesizeStream(request: TtsSynthesisRequest, signal?: AbortSignal): Promise<TtsSynthesisSession> {
    const controller = new AbortController();
    const combinedSignal = combineAbortSignal(signal, controller.signal);
    const encoding = this.resolveEncoding(request);

    try {
      const response = await this.fetchImpl(`${this.baseUrl}${ECHO_SPEECH_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: '*/*',
          ...this.headers,
        },
        body: JSON.stringify(this.createRequestBody(request, encoding, true)),
        signal: combinedSignal,
      });

      if (!response.ok) {
        throw await responseError(`${this.label} streaming TTS failed`, response);
      }

      if (!response.body) {
        throw new Error(`${this.label} streaming TTS failed: response body was empty`);
      }

      return {
        audio: responseBodyToAudioChunks(
          response.body,
          encoding,
          'stream',
          combinedSignal,
          `${this.label} streaming TTS aborted`,
          error => normalizeRequestError(error, combinedSignal, `${this.label} streaming TTS aborted`),
        ),
        cancel: async (reason?: string): Promise<void> => {
          if (!controller.signal.aborted) {
            controller.abort(abortError(reason ?? 'cancelled', 'Request aborted', true));
          }
        },
      };
    } catch (error) {
      throw normalizeRequestError(error, combinedSignal, `${this.label} streaming TTS aborted`);
    }
  }

  async synthesizeBuffer(request: TtsSynthesisRequest, signal?: AbortSignal): Promise<Buffer> {
    const encoding = this.resolveEncoding(request);

    try {
      const response = await this.fetchImpl(`${this.baseUrl}${ECHO_SPEECH_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: '*/*',
          ...this.headers,
        },
        body: JSON.stringify(this.createRequestBody(request, encoding, false)),
        signal,
      });

      if (!response.ok) {
        throw await responseError(`${this.label} buffered TTS failed`, response);
      }

      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      throw normalizeRequestError(error, signal, `${this.label} buffered TTS aborted`);
    }
  }

  private resolveEncoding(request: TtsSynthesisRequest): TtsAudioEncoding {
    const onlyRate = this.pcmSampleRateHz;
    if (!onlyRate) return request.encoding ?? 'mp3';
    const { encoding = 'pcm_s16le', sampleRateHz = onlyRate } = request;
    if (encoding !== 'pcm_s16le' || sampleRateHz !== onlyRate) {
      throw new Error(
        `${this.label} TTS only makes pcm_s16le at ${onlyRate} Hz, not ${encoding} at ${sampleRateHz} Hz`,
      );
    }
    return encoding;
  }

  private createRequestBody(request: TtsSynthesisRequest, encoding: TtsAudioEncoding, stream: boolean): object {
    const speech: SpeechRequestBody = {
      input: request.text,
      voice: request.voiceId ?? this.voice,
      response_format: resolveResponseFormat(encoding),
    };
    return this.requestBody?.(speech) ?? { ...speech, stream, extra_body: this.resolveExtraBody() };
  }

  private resolveExtraBody(): Record<string, unknown> | undefined {
    const extraBody: Record<string, unknown> = {
      ...(this.extraBody ?? {}),
    };

    if (this.preset) {
      extraBody.preset = this.preset;
    }

    if (this.model) {
      extraBody.model = this.model;
    }

    return Object.keys(extraBody).length > 0 ? extraBody : undefined;
  }
}

export function createEchoStreamingTtsConnector(config: EchoStreamingTtsConfig = {}): EchoStreamingTtsConnector {
  return new EchoStreamingTtsConnector(config);
}
