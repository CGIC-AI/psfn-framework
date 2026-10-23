import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";

import type { PiClientControlConfig } from "../shared/env.js";
import { assertStrongHubCredential } from "../shared/credentials.js";
import { PiRealtimeClient } from "./client.js";
import { HubOpenAiRelayClient } from "./relay-client.js";
import { decodeSpeechUploadToPcm16 } from "./wav.js";

interface MicStatePayload {
  muted: boolean;
  available: boolean;
}

export interface PiControlResourceLimits {
  maxConnections: number;
  maxHeaders: number;
  maxHeaderBytes: number;
  maxInflightRequests: number;
  maxProviderOperations: number;
  maxJsonBodyBytes: number;
  maxMultipartBodyBytes: number;
  maxDecodedAudioBytes: number;
  maxTtsTextBytes: number;
  maxMetadataBytes: number;
  maxTranscriptBytes: number;
  maxReturnedAudioBytes: number;
  bodyTimeoutMs: number;
  providerTimeoutMs: number;
  shutdownTimeoutMs: number;
}

/** Security ceilings are deliberately code-owned, not deployment tuning. */
export const DEFAULT_PI_CONTROL_RESOURCE_LIMITS: Readonly<PiControlResourceLimits> = Object.freeze({
  maxConnections: 16,
  maxHeaders: 32,
  maxHeaderBytes: 16_384,
  maxInflightRequests: 8,
  maxProviderOperations: 4,
  maxJsonBodyBytes: 65_536,
  maxMultipartBodyBytes: 2_097_152,
  maxDecodedAudioBytes: 1_048_576,
  maxTtsTextBytes: 16_384,
  maxMetadataBytes: 1_024,
  maxTranscriptBytes: 65_536,
  maxReturnedAudioBytes: 8_388_608,
  bodyTimeoutMs: 10_000,
  providerTimeoutMs: 30_000,
  shutdownTimeoutMs: 1_000,
});

interface AuthorizedRequest {
  origin?: string;
}

interface ProviderTask {
  controller: AbortController;
  settlement: Promise<unknown>;
}

interface RequestLifecycle {
  signal: AbortSignal;
  close(): void;
}

export class PiClientApiServer {
  private micMuted = false;
  private readonly httpServer: http.Server;
  private readonly sockets = new Set<Socket>();
  private readonly providerTasks = new Set<ProviderTask>();
  private inflightRequests = 0;
  private providerOperations = 0;
  private accepting = true;
  private closePromise: Promise<void> | null = null;

  constructor(
    private readonly config: PiClientControlConfig,
    private readonly relayClient: HubOpenAiRelayClient,
    private readonly realtimeClient: PiRealtimeClient | null,
    private readonly limits: Readonly<PiControlResourceLimits> = DEFAULT_PI_CONTROL_RESOURCE_LIMITS,
  ) {
    assertStrongHubCredential(config.token, "PI_CLIENT_CONTROL_TOKEN");
    this.httpServer = http.createServer(
      { maxHeaderSize: limits.maxHeaderBytes },
      (request, response) => { void this.dispatchRequest(request, response); },
    );
    this.httpServer.maxConnections = limits.maxConnections;
    this.httpServer.maxHeadersCount = limits.maxHeaders;
    this.httpServer.headersTimeout = limits.bodyTimeoutMs;
    this.httpServer.requestTimeout = limits.bodyTimeoutMs;
    this.httpServer.keepAliveTimeout = limits.bodyTimeoutMs;
    this.httpServer.on("connection", socket => {
      if (!this.accepting || this.sockets.size >= this.limits.maxConnections) {
        socket.destroy();
        return;
      }
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
  }

  async start(): Promise<void> {
    if (!this.accepting) throw new Error("Pi control server is closed");
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once("error", reject);
      this.httpServer.listen(this.config.port, this.config.bindHost, () => {
        this.httpServer.off("error", reject);
        resolve();
      });
    });
    const address = this.httpServer.address();
    if (!address || typeof address === "string" || !isExactBoundAddress(address.address, this.config.bindHost)) {
      this.httpServer.closeAllConnections();
      await new Promise<void>(resolve => this.httpServer.close(() => resolve()));
      throw new Error("Pi control listener did not bind the configured loopback address");
    }
  }

  address(): AddressInfo | string | null {
    return this.httpServer.address();
  }

