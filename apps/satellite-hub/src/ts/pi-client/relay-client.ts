import { hubConsole as console } from "../shared/private-log.js";
import { randomUUID } from "node:crypto";

import WebSocket, { type RawData } from "ws";

import type { PiClientConfig } from "../shared/env.js";
import {
  decodeAudioChunk,
  encodeAudioChunk,
  type HubToClientMessage,
} from "../shared/protocol.js";
import { ProviderSocketOutput } from "../hub/provider-socket-output.js";
import { resolveHubResourceLimits } from "../hub/transport-resources.js";
import { parsePiHubMessage } from "./inbound-message.js";

interface RelayTranscriptionResult {
  text: string;
  provider: string;
  latencyMs: number;
}

interface RelaySpeechResult {
  audio: Buffer;
  mimeType: string;
}

interface PendingSttRequest {
  resolve: (result: RelayTranscriptionResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  signal?: AbortSignal;
  abortListener?: () => void;
}

interface PendingTtsRequest {
  resolve: (result: RelaySpeechResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  chunks: Buffer[];
  bytes: number;
  signal?: AbortSignal;
  abortListener?: () => void;
}

interface ReadyWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  signal?: AbortSignal;
  abortListener?: () => void;
}

/**
 * Fixed client-side ceilings keep one local caller or compromised Hub from
 * retaining unbounded relay state. They deliberately fit below the Hub's
 * websocket frame limit so input is rejected before base64/JSON allocation.
 */
export const PI_RELAY_RESOURCE_LIMITS = Object.freeze({
  maxReadyWaiters: 128,
  maxPendingRequests: 8,
  maxSttAudioBytes: 128 * 1024,
  maxTtsTextBytes: 16 * 1024,
  maxMetadataBytes: 1024,
  maxTranscriptBytes: 64 * 1024,
  maxTtsChunks: 32,
  maxTtsChunkBytes: 128 * 1024,
  maxTtsAudioBytes: 512 * 1024,
});

const RELAY_REQUEST_LIMIT_ERROR = "Relay request exceeds resource limit";
const RELAY_RESPONSE_LIMIT_ERROR = "Relay response exceeds resource limit";
const RELAY_QUOTA_ERROR = "Relay request quota exceeded";

export class HubOpenAiRelayClient {
  private ws: WebSocket | null = null;
  private output: ProviderSocketOutput | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private ready = false;
  private readonly readyWaiters = new Set<ReadyWaiter>();
  private readonly pendingSttRequests = new Map<string, PendingSttRequest>();
  private readonly pendingTtsRequests = new Map<string, PendingTtsRequest>();
  private stopped = false;

  constructor(private readonly config: PiClientConfig) {}

  start(): void {
    if (this.ws || this.reconnectTimer) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.ready = false;
    const error = new Error("Relay client stopped");
    this.failReadyWaiters(error);
    this.failPendingRequests(error);
    const output = this.output;
    this.output = null;
    this.ws = null;
    output?.terminate();
  }

