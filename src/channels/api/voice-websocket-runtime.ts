import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { SubstrateAgent } from '../../core/agent/substrate-agent.js';
import { createTurnId } from '../../core/turns/id.js';
import {
  EligibilityDeniedError,
  type EligibilityGate,
} from '../../system/capabilities/eligibility.js';
import type { EventBus } from '../../shared/event-bus.js';
import { createComponentLogger } from '../../shared/logger.js';
import type {
  SubstrateConfig,
  VoiceReplySegmenterSettings,
} from '../../system/config/runtime-config-contracts.js';
import type { SubstrateMessage } from '../../shared/contracts/runtime.js';
import { createWavFromPcm16le } from '../../primitives/voice/audio.js';
import { DeepgramSttClient } from '../../primitives/voice/deepgram.js';
import {
  resolveVoiceReliabilityBudgets,
  runWithVoiceStageBudget,
} from '../../primitives/voice/policy/reliability.js';
import {
  createRuntimeVoiceSttConnector,
  createRuntimeVoiceTtsConnector,
  resolveRuntimeVoiceProviderGate,
} from '../backplane/voice-provider-runtime.js';
import type { SttStreamConfig, SttStreamSession, SttTranscriptChunk, StreamingSttConnector } from '../../primitives/voice/connectors/stt/types.js';
import type { StreamingTtsConnector } from '../../primitives/voice/connectors/tts/types.js';
import {
  resolveVoiceSecurityLimits,
  validatePcmAudio,
  validateTranscriptText,
  validateTtsAudioChunk,
  validateTtsInputText,
} from '../../primitives/voice/policy/security.js';
import { serializeVoiceWireFrame } from '../../primitives/voice/transports/websocket/serializer.js';
import { WebSocketVoiceRuntime } from '../../primitives/voice/transports/websocket/runtime.js';
import type { WebSocketVoiceAssistantReply, WebSocketVoiceAssistantStream } from '../../primitives/voice/transports/websocket/types.js';
import {
  createAgentReplyStreamBridge,
  type AgentReplyDeltaSource,
} from '../../primitives/voice/reply-stream/index.js';
import { WebSocketVoiceServer } from '../../primitives/voice/transports/websocket/server.js';
import type {
  WebSocketVoiceConnection,
  WebSocketVoiceServerOptions,
  WebSocketVoiceSession,
} from '../../primitives/voice/transports/websocket/types.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import { resolveAgentResponseDisposition } from '../../shared/agent-response-disposition.js';
import type { WebRequestBinaryResult } from '../../boundary/gateway/protocol.js';
import type {
  VoiceWebSocketRuntime,
  VoiceWebSocketRuntimeContext,
} from './voice-websocket.js';
import { clampHttpHeader } from './http-policy.js';
import type { ApiAuthPrincipal } from '../backplane/http/auth.js';

const log = createComponentLogger('ApiVoiceRuntime');

const DEFAULT_CHANNEL_PREFIX = 'api-voice';
const DEFAULT_MAX_BUFFERED_PCM_CHUNKS = 4_096;

// Fallbacks must match the DEFAULT_* constants in
// src/primitives/voice/transports/websocket/server.ts. They only apply when the
// owner-file settings are absent from config; in production load-config always
// supplies them, so an operator-set value reaches the live server.
const DEFAULT_VOICE_WS_SESSION_TIMEOUT_MS = 30_000;
const DEFAULT_VOICE_WS_MAX_FRAME_BYTES = 256 * 1024;
const DEFAULT_VOICE_WS_MAX_PENDING_FRAMES = 32;

/**
 * Derive the voice websocket server transport limits from owner-file settings.
 * Exposed for wiring tests (proves an operator-set `voice*` setting reaches the
 * {@link WebSocketVoiceServer} construction options).
 */