  async close(): Promise<void> {
    if (this.closePromise) return await this.closePromise;
    this.accepting = false;
    this.closePromise = (async () => {
      const serverClosed = this.httpServer.listening
        ? new Promise<void>(resolve => this.httpServer.close(() => resolve()))
        : Promise.resolve();
      this.httpServer.closeAllConnections();
      for (const socket of this.sockets) socket.destroy();
      await serverClosed;
      const tasks = [...this.providerTasks];
      for (const task of tasks) task.controller.abort();
      if (tasks.length > 0) {
        await waitForDrain(tasks.map(task => task.settlement), this.limits.shutdownTimeoutMs);
      }
      this.providerTasks.clear();
    })();
    return await this.closePromise;
  }

  private async dispatchRequest(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    try {
      await this.handleRequest(request, response);
    } catch (error) {
      if (response.destroyed || response.writableEnded || !this.accepting) return;
      const statusCode = error instanceof PiControlRequestError ? error.statusCode : 500;
      response.shouldKeepAlive = false;
      response.setHeader("Connection", "close");
      response.statusCode = statusCode;
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      response.end(JSON.stringify({ error: "Request rejected." }));
    }
  }

  private async handleRequest(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    if (!this.accepting) throw new PiControlRequestError(503);
    const url = parsePiControlRequestUrl(request.url);
    if (request.method === "OPTIONS") {
      const authorized = this.authorizePreflight(request);
      this.respondOptions(request, response, url, authorized);
      return;
    }
    const authorized = this.authorize(request);
    if (this.inflightRequests >= this.limits.maxInflightRequests) throw new PiControlRequestError(429);
    this.inflightRequests += 1;
    const lifecycle = observeRequestLifecycle(request, response);
    try {
      if (url.pathname === "/mic") {
        await this.handleMicRequest(request, response, authorized);
        return;
      }
      if (url.pathname === "/v1/audio/transcriptions") {
        await this.handleTranscriptionsRequest(request, response, authorized, lifecycle.signal);
        return;
      }
      if (url.pathname === "/v1/audio/speech") {
        await this.handleSpeechRequest(request, response, authorized, lifecycle.signal);
        return;
      }
      this.respondJson(response, 404, { error: "Not found." }, authorized);
    } finally {
      lifecycle.close();
      this.inflightRequests -= 1;
    }
  }

  private authorize(request: http.IncomingMessage): AuthorizedRequest {
    const authorized = this.authorizeAuthority(request, false);
    const authorizationValues = rawHeaderValues(request.rawHeaders, "authorization");
    if (authorizationValues.length !== 1) throw new PiControlRequestError(401);
    const prefix = "Bearer ";
    const authorization = authorizationValues[0] ?? "";
    if (!authorization.startsWith(prefix) || !constantTimeEqual(authorization.slice(prefix.length), this.config.token)) {
      throw new PiControlRequestError(401);
    }
    return authorized;
  }

  private authorizePreflight(request: http.IncomingMessage): AuthorizedRequest {
    return this.authorizeAuthority(request, true);
  }

  private authorizeAuthority(request: http.IncomingMessage, requireOrigin: boolean): AuthorizedRequest {
    const hostValues = rawHeaderValues(request.rawHeaders, "host");
    if (hostValues.length !== 1 || hostValues[0] !== this.listenerAuthority()) throw new PiControlRequestError(403);
    for (const name of ["forwarded", "x-forwarded-host", "x-forwarded-proto", "x-original-host"]) {
      if (rawHeaderValues(request.rawHeaders, name).length > 0) throw new PiControlRequestError(403);
    }
    const originValues = rawHeaderValues(request.rawHeaders, "origin");
    const browserMarked = rawHeaderValues(request.rawHeaders, "sec-fetch-site").length > 0
      || rawHeaderValues(request.rawHeaders, "sec-fetch-dest").length > 0;
    if (originValues.length === 0) {
      if (browserMarked || requireOrigin) throw new PiControlRequestError(403);
      return {};
    }
    if (
      originValues.length !== 1
      || !this.config.trustedOrigin
      || originValues[0] !== this.config.trustedOrigin
      || originAuthority(originValues[0]) !== hostValues[0]
    ) throw new PiControlRequestError(403);
    return { origin: originValues[0] };
  }

  private listenerAuthority(): string {
    const address = this.httpServer.address();
    if (!address || typeof address === "string") throw new PiControlRequestError(503);
    const host = this.config.bindHost === "::1" ? "[::1]" : this.config.bindHost;
    return `${host}:${address.port}`;
  }

