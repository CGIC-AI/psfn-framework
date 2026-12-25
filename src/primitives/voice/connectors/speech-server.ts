import { combineAbortSignal } from '../../../shared/utils/abort-signal.js';
import { isRecord } from '../../../shared/utils/types.js';
import { DEFAULT_VOICE_RELIABILITY_BUDGETS } from '../policy/reliability.js';
import { DEFAULT_VOICE_SECURITY_LIMITS } from '../policy/security.js';
import { createBatchSttConnector } from './stt/batch-stt.js';
import type { StreamingSttConnector } from './stt/types.js';
import { createEchoStreamingTtsConnector } from './tts/echo-stream.js';
import type { StreamingTtsConnector } from './tts/types.js';

/**
 * The operator's own speech server: Parakeet hears, OmniVoice speaks. Both use
 * the OpenAI audio paths under one address, with one optional key.
 */
export interface SpeechServerConfig {
  url: string;
  apiKey?: string;
  model: string;
  fetchImpl?: typeof fetch;
}

export interface SpeechServerTtsConfig extends SpeechServerConfig {
  voice: string;
}

type SpeechServerSetting =
  | 'speechServerUrl' | 'speechServerSttModel' | 'speechServerTtsModel' | 'speechServerVoice';

/** Reads the settings both directions share. The key is optional; a missing address fails closed. */
export function resolveSpeechServerConfig(
  settings: Record<string, unknown>,
  modelSetting: 'speechServerSttModel' | 'speechServerTtsModel',
): SpeechServerConfig {
  const { speechServerApiKey } = settings;
  const apiKey = typeof speechServerApiKey === 'string' ? speechServerApiKey.trim() : '';
  return {
    url: requireSpeechServerSetting(settings, 'speechServerUrl'),
    model: requireSpeechServerSetting(settings, modelSetting),
    ...(apiKey ? { apiKey } : {}),
  };
}

export function requireSpeechServerSetting(settings: Record<string, unknown>, name: SpeechServerSetting): string {
  const value = settings[name];
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) {
    throw new Error(`Speech server selected but ${name} is not configured in settings.json`);
  }
  return trimmed;
}

export function isSpeechServerConfigured(settings: Record<string, unknown>): boolean {
  const { speechServerUrl } = settings;
  return typeof speechServerUrl === 'string' && speechServerUrl.trim().length > 0;
}

/** A transcript is short; escaped as JSON it can take several times its size. */
const TRANSCRIPT_ANSWER_BYTES = DEFAULT_VOICE_SECURITY_LIMITS.maxTranscriptChars * 8;
const SPEECH_SAMPLE_RATE_HZ = 24_000;

/** Checks the address, which may be private and plain http, and returns it without a final slash. */
export function speechServerAddress(url: string): string {
  let address: URL;
  try {
    address = new URL(url);
  } catch {
    throw new Error('speechServerUrl is not a valid URL');
  }
  const { protocol, username, password, search, hash } = address;
  if (!['http:', 'https:'].includes(protocol) || username || password || search || hash) {
    throw new Error('speechServerUrl must be a plain http or https address');
  }
  return address.href.replace(/\/+$/, '');
}

/**
 * Checks an address before it is saved. The connectors take one that ends in
 * /v1, though no spoken turn works with it: a gateway where it is saved already
 * has to start.
 */
export function assertSavableSpeechServerAddress(url: string): void {
  if (/\/v1(?:\/audio\/\w+)?$/.test(new URL(speechServerAddress(url)).pathname)) {
    throw new Error('speechServerUrl must be the address without /v1');
  }
}

/** The key as a header, if there is one. */
export function speechServerAuthorization({ apiKey }: SpeechServerConfig): Record<string, string> {
  if (apiKey && !/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new Error('SPEECH_SERVER_API_KEY contains characters that cannot be sent');
  }
  return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
}