export function buildVoiceWebSocketServerOptions(
  config: SubstrateConfig,
): Partial<WebSocketVoiceServerOptions> & { maxPendingFrames?: number } {
  return {
    sessionTimeoutMs:
      config.voiceSessionTimeoutMs ?? DEFAULT_VOICE_WS_SESSION_TIMEOUT_MS,
    maxFrameBytes: config.voiceMaxFrameBytes ?? DEFAULT_VOICE_WS_MAX_FRAME_BYTES,
    maxPendingFrames:
      config.voiceMaxPendingFrames ?? DEFAULT_VOICE_WS_MAX_PENDING_FRAMES,
  };
}

export function requireVoiceReplySegmenterSettings(
  config: SubstrateConfig,
): VoiceReplySegmenterSettings {
  if (!config.voiceReplySegmenter) {
    throw new Error('settings.json must define voiceReplySegmenter');
  }
  return config.voiceReplySegmenter;
}

export interface ApiVoiceAssistantTurnInput {
  request: IncomingMessage;
  principal: VoiceWebSocketRuntimeContext['principal'];
  transportSession: WebSocketVoiceSession;
  sessionId: string;
  transcript: string;
  signal: AbortSignal;
  channelPrefix: string;
}

interface ApiVoiceWebSocketRuntimeConfig {
  agentLoop?: SubstrateAgent;
  eventBus?: EventBus;
  config: SubstrateConfig;
  /** The companion whose settings these are, and whose right to use the providers counts. */
  companionId?: string;
  gateway?: GatewayVoiceHttpClient;
  channelPrefix?: string;
  serverOptions?: Partial<WebSocketVoiceServerOptions>;
  eligibilityGate?: EligibilityGate;
  handleAssistantTurn?: (input: ApiVoiceAssistantTurnInput) => Promise<string | WebSocketVoiceAssistantReply>;
}

interface VoiceActor {
  authorId: string;
  authorName: string;
}

interface GatewayVoiceHttpClient {
  webRequestBinary(
    url: string,
    options?: {
      method?: string;
      lane?: 'default' | 'discovery';
      maxBytes?: number;
      headers?: Record<string, string>;
      bodyBase64?: string;
    },
  ): Promise<WebRequestBinaryResult>;
}

class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<{
    resolve: (value: IteratorResult<T>) => void;
    reject: (error: Error) => void;
  }> = [];
  private closed = false;
  private failure: Error | null = null;

  push(value: T): void {
    if (this.closed || this.failure) {
      return;
    }

    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ done: false, value });
      return;
    }

    this.values.push(value);
  }

  close(): void {
    if (this.closed || this.failure) {
      return;
    }

    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.resolve({ done: true, value: undefined as never });
    }
  }

  fail(error: Error): void {
    if (this.closed || this.failure) {
      return;
    }

    this.failure = error;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.reject(error);
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => this.next(),
    };
  }

  private next(): Promise<IteratorResult<T>> {
    if (this.values.length > 0) {
      const value = this.values.shift() as T;
      return Promise.resolve({ done: false, value });
    }

    if (this.failure) {
      return Promise.reject(this.failure);
    }

    if (this.closed) {
      return Promise.resolve({ done: true, value: undefined as never });
    }

    return new Promise<IteratorResult<T>>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }
}

function normalizeRequestHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of headers.entries()) {
    const normalizedKey = key.trim();
    const normalizedValue = value.trim();
    if (!normalizedKey || !normalizedValue) continue;
    if (/^host$/i.test(normalizedKey) || /^content-length$/i.test(normalizedKey)) {
      continue;
    }
    result[normalizedKey] = normalizedValue;
  }
  return result;
}

async function requestBodyToBase64(request: Request): Promise<string | undefined> {
  if (!request.body) return undefined;
  const bytes = Buffer.from(await request.arrayBuffer());
  if (bytes.byteLength === 0) return undefined;
  return bytes.toString('base64');
}