  private async handleMicRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    authorized: AuthorizedRequest,
  ): Promise<void> {
    if (request.method === "GET") {
      this.respondJson(response, 200, this.getMicStatePayload(), authorized);
      return;
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", ["GET", "POST", "OPTIONS"]);
      this.respondJson(response, 405, { error: "Method not allowed." }, authorized);
      return;
    }
    requireMediaType(request, "application/json");
    const payload = await readJsonBody(request, this.limits.maxJsonBodyBytes, this.limits.bodyTimeoutMs);
    if (typeof payload.muted !== "boolean") throw new PiControlRequestError(400);
    this.setMicMuted(payload.muted);
    this.respondJson(response, 200, this.getMicStatePayload(), authorized);
  }

  private async handleTranscriptionsRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    authorized: AuthorizedRequest,
    requestSignal: AbortSignal,
  ): Promise<void> {
    if (request.method !== "POST") {
      response.setHeader("Allow", ["POST", "OPTIONS"]);
      this.respondJson(response, 405, { error: "Method not allowed." }, authorized);
      return;
    }
    requireMultipartContentType(request);
    try {
      const form = await readFormData(request, this.limits.maxMultipartBodyBytes, this.limits.bodyTimeoutMs);
      const file = form.get("file");
      if (!(file instanceof File) || file.size > this.limits.maxDecodedAudioBytes) {
        throw new PiControlRequestError(file instanceof File ? 413 : 400);
      }
      const promptValue = optionalBoundedFormString(form.get("prompt"), this.limits.maxMetadataBytes);
      const languageValue = optionalBoundedFormString(form.get("language"), this.limits.maxMetadataBytes);
      const audioBuffer = Buffer.from(await file.arrayBuffer());
      const pcm = decodeSpeechUploadToPcm16(audioBuffer, file.type);
      if (pcm.byteLength > this.limits.maxDecodedAudioBytes) throw new PiControlRequestError(413);
      if (this.isMicMuted()) {
        this.respondJson(response, 200, { text: "", provider: "pi-client-muted", latency_ms: 0 }, authorized);
        return;
      }
      const result = await this.runProvider(signal => this.relayClient.transcribePcm(pcm, {
        mimeType: file.type || "audio/wav",
        ...(promptValue ? { prompt: promptValue } : {}),
        ...(languageValue ? { language: languageValue } : {}),
      }, signal), requestSignal);
      const text = result.text.trim();
      if (Buffer.byteLength(text, "utf8") > this.limits.maxTranscriptBytes
        || Buffer.byteLength(result.provider, "utf8") > this.limits.maxMetadataBytes) {
        throw new PiControlRequestError(502);
      }
      this.respondJson(response, 200, { text, provider: result.provider, latency_ms: result.latencyMs }, authorized);
    } catch (error) {
      if (error instanceof PiControlRequestError) throw error;
      throw new PiControlRequestError(502);
    }
  }

  private async handleSpeechRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    authorized: AuthorizedRequest,
    requestSignal: AbortSignal,
  ): Promise<void> {
    if (request.method !== "POST") {
      response.setHeader("Allow", ["POST", "OPTIONS"]);
      this.respondJson(response, 405, { error: "Method not allowed." }, authorized);
      return;
    }
    requireMediaType(request, "application/json");
    try {
      const payload = await readJsonBody(request, this.limits.maxJsonBodyBytes, this.limits.bodyTimeoutMs);
      const input = typeof payload.input === "string" ? payload.input.trim() : "";
      if (!input) throw new PiControlRequestError(400);
      if (Buffer.byteLength(input, "utf8") > this.limits.maxTtsTextBytes) throw new PiControlRequestError(413);
      const voice = optionalBoundedJsonString(payload.voice, this.limits.maxMetadataBytes);
      const model = optionalBoundedJsonString(payload.model, this.limits.maxMetadataBytes);
      const result = await this.runProvider(signal => this.relayClient.synthesizeSpeech(input, {
        ...(voice ? { voice } : {}),
        ...(model ? { model } : {}),
      }, signal), requestSignal);
      if (result.audio.byteLength > this.limits.maxReturnedAudioBytes
        || Buffer.byteLength(result.mimeType, "utf8") > this.limits.maxMetadataBytes
        || !/^audio\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/iu.test(result.mimeType)) {
        throw new PiControlRequestError(502);
      }
      this.respondBuffer(response, 200, result.mimeType, result.audio, authorized);
    } catch (error) {
      if (error instanceof PiControlRequestError) throw error;
      throw new PiControlRequestError(502);
    }
  }

  private async runProvider<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    requestSignal: AbortSignal,
  ): Promise<T> {
    if (this.providerOperations >= this.limits.maxProviderOperations) throw new PiControlRequestError(429);
    this.providerOperations += 1;
    const controller = new AbortController();
    const abortForRequest = (): void => controller.abort();
    if (requestSignal.aborted) controller.abort();
    else requestSignal.addEventListener("abort", abortForRequest, { once: true });
    const settlement = Promise.resolve().then(() => operation(controller.signal));
    const task: ProviderTask = { controller, settlement };
    this.providerTasks.add(task);
    void settlement.finally(() => {
      requestSignal.removeEventListener("abort", abortForRequest);
      this.providerTasks.delete(task);
      this.providerOperations -= 1;
    }).catch(() => undefined);
    return await withTimeout(settlement, this.limits.providerTimeoutMs, controller);
  }

  private getMicStatePayload(): MicStatePayload {
    return { muted: this.isMicMuted(), available: true };
  }

  private isMicMuted(): boolean {
    return this.realtimeClient?.isMicMuted() ?? this.micMuted;
  }

  private setMicMuted(muted: boolean): void {
    this.micMuted = muted;
    this.realtimeClient?.setMicMuted(muted);
  }

  private respondOptions(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    url: URL,
    authorized: AuthorizedRequest,
  ): void {
    if (!authorized.origin) throw new PiControlRequestError(403);
    const requestedMethods = rawHeaderValues(request.rawHeaders, "access-control-request-method");
    const requestedHeaders = rawHeaderValues(request.rawHeaders, "access-control-request-headers");
    if (requestedMethods.length !== 1 || !allowedPreflightMethod(url.pathname, requestedMethods[0] ?? "")) {
      throw new PiControlRequestError(403);
    }
    if (requestedHeaders.length !== 1 || !allowedPreflightHeaders(requestedHeaders[0] ?? "")) {
      throw new PiControlRequestError(403);
    }
    this.applyCors(response, authorized.origin);
    response.statusCode = 204;
    response.end();
  }

  private respondJson(
    response: http.ServerResponse,
    statusCode: number,
    payload: unknown,
    authorized: AuthorizedRequest,
  ): void {
    if (response.destroyed || response.writableEnded || !this.accepting) return;
    if (authorized.origin) this.applyCors(response, authorized.origin);
    response.statusCode = statusCode;
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.end(JSON.stringify(payload));
  }

  private respondBuffer(
    response: http.ServerResponse,
    statusCode: number,
    contentType: string,
    payload: Buffer,
    authorized: AuthorizedRequest,
  ): void {
    if (response.destroyed || response.writableEnded || !this.accepting) return;
    if (authorized.origin) this.applyCors(response, authorized.origin);
    response.statusCode = statusCode;
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Type", contentType);
    response.setHeader("Content-Length", String(payload.byteLength));
    response.end(payload);
  }

  private applyCors(response: http.ServerResponse, origin: string): void {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  }
}