/**
 * A fetch that carries the key and never takes it to another address: a
 * redirect is an error. Answers are bounded, and failures name the status only,
 * because an error page may repeat what was said.
 */
function speechServerFetch(config: SpeechServerConfig, maxBytes: number): typeof fetch {
  const { fetchImpl = fetch } = config;
  const authorization = speechServerAuthorization(config);

  return async (input, init) => {
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(authorization)) headers.set(name, value);

    let response: Response;
    try {
      response = await fetchImpl(input, { ...init, headers, redirect: 'manual' });
    } catch (error) {
      if (init?.signal?.aborted) throw error;
      const cause = error instanceof Error && isRecord(error.cause) ? error.cause.code : undefined;
      throw new Error(`Speech server could not be reached: ${String(cause ?? 'network error')}`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Speech server answered HTTP ${response.status}`);
    }

    let received = 0;
    const bounded = response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        received += chunk.byteLength;
        if (received > maxBytes) throw new Error(`Speech server sent more than ${maxBytes} bytes`);
        controller.enqueue(chunk);
      },
    }));
    return new Response(bounded, { status: response.status, headers: response.headers });
  };
}

export function createSpeechServerSttConnector(config: SpeechServerConfig): StreamingSttConnector {
  const url = `${speechServerAddress(config.url)}/v1/audio/transcriptions`;
  const send = speechServerFetch(config, TRANSCRIPT_ANSWER_BYTES);

  return createBatchSttConnector({
    id: 'speech_server',
    transcribe: async (wav, { language, signal }) => {
      const form = new FormData();
      form.set('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'speech.wav');
      form.set('model', config.model);
      form.set('response_format', 'json');
      if (language) form.set('language', language);

      const body = await (await send(url, { method: 'POST', body: form, signal })).text();
      let answer: unknown;
      try {
        answer = JSON.parse(body);
      } catch {
        // The parser's own message quotes the body.
        throw new Error('Speech server did not answer with JSON');
      }
      if (!isRecord(answer) || typeof answer.text !== 'string') {
        throw new Error('Speech server answered without a text');
      }
      return answer.text;
    },
  });
}

/** Aborts with an error that voice runtimes report instead of taking it for an interruption. */
function deadline(timeoutMs: number): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => {
    controller.abort(new Error(`Speech server timed out after ${timeoutMs / 1_000} s`));
  }, timeoutMs).unref();
  return controller.signal;
}

export function createSpeechServerTtsConnector(config: SpeechServerTtsConfig): StreamingTtsConnector {
  const send = speechServerFetch(config, DEFAULT_VOICE_SECURITY_LIMITS.maxTtsAudioBytes);

  return createEchoStreamingTtsConnector({
    id: 'speech_server',
    label: 'Speech server',
    baseUrl: speechServerAddress(config.url),
    voice: config.voice,
    pcmSampleRateHz: SPEECH_SAMPLE_RATE_HZ,
    requestBody: speech => ({ model: config.model, ...speech }),
    fetchImpl: async (input, init) => {
      const response = await send(input, {
        ...init,
        signal: combineAbortSignal(
          init?.signal ?? undefined,
          deadline(DEFAULT_VOICE_RELIABILITY_BUDGETS.tts.timeoutMs),
        ),
      });
      const format = response.headers.get('content-type') ?? 'an unnamed format';
      const rate = response.headers.get('x-sample-rate') ?? String(SPEECH_SAMPLE_RATE_HZ);
      let mismatch: string | undefined;
      if (!format.startsWith('audio/pcm')) mismatch = `${format} instead of audio/pcm`;
      else if (Number(rate) !== SPEECH_SAMPLE_RATE_HZ) mismatch = `${rate} Hz audio instead of ${SPEECH_SAMPLE_RATE_HZ} Hz`;
      if (mismatch) {
        await response.body?.cancel();
        throw new Error(`Speech server sent ${mismatch}`);
      }
      return response;
    },
  });
}