function createGatewayFetchAdapter(gateway: GatewayVoiceHttpClient): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const bodyBase64 = await requestBodyToBase64(request);
    const result = await gateway.webRequestBinary(request.url, {
      method: request.method,
      lane: 'default',
      headers: normalizeRequestHeaders(request.headers),
      ...(bodyBase64 ? { bodyBase64 } : {}),
    });

    const body = Buffer.from(result.dataBase64, 'base64');
    return new Response(body, {
      status: result.status,
      statusText: result.statusText,
      headers: {
        'Content-Type': result.mimeType || 'application/octet-stream',
        'Content-Length': String(result.sizeBytes),
      },
    });
  };
}

interface BufferedSttTranscriber {
  transcribeWav(wav: Buffer): Promise<string>;
}

export class GatewayBufferedDeepgramSttConnector implements StreamingSttConnector {
  readonly id = 'deepgram';
  private pcmAccountingOperations = 0;
  private acceptedPcmChunks = 0;
  private acceptedPcmBytes = 0;

  constructor(
    private readonly client: BufferedSttTranscriber,
    private readonly maxPcmBytes: number,
    private readonly maxPcmChunks = DEFAULT_MAX_BUFFERED_PCM_CHUNKS,
  ) {}

  /** Constant-work counters used to verify bounded PCM admission. */
  getPcmAccountingSnapshot(): Readonly<{
    operations: number;
    acceptedChunks: number;
    acceptedBytes: number;
  }> {
    return {
      operations: this.pcmAccountingOperations,
      acceptedChunks: this.acceptedPcmChunks,
      acceptedBytes: this.acceptedPcmBytes,
    };
  }

  async startStream(config: SttStreamConfig, signal?: AbortSignal): Promise<SttStreamSession> {
    const queue = new AsyncQueue<SttTranscriptChunk>();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let ended = false;
    let cancelled = false;

    const fail = (error: unknown) => {
      queue.fail(error instanceof Error ? error : new Error(String(error)));
    };

    if (signal?.aborted) {
      queue.close();
      throw new Error('Deepgram STT stream aborted before opening');
    }

    if (signal) {
      signal.addEventListener('abort', () => {
        cancelled = true;
        queue.close();
      }, { once: true });
    }

    return {
      transcripts: queue,
      writeAudio: async (chunk: Uint8Array): Promise<void> => {
        if (cancelled) throw new Error('Deepgram STT stream cancelled');
        if (ended) throw new Error('Deepgram STT stream already closed');
        if (signal?.aborted) throw new Error('Deepgram STT stream aborted');
        if (chunk.byteLength === 0) return;
        this.pcmAccountingOperations += 1;
        if (chunks.length >= this.maxPcmChunks) {
          throw new Error(`Deepgram STT chunk count exceeds safety limit (${chunks.length + 1} > ${this.maxPcmChunks})`);
        }
        const nextSize = totalBytes + chunk.byteLength;
        if (nextSize > this.maxPcmBytes) {
          throw new Error(`Deepgram STT buffer exceeds safety limit (${nextSize} > ${this.maxPcmBytes})`);
        }
        chunks.push(Buffer.from(chunk));
        totalBytes = nextSize;
        this.acceptedPcmChunks += 1;
        this.acceptedPcmBytes += chunk.byteLength;
      },
      endInput: async (): Promise<void> => {
        if (ended || cancelled) return;
        ended = true;

        try {
          const pcm = Buffer.concat(chunks, totalBytes);
          chunks.length = 0;
          totalBytes = 0;
          const wav = createWavFromPcm16le(pcm, config.sampleRateHz, config.channels);
          const transcript = await this.client.transcribeWav(wav);
          if (transcript.trim()) {
            queue.push({
              type: 'final',
              text: transcript.trim(),
            });
          }
        } catch (error) {
          fail(error);
          return;
        } finally {
          queue.close();
        }
      },
      cancel: async (): Promise<void> => {
        cancelled = true;
        chunks.length = 0;
        totalBytes = 0;
        queue.close();
      },
    };
  }
}

function singleHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function parseRequestUrl(request: IncomingMessage): URL | null {
  try {
    return new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
  } catch {
    return null;
  }
}