function observeRequestLifecycle(
  request: http.IncomingMessage,
  response: http.ServerResponse,
): RequestLifecycle {
  const controller = new AbortController();
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    request.off("aborted", abort);
    response.off("close", onResponseClose);
    response.off("finish", close);
  };
  const abort = (): void => {
    controller.abort();
    close();
  };
  const onResponseClose = (): void => {
    if (!response.writableFinished) abort();
    else close();
  };
  request.once("aborted", abort);
  response.once("close", onResponseClose);
  response.once("finish", close);
  return { signal: controller.signal, close };
}

async function readJsonBody(
  request: http.IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const body = await readBoundedBody(request, maxBytes, timeoutMs);
  const raw = body.toString("utf8").trim();
  if (!raw) return {};
  let payload: unknown;
  try { payload = JSON.parse(raw); }
  catch { throw new PiControlRequestError(400); }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new PiControlRequestError(400);
  return payload as Record<string, unknown>;
}

async function readFormData(request: http.IncomingMessage, maxBytes: number, timeoutMs: number): Promise<FormData> {
  const body = await readBoundedBody(request, maxBytes, timeoutMs);
  try {
    const formRequest = new Request("http://127.0.0.1/", {
      method: "POST",
      headers: normalizeHeaders(request.headers),
      body: new Uint8Array(body),
    });
    return await formRequest.formData();
  } catch {
    throw new PiControlRequestError(400);
  }
}