  async transcribePcm(
    pcm: Buffer,
    options: {
      mimeType?: string;
      prompt?: string;
      language?: string;
    } = {},
    signal?: AbortSignal,
  ): Promise<RelayTranscriptionResult> {
    if (pcm.byteLength > PI_RELAY_RESOURCE_LIMITS.maxSttAudioBytes
      || exceedsByteLimit(options.mimeType, PI_RELAY_RESOURCE_LIMITS.maxMetadataBytes)
      || exceedsByteLimit(options.prompt, PI_RELAY_RESOURCE_LIMITS.maxMetadataBytes)
      || exceedsByteLimit(options.language, PI_RELAY_RESOURCE_LIMITS.maxMetadataBytes)) {
      throw new Error(RELAY_REQUEST_LIMIT_ERROR);
    }
    await this.waitUntilReady(signal);
    if (signal?.aborted) throw new Error("Relay request cancelled");
    if (this.pendingRequestCount() >= PI_RELAY_RESOURCE_LIMITS.maxPendingRequests) {
      throw new Error(RELAY_QUOTA_ERROR);
    }
    const requestId = `stt-${randomUUID()}`;
    return await new Promise<RelayTranscriptionResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pendingSttRequests.get(requestId);
        if (pending) this.rejectStt(requestId, pending, new Error("Relay STT request timed out"));
      }, this.config.relayRequestTimeoutMs);
      timer.unref();
      const abortListener = signal ? () => {
        const pending = this.pendingSttRequests.get(requestId);
        if (pending) this.rejectStt(requestId, pending, new Error("Relay request cancelled"));
      } : undefined;
      const pending: PendingSttRequest = {
        resolve,
        reject,
        timer,
        ...(signal ? { signal } : {}),
        ...(abortListener ? { abortListener } : {}),
      };
      this.pendingSttRequests.set(requestId, pending);
      if (signal && abortListener) signal.addEventListener("abort", abortListener, { once: true });
      if (signal?.aborted) {
        abortListener?.();
        return;
      }
      try {
        this.send({
          type: "relay.stt",
          requestId,
          audio: encodeAudioChunk(pcm),
          ...(options.mimeType ? { mimeType: options.mimeType } : {}),
          ...(options.prompt ? { prompt: options.prompt } : {}),
          ...(options.language ? { language: options.language } : {}),
        });
      } catch (error) {
        this.rejectStt(requestId, pending, error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async synthesizeSpeech(
    text: string,
    options: {
      voice?: string;
      model?: string;
    } = {},
    signal?: AbortSignal,
  ): Promise<RelaySpeechResult> {
    const normalized = text.trim();
    if (!normalized) {
      throw new Error("Relay TTS text is empty");
    }
    if (Buffer.byteLength(normalized) > PI_RELAY_RESOURCE_LIMITS.maxTtsTextBytes
      || exceedsByteLimit(options.voice, PI_RELAY_RESOURCE_LIMITS.maxMetadataBytes)
      || exceedsByteLimit(options.model, PI_RELAY_RESOURCE_LIMITS.maxMetadataBytes)) {
      throw new Error(RELAY_REQUEST_LIMIT_ERROR);
    }

    await this.waitUntilReady(signal);
    if (signal?.aborted) throw new Error("Relay request cancelled");
    if (this.pendingRequestCount() >= PI_RELAY_RESOURCE_LIMITS.maxPendingRequests) {
      throw new Error(RELAY_QUOTA_ERROR);
    }
    const requestId = `tts-${randomUUID()}`;
    return await new Promise<RelaySpeechResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pendingTtsRequests.get(requestId);
        if (pending) this.rejectTts(requestId, pending, new Error("Relay TTS request timed out"));
      }, this.config.relayRequestTimeoutMs);
      timer.unref();
      const abortListener = signal ? () => {
        const pending = this.pendingTtsRequests.get(requestId);
        if (pending) this.rejectTts(requestId, pending, new Error("Relay request cancelled"));
      } : undefined;
      const pending: PendingTtsRequest = {
        resolve,
        reject,
        timer,
        chunks: [],
        bytes: 0,
        ...(signal ? { signal } : {}),
        ...(abortListener ? { abortListener } : {}),
      };
      this.pendingTtsRequests.set(requestId, pending);
      if (signal && abortListener) signal.addEventListener("abort", abortListener, { once: true });
      if (signal?.aborted) {
        abortListener?.();
        return;
      }
      try {
        this.send({
          type: "relay.tts",
          requestId,
          text: normalized,
          ...(options.voice ? { voice: options.voice } : {}),
          ...(options.model ? { model: options.model } : {}),
        });
      } catch (error) {
        this.rejectTts(requestId, pending, error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private connect(): void {
    const limits = resolveHubResourceLimits();
    const socket = new WebSocket(this.config.hubUrl, {
      maxPayload: limits.maxFrameBytes,
      perMessageDeflate: false,
      autoPong: false,
      handshakeTimeout: limits.providerTimeoutMs,
    });
    this.ws = socket;
    const output = new ProviderSocketOutput(socket, limits, error => {
      this.ready = false;
      this.failReadyWaiters(error);
      this.failPendingRequests(error);
    }, "Pi relay");
    this.output = output;
    socket.on("ping", data => {
      try { output.pong(data); }
      catch { /* Output failure closes this connection. */ }
    });
    socket.on("open", () => {
      this.ready = false;
      this.send({
        type: "hello",
        deviceId: `${this.config.deviceId}-relay`,
        deviceName: `${this.config.deviceName} OpenAI Relay`,
        ...(this.config.relayDeviceCredential ? { credential: this.config.relayDeviceCredential } : {}),
        sessionId: `${this.config.conversationId?.trim() || `realtime:${this.config.deviceId}`}:relay`,
      });
      console.log("Relay client connected to hub:", this.config.hubUrl);
    });
    socket.on("message", (raw, isBinary) => {
      if (isBinary) {
        output.terminate();
        return;
      }
      const json = decodeRawData(raw);
      if (!json) {
        output.terminate();
        return;
      }
      const parsed = parsePiHubMessage(json);
      if (parsed.kind === "invalid") {
        output.terminate();
        return;
      }
      if (parsed.kind === "message") this.handleMessage(parsed.message);
    });
    socket.on("close", () => {
      output.closed();
      if (this.output === output) this.output = null;
      if (this.ws === socket) this.ws = null;
      this.ready = false;
      this.failReadyWaiters(new Error("Relay client disconnected from hub"));
      this.failPendingRequests(new Error("Relay client disconnected from hub"));
      console.error("Relay hub connection closed");
      this.scheduleReconnect();
    });
    socket.on("error", (error) => {
      console.error("Relay websocket error:", { errorName: error.name });
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = setTimeout(() => this.connect(), 2000);
    this.reconnectTimer.unref();
  }

  private handleMessage(message: HubToClientMessage): void {
    switch (message.type) {
      case "session.ready":
      case "hello.ack":
        this.ready = true;
        this.resolveReadyWaiters();
        return;
      case "status":
      case "pong":
      case "text":
      case "audio":
      case "message":
      case "action":
      case "assistant.interrupted":
        return;
      case "relay.stt.result": {
        const pending = this.pendingSttRequests.get(message.requestId);
        if (!pending) {
          return;
        }
        if (Buffer.byteLength(message.text) > PI_RELAY_RESOURCE_LIMITS.maxTranscriptBytes
          || Buffer.byteLength(message.provider) > PI_RELAY_RESOURCE_LIMITS.maxMetadataBytes) {
          this.rejectStt(message.requestId, pending, new Error(RELAY_RESPONSE_LIMIT_ERROR));
          return;
        }
        this.removeStt(message.requestId, pending);
        pending.resolve({
          text: message.text,
          provider: message.provider,
          latencyMs: message.latencyMs ?? 0,
        });
        return;
      }
      case "relay.tts.chunk": {
        const pending = this.pendingTtsRequests.get(message.requestId);
        if (!pending) {
          return;
        }
        const chunk = decodeRelayAudioChunk(message.audio);
        if (!chunk || chunk.byteLength > PI_RELAY_RESOURCE_LIMITS.maxTtsChunkBytes
          || pending.chunks.length >= PI_RELAY_RESOURCE_LIMITS.maxTtsChunks
          || pending.bytes + chunk.byteLength > PI_RELAY_RESOURCE_LIMITS.maxTtsAudioBytes) {
          this.rejectTts(message.requestId, pending, new Error(RELAY_RESPONSE_LIMIT_ERROR));
          return;
        }
        pending.chunks.push(chunk);
        pending.bytes += chunk.byteLength;
        return;
      }
      case "relay.tts.done": {
        const pending = this.pendingTtsRequests.get(message.requestId);
        if (!pending) {
          return;
        }
        if (Buffer.byteLength(message.mimeType) > PI_RELAY_RESOURCE_LIMITS.maxMetadataBytes) {
          this.rejectTts(message.requestId, pending, new Error(RELAY_RESPONSE_LIMIT_ERROR));
          return;
        }
        this.removeTts(message.requestId, pending);
        pending.resolve({
          audio: Buffer.concat(pending.chunks),
          mimeType: message.mimeType,
        });
        return;
      }
      case "relay.error": {
        const error = new Error("Relay request failed");
        const pendingStt = this.pendingSttRequests.get(message.requestId);
        if (pendingStt) {
          this.rejectStt(message.requestId, pendingStt, error);
        }
        const pendingTts = this.pendingTtsRequests.get(message.requestId);
        if (pendingTts) {
          this.rejectTts(message.requestId, pendingTts, error);
        }
        return;
      }
      case "error-event":
        console.error("Relay hub reported an error");
        return;
      default:
        return;
    }
  }

  private waitUntilReady(signal?: AbortSignal): Promise<void> {
    if (this.stopped) {
      return Promise.reject(new Error("Relay client is stopped"));
    }
    if (this.ready && this.ws?.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    if (signal?.aborted) return Promise.reject(new Error("Relay request cancelled"));

    if (this.readyWaiters.size >= PI_RELAY_RESOURCE_LIMITS.maxReadyWaiters) {
      return Promise.reject(new Error(RELAY_QUOTA_ERROR));
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.readyWaiters.delete(waiter);
        if (waiter.signal && waiter.abortListener) {
          waiter.signal.removeEventListener("abort", waiter.abortListener);
        }
        reject(new Error("Relay hub connection did not become ready in time"));
      }, this.config.relayRequestTimeoutMs);
      timer.unref();
      const waiter: ReadyWaiter = {
        resolve,
        reject,
        timer,
        ...(signal ? { signal } : {}),
      };
      if (signal) {
        waiter.abortListener = () => {
          if (!this.readyWaiters.delete(waiter)) return;
          clearTimeout(timer);
          signal.removeEventListener("abort", waiter.abortListener as () => void);
          reject(new Error("Relay request cancelled"));
        };
        signal.addEventListener("abort", waiter.abortListener, { once: true });
      }
      this.readyWaiters.add(waiter);
      if (signal?.aborted) waiter.abortListener?.();
    });
  }

  private resolveReadyWaiters(): void {
    for (const waiter of this.readyWaiters) {
      clearTimeout(waiter.timer);
      if (waiter.signal && waiter.abortListener) waiter.signal.removeEventListener("abort", waiter.abortListener);
      waiter.resolve();
    }
    this.readyWaiters.clear();
  }

  private failReadyWaiters(error: Error): void {
    for (const waiter of this.readyWaiters) {
      clearTimeout(waiter.timer);
      if (waiter.signal && waiter.abortListener) waiter.signal.removeEventListener("abort", waiter.abortListener);
      waiter.reject(error);
    }
    this.readyWaiters.clear();
  }

  private failPendingRequests(error: Error): void {
    for (const [requestId, pending] of this.pendingSttRequests) {
      this.rejectStt(requestId, pending, error);
    }
    for (const [requestId, pending] of this.pendingTtsRequests) {
      this.rejectTts(requestId, pending, error);
    }
  }

  private pendingRequestCount(): number {
    return this.pendingSttRequests.size + this.pendingTtsRequests.size;
  }

  private rejectStt(requestId: string, pending: PendingSttRequest, error: Error): void {
    this.removeStt(requestId, pending);
    pending.reject(error);
  }

  private rejectTts(requestId: string, pending: PendingTtsRequest, error: Error): void {
    this.removeTts(requestId, pending);
    pending.chunks.length = 0;
    pending.bytes = 0;
    pending.reject(error);
  }

  private removeStt(requestId: string, pending: PendingSttRequest): void {
    clearTimeout(pending.timer);
    if (pending.signal && pending.abortListener) pending.signal.removeEventListener("abort", pending.abortListener);
    this.pendingSttRequests.delete(requestId);
  }

  private removeTts(requestId: string, pending: PendingTtsRequest): void {
    clearTimeout(pending.timer);
    if (pending.signal && pending.abortListener) pending.signal.removeEventListener("abort", pending.abortListener);
    this.pendingTtsRequests.delete(requestId);
  }

  private send(message: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.output) {
      throw new Error("Relay websocket is not connected");
    }
    this.output.send(JSON.stringify(message));
  }
}

function exceedsByteLimit(value: string | undefined, maxBytes: number): boolean {
  return value !== undefined && Buffer.byteLength(value) > maxBytes;
}

function decodeRelayAudioChunk(encoded: string): Buffer | null {
  if (encoded.length === 0 || encoded.length % 4 !== 0
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(encoded)) {
    return null;
  }
  const decoded = decodeAudioChunk(encoded);
  return decoded.toString("base64") === encoded ? decoded : null;
}

function decodeRawData(raw: RawData): string {
  if (typeof raw === "string") {
    return raw;
  }
  if (raw instanceof Buffer) {
    return raw.toString("utf8");
  }
  if (Array.isArray(raw)) {
    return Buffer.concat(raw).toString("utf8");
  }
  if (raw instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(raw)).toString("utf8");
  }
  return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
}