function readQueryParam(request: IncomingMessage, names: string[]): string | undefined {
  const url = parseRequestUrl(request);
  if (!url) return undefined;

  for (const name of names) {
    const value = clampHttpHeader(url.searchParams.get(name) ?? undefined, 1024);
    if (value) return value;
  }

  return undefined;
}

function readHeaderOrQuery(
  request: IncomingMessage,
  headerName: string,
  queryNames: string[],
  maxLength: number,
): string | undefined {
  const headerValue = clampHttpHeader(singleHeader(request.headers[headerName]), maxLength);
  if (headerValue) return headerValue;
  return clampHttpHeader(readQueryParam(request, queryNames), maxLength);
}

function deriveActor(principal: ApiAuthPrincipal): VoiceActor {
  return {
    authorId: principal.id,
    authorName: principal.mode === 'api_key' ? 'API Voice Principal' : 'Local Voice Principal',
  };
}

function deriveChannelId(
  request: IncomingMessage,
  connectionId: string,
  channelPrefix: string,
  principal: ApiAuthPrincipal,
): string {
  const sessionId = readHeaderOrQuery(
    request,
    'x-session-id',
    ['session_id', 'x_session_id', 'x-session-id'],
    128,
  );
  if (sessionId) {
    return `api:${principal.id}:${sessionId}`;
  }

  return `${channelPrefix}:${principal.id}:${connectionId}`;
}

function resolveGatewayDeepgramListenEndpoint(config: SubstrateConfig): string {
  const listenEndpoint = config.deepgramListenEndpoint?.trim();
  if (listenEndpoint) {
    return listenEndpoint;
  }

  const sttEndpoint = config.deepgramSttEndpoint?.trim();
  if (sttEndpoint) {
    try {
      const parsed = new URL(sttEndpoint);
      if (parsed.protocol === 'wss:') {
        parsed.protocol = 'https:';
      } else if (parsed.protocol === 'ws:') {
        parsed.protocol = 'http:';
      }
      return parsed.toString();
    } catch {
      // Fall through to the configured value below.
    }
    return sttEndpoint;
  }

  return 'https://api.deepgram.com/v1/listen';
}

function toCloseReason(
  reason: 'timeout' | 'client_disconnect' | 'decode_error' | 'shutdown',
): string {
  switch (reason) {
    case 'timeout':
      return 'timeout';
    case 'client_disconnect':
      return 'client-disconnect';
    case 'decode_error':
      return 'decode-error';
    case 'shutdown':
      return 'shutdown';
  }
}