async function readBoundedBody(request: http.IncomingMessage, maxBytes: number, timeoutMs: number): Promise<Buffer> {
  const lengths = rawHeaderValues(request.rawHeaders, "content-length");
  if (lengths.length > 1 || (lengths.length === 1 && !/^\d+$/u.test(lengths[0] ?? ""))) {
    throw new PiControlRequestError(400);
  }
  if (lengths.length === 1 && Number(lengths[0]) > maxBytes) throw new PiControlRequestError(413);
  return await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("aborted", onAborted);
      request.off("error", onError);
    };
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        request.pause();
        reject(error);
      } else resolve(Buffer.concat(chunks, bytes));
    };
    const onData = (chunk: Buffer | string): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.byteLength;
      if (bytes > maxBytes) {
        finish(new PiControlRequestError(413));
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = (): void => finish();
    const onAborted = (): void => finish(new PiControlRequestError(400));
    const onError = (): void => finish(new PiControlRequestError(400));
    const timer = setTimeout(() => finish(new PiControlRequestError(408)), timeoutMs);
    timer.unref();
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("aborted", onAborted);
    request.once("error", onError);
  });
}

class PiControlRequestError extends Error {
  constructor(readonly statusCode: number) { super("Pi control request rejected"); }
}

function parsePiControlRequestUrl(raw: string | undefined): URL {
  const target = raw || "/";
  if (!target.startsWith("/") || target.startsWith("//") || target.includes("\\")
    || target.includes("#") || /[\u0000-\u0020\u007f]/u.test(target)) throw new PiControlRequestError(400);
  for (let index = 0; index < target.length; index += 1) {
    if (target[index] !== "%") continue;
    if (!/^[0-9a-f]{2}$/iu.test(target.slice(index + 1, index + 3))) throw new PiControlRequestError(400);
    index += 2;
  }
  try {
    const parsed = new URL(target, "http://127.0.0.1");
    if (parsed.origin !== "http://127.0.0.1" || parsed.search || parsed.hash) throw new PiControlRequestError(400);
    return parsed;
  } catch (error) {
    if (error instanceof PiControlRequestError) throw error;
    throw new PiControlRequestError(400);
  }
}

function requireMediaType(request: http.IncomingMessage, expected: string): void {
  const values = rawHeaderValues(request.rawHeaders, "content-type");
  if (values.length !== 1 || values[0]?.split(";", 1)[0]?.trim().toLowerCase() !== expected) {
    throw new PiControlRequestError(415);
  }
}

function requireMultipartContentType(request: http.IncomingMessage): void {
  const values = rawHeaderValues(request.rawHeaders, "content-type");
  const value = values[0] ?? "";
  if (values.length !== 1 || !/^multipart\/form-data\s*;.*\bboundary=(?:"[^"]+"|[^;\s]+)(?:\s*;.*)?$/iu.test(value)) {
    throw new PiControlRequestError(415);
  }
}

function optionalBoundedJsonString(value: unknown, maxBytes: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new PiControlRequestError(400);
  const normalized = value.trim();
  if (Buffer.byteLength(normalized, "utf8") > maxBytes) throw new PiControlRequestError(413);
  return normalized || undefined;
}

function optionalBoundedFormString(value: FormDataEntryValue | null, maxBytes: number): string | undefined {
  if (value === null) return undefined;
  if (typeof value !== "string") throw new PiControlRequestError(400);
  const normalized = value.trim();
  if (Buffer.byteLength(normalized, "utf8") > maxBytes) throw new PiControlRequestError(413);
  return normalized || undefined;
}

function normalizeHeaders(headers: http.IncomingHttpHeaders): Headers {
  const normalized = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") normalized.set(key, value);
    else if (Array.isArray(value)) normalized.set(key, value.join(", "));
  }
  return normalized;
}

function rawHeaderValues(rawHeaders: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === name) values.push(rawHeaders[index + 1] ?? "");
  }
  return values;
}

function constantTimeEqual(supplied: string, expected: string): boolean {
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function originAuthority(value: string): string | null {
  try {
    const parsed = new URL(value);
    return parsed.origin === value && parsed.protocol === "http:" ? parsed.host : null;
  } catch { return null; }
}

function allowedPreflightMethod(pathname: string, method: string): boolean {
  if (pathname === "/mic") return method === "GET" || method === "POST";
  return (pathname === "/v1/audio/transcriptions" || pathname === "/v1/audio/speech") && method === "POST";
}

function allowedPreflightHeaders(value: string): boolean {
  const values = value.split(",").map(item => item.trim().toLowerCase()).filter(Boolean);
  return values.length > 0 && new Set(values).size === values.length
    && values.every(item => item === "authorization" || item === "content-type")
    && values.includes("authorization");
}

function isExactBoundAddress(actual: string, configured: string): boolean {
  return actual === configured || (configured === "::1" && actual === "::1");
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number, controller: AbortController): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new PiControlRequestError(504));
          controller.abort();
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function waitForDrain(tasks: Promise<unknown>[], timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      Promise.allSettled(tasks).then(() => undefined),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