async function runAgentAssistantTurn(params: {
  agentLoop: SubstrateAgent;
  eventBus: EventBus;
  request: IncomingMessage;
  principal: ApiAuthPrincipal;
  transportSession: WebSocketVoiceSession;
  sessionId: string;
  transcript: string;
  signal: AbortSignal;
  channelPrefix: string;
}): Promise<string> {
  const {
    agentLoop,
    eventBus,
    request,
    principal,
    transportSession,
    sessionId,
    transcript,
    signal,
    channelPrefix,
  } = params;

  const actor = deriveActor(principal);
  const channelId = deriveChannelId(request, transportSession.connectionId, channelPrefix, principal);
  const turnId = `api-voice-${transportSession.connectionId}-${sessionId}-${Date.now()}`;

  const message: SubstrateMessage = {
    id: `api-voice-msg-${randomUUID()}`,
    channelId,
    channelType: 'api',
    authorId: actor.authorId,
    authorName: actor.authorName,
    content: transcript,
    isDirectMessage: true,
    routing: {
      source: 'api',
      responseStyle: 'concise',
    },
    timestamp: new Date(),
  };

  const maybeAbortable = agentLoop as unknown as { abort?: () => void };
  const onAbort = () => {
    try {
      maybeAbortable.abort?.();
    } catch (error) {
      log.warn('Failed to abort active voice turn', {
        channelId,
        error: String(error),
      });
    }
  };

  signal.addEventListener('abort', onAbort, { once: true });

  try {
    if (signal.aborted) {
      throw new Error('Voice turn aborted before LLM execution');
    }

    const startedAt = Date.now();
    await eventBus.emit('voice.turn.start', {
      turnId,
      channelId,
      userId: actor.authorId,
      timestampMs: startedAt,
    });
    await eventBus.emit('voice.stt.final', {
      turnId,
      channelId,
      userId: actor.authorId,
      text: transcript,
      timestampMs: startedAt,
    });

    await eventBus.emit('message.received', { message });
    const response = await agentLoop.handleMessage(message);
    const disposition = resolveAgentResponseDisposition(response);
    if (disposition.kind === 'send') {
      await eventBus.emit('message.sent', { response });
      await eventBus.emit('voice.tts.requested', {
        turnId,
        channelId,
        userId: actor.authorId,
        text: response.content,
        timestampMs: Date.now(),
      });
    } else if (disposition.kind === 'empty_response_error') {
      throw new Error('Voice agent returned empty content without an intentional no-reply marker');
    }
    await eventBus.emit('voice.turn.end', {
      turnId,
      channelId,
      userId: actor.authorId,
      status: 'completed',
      timestampMs: Date.now(),
    });

    return response.content;
  } catch (error) {
    const messageText = toErrorMessage(error);
    await eventBus.emit('voice.turn.error', {
      turnId,
      channelId,
      userId: actor.authorId,
      stage: 'orchestrator',
      error: messageText,
      timestampMs: Date.now(),
    });
    await eventBus.emit('voice.turn.end', {
      turnId,
      channelId,
      userId: actor.authorId,
      status: signal.aborted ? 'cancelled' : 'error',
      reason: messageText,
      timestampMs: Date.now(),
    });
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Live streaming variant of {@link runAgentAssistantTurn} (psfn-framework-mmo9.8.3).
 *
 * Drives the SAME normal agent turn (tools run, home automation fires, selfie /
 * work-delegation / search all keep working on voice — NOTHING is stripped) and
 * bridges the live `agent.stream.delta` TEXT channel into committed reply
 * segments spoken as they finalize. The `agent.toolcall.*` channel is never
 * consumed, so tool-call JSON never reaches TTS. First audio lands before the
 * turn completes.
 *
 * Genuine SYSTEM withholds are handled conservatively via the disposition: only
 * a `send` disposition flushes the segmenter tail; no_reply / broadcast approval
 * hold / notification-ack / empty resolve to `withhold` (stop, don't speak the
 * tail). Barge-in aborts the turn and cancels the bridge.
 */
export function runAgentAssistantStream(params: {
  agentLoop: SubstrateAgent;
  eventBus: EventBus;
  request: IncomingMessage;
  principal: ApiAuthPrincipal;
  transportSession: WebSocketVoiceSession;
  sessionId: string;
  transcript: string;
  signal: AbortSignal;
  channelPrefix: string;
  segmenter: VoiceReplySegmenterSettings;
}): WebSocketVoiceAssistantStream {
  const {
    agentLoop,
    eventBus,
    request,
    principal,
    transportSession,
    // `sessionId` is still part of the surface (deriveChannelId reads x-session-id
    // off the request); the turn id no longer embeds it — see below.
    transcript,
    signal,
    channelPrefix,
    segmenter,
  } = params;

  const actor = deriveActor(principal);
  const channelId = deriveChannelId(request, transportSession.connectionId, channelPrefix, principal);
  // mmo9.8.3: mint a REAL UUIDv7 turn id and thread it to the agent via routing
  // (executeTurn stamps it on every `agent.stream.delta`). Handing the SAME id
  // to the bridge below makes its per-turn/channel filter match the agent's
  // actual delta identity — the fix for the "streamed path emits zero audio"
  // blocker, where a fabricated `api-voice-...` id could NEVER equal the agent's
  // independently-generated UUIDv7, so 100% of real deltas were dropped. Because
  // each turn's id is globally unique, a concurrent turn's deltas — even one
  // sharing this channelId via a collapsed x-session-id — can never leak in.
  const turnId = createTurnId();

  const message: SubstrateMessage = {
    id: `api-voice-msg-${randomUUID()}`,
    channelId,
    channelType: 'api',
    authorId: actor.authorId,
    authorName: actor.authorName,
    content: transcript,
    isDirectMessage: true,
    routing: {
      source: 'api',
      responseStyle: 'concise',
      turnId,
    },
    timestamp: new Date(),
  };

  // Structural adapter: expose ONLY the text delta channel to the bridge.
  const deltaSource: AgentReplyDeltaSource = {
    on: (event, handler) => eventBus.on(event, (data) => handler(data)),
  };

  const bridge = createAgentReplyStreamBridge({
    deltaSource,
    channelId,
    turnId,
    cancellationId: turnId,
    // Content gates retained (mmo9.8.1): image-claim runs on attachmentCount 0.
    // The runtime datetime anchor is resolved deep in turn execution and is not
    // plumbed to this transport layer yet (mmo9.8.2 TurnPreparation producer);
    // its detector is a no-op without an anchor, and the authoritative turn-level
    // datetime guard on the final content path is unaffected.
    gate: { attachmentCount: 0, datetimePromptContext: null },
    segmenter,
  });

  const maybeAbortable = agentLoop as unknown as { abort?: () => void };
  const onAbort = () => {
    try {
      maybeAbortable.abort?.();
    } catch (error) {
      log.warn('Failed to abort active streaming voice turn', {
        channelId,
        error: String(error),
      });
    }
    bridge.cancel('cancelled');
  };
  signal.addEventListener('abort', onAbort, { once: true });

  void (async () => {
    try {
      if (signal.aborted) {
        bridge.cancel('cancelled');
        return;
      }

      const startedAt = Date.now();
      await eventBus.emit('voice.turn.start', {
        turnId,
        channelId,
        userId: actor.authorId,
        timestampMs: startedAt,
      });
      await eventBus.emit('voice.stt.final', {
        turnId,
        channelId,
        userId: actor.authorId,
        text: transcript,
        timestampMs: startedAt,
      });

      await eventBus.emit('message.received', { message });
      const response = await agentLoop.handleMessage(message);
      const disposition = resolveAgentResponseDisposition(response);

      if (disposition.kind === 'send') {
        bridge.finish(response.content);
        await eventBus.emit('message.sent', { response });
        await eventBus.emit('voice.tts.requested', {
          turnId,
          channelId,
          userId: actor.authorId,
          text: response.content,
          timestampMs: Date.now(),
        });
      } else {
        // Genuine SYSTEM withhold (no_reply / broadcast hold / ack / empty):
        // stop without flushing the tail. Any already-committed segments may
        // already be audible — a rare mid-stream edge, per the design.
        bridge.withhold('external');
      }

      await eventBus.emit('voice.turn.end', {
        turnId,
        channelId,
        userId: actor.authorId,
        status: 'completed',
        timestampMs: Date.now(),
      });
    } catch (error) {
      bridge.cancel('external');
      const messageText = toErrorMessage(error);
      await eventBus.emit('voice.turn.error', {
        turnId,
        channelId,
        userId: actor.authorId,
        stage: 'orchestrator',
        error: messageText,
        timestampMs: Date.now(),
      }).catch(() => undefined);
      await eventBus.emit('voice.turn.end', {
        turnId,
        channelId,
        userId: actor.authorId,
        status: signal.aborted ? 'cancelled' : 'error',
        reason: messageText,
        timestampMs: Date.now(),
      }).catch(() => undefined);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  })();

  return { segments: bridge.segments };
}

export function createApiVoiceWebSocketRuntime(
  options: ApiVoiceWebSocketRuntimeConfig,
): VoiceWebSocketRuntime | undefined {
  const providerGateOptions = {
    allowEchoDefaults: true,
    requireElevenLabsVoiceId: true,
  } satisfies Parameters<typeof resolveRuntimeVoiceProviderGate>[1];
  const providerGate = resolveRuntimeVoiceProviderGate(options.config, providerGateOptions);
  const sttProvider = providerGate.sttProvider;
  const ttsProvider = providerGate.ttsProvider;
  if (!providerGate.sttEnabled || !providerGate.ttsEnabled) {
    log.warn('API voice websocket runtime disabled: missing STT/TTS provider credentials', {
      companionId: options.companionId,
      sttProvider,
      ttsProvider,
      sttEnabled: providerGate.sttEnabled,
      ttsEnabled: providerGate.ttsEnabled,
      hasDeepgramApiKey: Boolean(options.config.deepgramApiKey),
      hasElevenLabsApiKey: Boolean(options.config.elevenLabsApiKey),
      hasElevenLabsVoiceId: Boolean(options.config.elevenLabsVoiceId),
      hasSpeechServerUrl: Boolean(options.config.speechServerUrl),
    });
    return undefined;
  }

  const gatewayFetch = options.gateway ? createGatewayFetchAdapter(options.gateway) : undefined;
  const sttListenEndpoint = gatewayFetch
    ? resolveGatewayDeepgramListenEndpoint(options.config)
    : undefined;

  let sttBinding: { connector: StreamingSttConnector } | null = null;
  let ttsBinding: { connector: StreamingTtsConnector } | null = null;
  try {
    if (gatewayFetch && sttProvider === 'deepgram') {
      const sttApiKey = options.config.deepgramApiKey?.trim();
      if (!sttApiKey) {
        throw new Error('Deepgram STT provider selected but DEEPGRAM_API_KEY is not configured');
      }
      sttBinding = {
        connector: new GatewayBufferedDeepgramSttConnector(
          new DeepgramSttClient({
            apiKey: sttApiKey,
            model: options.config.deepgramModel?.trim() ?? '',
            endpoint: sttListenEndpoint ?? resolveGatewayDeepgramListenEndpoint(options.config),
            fetchFn: gatewayFetch,
            allowDirectNetworkEgress: false,
          }),
          resolveVoiceSecurityLimits().maxPcmBytes,
        ),
      };
    } else {
      sttBinding = null;
    }

    ttsBinding = createRuntimeVoiceTtsConnector(options.config, {
      ...providerGateOptions,
      provider: ttsProvider,
      eligibilityGate: options.eligibilityGate,
      companionId: options.companionId,
      ...(gatewayFetch ? { fetchImpl: gatewayFetch } : {}),
    });
  } catch (error) {
    if (!(error instanceof EligibilityDeniedError)) {
      throw error;
    }
    log.warn('API voice websocket runtime disabled by eligibility gate', {
      companionId: options.companionId,
      sttProvider,
      ttsProvider,
      error: error.message,
    });
    return undefined;
  }
  if (!sttBinding && !gatewayFetch) {
    sttBinding = createRuntimeVoiceSttConnector(options.config, {
      ...providerGateOptions,
      provider: sttProvider,
      eligibilityGate: options.eligibilityGate,
      companionId: options.companionId,
    });
  }
  if (!sttBinding || !ttsBinding) {
    throw new Error('API voice websocket runtime resolved enabled providers without connector bindings');
  }

  const channelPrefix = options.channelPrefix ?? DEFAULT_CHANNEL_PREFIX;
  const replySegmenter = requireVoiceReplySegmenterSettings(options.config);
  const assistantTurnHandler = options.handleAssistantTurn ?? (async (input: ApiVoiceAssistantTurnInput) => {
    if (!options.agentLoop || !options.eventBus) {
      throw new Error('API voice websocket runtime requires agentLoop/eventBus or a handleAssistantTurn override');
    }
    return await runAgentAssistantTurn({
      agentLoop: options.agentLoop,
      eventBus: options.eventBus,
      request: input.request,
      principal: input.principal,
      transportSession: input.transportSession,
      sessionId: input.sessionId,
      transcript: input.transcript,
      signal: input.signal,
      channelPrefix: input.channelPrefix,
    });
  });
  const contexts = new Map<string, VoiceWebSocketRuntimeContext>();
  const connections = new Map<string, WebSocketVoiceConnection>();
  const securityLimits = resolveVoiceSecurityLimits();
  const reliabilityBudgets = resolveVoiceReliabilityBudgets();

  const stt = sttBinding.connector;
  const tts = ttsBinding.connector;

  const runtime = new WebSocketVoiceRuntime({
    stt,
    tts,
    sttConfig: {
      sampleRateHz: 48_000,
      channels: 1,
      encoding: 'pcm_s16le',
      interimResults: true,
    },
    ttsRequest: {
      encoding: tts.pcmSampleRateHz ? 'pcm_s16le' : 'mp3',
      allowBufferFallback: false,
    },
    security: {
      validatePcmAudio: (pcm) => validatePcmAudio(pcm, securityLimits),
      validateTranscriptText: (text) => validateTranscriptText(text, securityLimits),
      validateTtsInputText: (text) => validateTtsInputText(text, securityLimits),
      validateTtsAudioChunk: (chunk, totalBytesSoFar) => (
        validateTtsAudioChunk(chunk, totalBytesSoFar, securityLimits)
      ),
    },
    reliability: {
      runStage: (stage, task, signal) => runWithVoiceStageBudget({
        stage,
        task,
        signal,
        budgets: reliabilityBudgets,
      }),
    },
    onAssistantTurn: async ({ transportSession, sessionId, transcript, signal }) => {
      const context = contexts.get(transportSession.connectionId);
      if (!context) {
        throw new Error(`Missing websocket request context for ${transportSession.connectionId}`);
      }

      return assistantTurnHandler({
        request: context.request,
        principal: context.principal,
        transportSession,
        sessionId,
        transcript,
        signal,
        channelPrefix,
      });
    },
    // Live streaming path (psfn-framework-mmo9.8.3): default real deployments
    // (agentLoop + eventBus present, no custom final-only override) speak the
    // committed text stream as it finalizes while tools run normally. A caller
    // supplying `handleAssistantTurn` keeps the final-only path unchanged.
    ...((!options.handleAssistantTurn && options.agentLoop && options.eventBus)
      ? {
        onAssistantStream: ({ transportSession, sessionId, transcript, signal }): WebSocketVoiceAssistantStream => {
          const context = contexts.get(transportSession.connectionId);
          if (!context) {
            throw new Error(`Missing websocket request context for ${transportSession.connectionId}`);
          }
          return runAgentAssistantStream({
            agentLoop: options.agentLoop as SubstrateAgent,
            eventBus: options.eventBus as EventBus,
            request: context.request,
            principal: context.principal,
            transportSession,
            sessionId,
            transcript,
            signal,
            channelPrefix,
            segmenter: replySegmenter,
          });
        },
      }
      : {}),
    emitFrame: (session, frame) => {
      const connection = connections.get(session.connectionId);
      if (!connection) return;
      connection.send(serializeVoiceWireFrame(frame));
    },
  });

  const transportOptions = {
    ...buildVoiceWebSocketServerOptions(options.config),
    ...options.serverOptions,
  };
  const server = new WebSocketVoiceServer(transportOptions, {
    onFrame: (session, frame) => runtime.handleFrame(session, frame),
    onSessionClose: async (session, reason) => {
      await runtime.closeConnection(session.connectionId, `transport.${toCloseReason(reason)}`);
      contexts.delete(session.connectionId);
      connections.delete(session.connectionId);
    },
  });

  return {
    maxFrameBytes: transportOptions.maxFrameBytes,
    attach(connection, context): () => void {
      contexts.set(connection.id, context);
      connections.set(connection.id, connection);
      const detachServer = server.attach(connection);

      return () => {
        detachServer();
        contexts.delete(connection.id);
        connections.delete(connection.id);
        void runtime.closeConnection(connection.id, 'transport.detach');
      };
    },
    async stop(): Promise<void> {
      server.stop();
      await runtime.stop();
      contexts.clear();
      connections.clear();
    },
  };
}
