import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import test from "node:test";

import { WebSocketServer } from "ws";

import type { PiClientConfig, PiClientControlConfig } from "../shared/env.js";
import {
  DEFAULT_PI_CONTROL_RESOURCE_LIMITS,
  PiClientApiServer,
  type PiControlResourceLimits,
} from "./mic-control-server.js";
import { HubOpenAiRelayClient } from "./relay-client.js";

const CONTROL_TOKEN = "PiControl_7qZ!2pL@9vR#4mN$8sT%6xC&3kD";

test("Pi control rejects hostile authority, browser, credentials and media before side effects, then recovers", async () => {
  const relay = new FakeRelay();
  const control: PiClientControlConfig = { bindHost: "127.0.0.1", port: 0, token: CONTROL_TOKEN };
  const server = new PiClientApiServer(control, relay.asClient(), null);
  await server.start();
  const port = serverPort(server);
  const authority = `127.0.0.1:${port}`;
  control.trustedOrigin = `http://${authority}`;
  try {
    const unauthorized = await httpRequest(port, "/v1/audio/speech", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ input: "INPUT_SECRET_SENTINEL" }),
    });
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers["access-control-allow-origin"], undefined);
    assert.doesNotMatch(unauthorized.body, /INPUT_SECRET_SENTINEL|PiControl_/u);

    for (const headers of [
      { Host: "attacker.example", Authorization: bearer() },
      { Host: `localhost:${port}`, Authorization: bearer() },
      { Host: authority, Authorization: bearer(), Origin: "https://attacker.example" },
      { Host: authority, Authorization: bearer(), Origin: "null" },
      { Host: authority, Authorization: bearer(), "Sec-Fetch-Site": "cross-site" },
      { Host: authority, Authorization: bearer(), Forwarded: `host=${authority}` },
    ]) {
      const response = await httpRequest(port, "/mic", { headers });
      assert.equal(response.status, 403);
      assert.equal(response.headers["access-control-allow-origin"], undefined);
    }

    const wrong = await httpRequest(port, "/mic", {
      headers: { Host: authority, Authorization: "Bearer wrong-secret-value" },
    });
    assert.equal(wrong.status, 401);
    assert.doesNotMatch(wrong.body, /wrong-secret-value/u);

    const textPlain = await httpRequest(port, "/v1/audio/speech", {
      method: "POST",
      headers: { Host: authority, Authorization: bearer(), "Content-Type": "text/plain" },
      body: JSON.stringify({ input: "DO_NOT_RELAY_SENTINEL" }),
    });
    assert.equal(textPlain.status, 415);
    assert.equal(relay.ttsCalls, 0);

    const hostileMic = await httpRequest(port, "/mic", {
      method: "POST",
      headers: {
        Host: authority,
        Authorization: bearer(),
        Origin: "https://attacker.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ muted: true }),
    });
    assert.equal(hostileMic.status, 403);

    const rawAttacks = [
      `GET /mic HTTP/1.1\r\nHost: ${authority}\r\nAuthorization: ${bearer()}\r\nAuthorization: ${bearer()}\r\nConnection: close\r\n\r\n`,
      `GET /mic HTTP/1.1\r\nHost: ${authority}\r\nHost: ${authority}\r\nAuthorization: ${bearer()}\r\nConnection: close\r\n\r\n`,
      `GET /mic?token=QUERY_SECRET_SENTINEL HTTP/1.1\r\nHost: ${authority}\r\nAuthorization: ${bearer()}\r\nConnection: close\r\n\r\n`,
    ];
    for (const attack of rawAttacks) {
      const response = await rawRequest(port, attack);
      assert.doesNotMatch(response, /^HTTP\/1\.1 200 /u);
      assert.doesNotMatch(response, /QUERY_SECRET_SENTINEL|PiControl_/u);
    }

    const unauthenticatedMalformed = await rawRequest(port,
      `GET http://[ HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`);
    assert.match(unauthenticatedMalformed, /^HTTP\/1\.1 400 /u);

    for (const target of ["http://[", "/bad%", "//foreign.example.test/mic"]) {
      const response = await rawRequest(port,
        `GET ${target} HTTP/1.1\r\nHost: ${authority}\r\nAuthorization: ${bearer()}\r\nConnection: close\r\n\r\n`);
      assert.match(response, /^HTTP\/1\.1 400 /u);
      assert.doesNotMatch(response, /http:\/\/\[|foreign\.example/u);
    }

    const state = await httpRequest(port, "/mic", {
      headers: { Host: authority, Authorization: bearer() },
    });
    assert.equal(state.status, 200);
    assert.match(state.body, /"muted":false/u);

    const browserState = await httpRequest(port, "/mic", {
      headers: { Host: authority, Authorization: bearer(), Origin: control.trustedOrigin },
    });
    assert.equal(browserState.status, 200);
    assert.equal(browserState.headers["access-control-allow-origin"], control.trustedOrigin);
    assert.equal(browserState.headers.vary, "Origin");

    const preflight = await httpRequest(port, "/v1/audio/speech", {
      method: "OPTIONS",
      headers: {
        Host: authority,
        Origin: control.trustedOrigin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization, content-type",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers["access-control-allow-origin"], control.trustedOrigin);

    const speech = await httpRequest(port, "/v1/audio/speech", {
      method: "POST",
      headers: {
        Host: authority,
        Authorization: bearer(),
        Origin: control.trustedOrigin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ input: "authorized" }),
    });
    assert.equal(speech.status, 200);
    assert.equal(speech.headers["access-control-allow-origin"], control.trustedOrigin);
    assert.equal(speech.body, "audio");
    assert.equal(relay.ttsCalls, 1);

    const form = new FormData();
    form.set("file", new Blob([Uint8Array.from(minimalWav(2))], { type: "audio/wav" }), "voice.wav");
    const transcription = await fetch(`http://${authority}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: bearer() },
      body: form,
    });
    assert.equal(transcription.status, 200);
    assert.deepEqual(await transcription.json(), { text: "transcript", provider: "fake", latency_ms: 1 });
    assert.equal(relay.sttCalls, 1);
  } finally {
    await server.close();
  }
});

test("Pi control enforces declared, chunked and timed body limits before provider work", async () => {
  const relay = new FakeRelay();
  const limits = testLimits({ maxJsonBodyBytes: 64, maxTtsTextBytes: 52, bodyTimeoutMs: 60 });
  const server = await startServer(relay, limits);
  const port = serverPort(server);
  const authority = `127.0.0.1:${port}`;
  try {
    const exactBody = JSON.stringify({ input: "x".repeat(52) });
    assert.equal(Buffer.byteLength(exactBody), 64);
    const exact = await httpRequest(port, "/v1/audio/speech", {
      method: "POST",
      headers: { Host: authority, Authorization: bearer(), "Content-Type": "application/json" },
      body: exactBody,
    });
    assert.equal(exact.status, 200);
    assert.equal(relay.ttsCalls, 1);

    const exactChunked = await rawRequest(port,
      `POST /v1/audio/speech HTTP/1.1\r\nHost: ${authority}\r\nAuthorization: ${bearer()}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n40\r\n${exactBody}\r\n0\r\n\r\n`);
    assert.match(exactChunked, /^HTTP\/1\.1 200 /u);
    assert.equal(relay.ttsCalls, 2);

    const declared = await rawRequest(port,
      `POST /v1/audio/speech HTTP/1.1\r\nHost: ${authority}\r\nAuthorization: ${bearer()}\r\nContent-Type: application/json\r\nContent-Length: 65\r\nConnection: close\r\n\r\n`);
    assert.match(declared, /^HTTP\/1\.1 413 /u);

    const chunked = await rawRequest(port,
      `POST /v1/audio/speech HTTP/1.1\r\nHost: ${authority}\r\nAuthorization: ${bearer()}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n41\r\n${"x".repeat(65)}\r\n0\r\n\r\n`);
    assert.match(chunked, /^HTTP\/1\.1 413 /u);
    assert.equal(relay.ttsCalls, 2);

    const slow = await slowRequest(port,
      `POST /v1/audio/speech HTTP/1.1\r\nHost: ${authority}\r\nAuthorization: ${bearer()}\r\nContent-Type: application/json\r\nContent-Length: 20\r\nConnection: close\r\n\r\n{`);
    assert.match(slow, /^HTTP\/1\.1 408 /u);
    assert.equal(relay.ttsCalls, 2);

    const recovered = await httpRequest(port, "/v1/audio/speech", {
      method: "POST",
      headers: { Host: authority, Authorization: bearer(), "Content-Type": "application/json" },
      body: JSON.stringify({ input: "fresh" }),
    });
    assert.equal(recovered.status, 200);
    assert.equal(relay.ttsCalls, 3);
  } finally {
    await server.close();
  }
});

test("Pi control bounds multipart decoding and provider results with fresh recovery", async () => {
  const relay = new FakeRelay();
  const limits = testLimits({
    maxMultipartBodyBytes: 512,
    maxDecodedAudioBytes: 46,
    maxTranscriptBytes: 10,
    maxReturnedAudioBytes: 5,
  });
  const server = await startServer(relay, limits);
  const port = serverPort(server);
  const authority = `127.0.0.1:${port}`;
  const transcribe = async (wav: Buffer): Promise<Response> => {
    const form = new FormData();
    form.set("file", new Blob([Uint8Array.from(wav)], { type: "audio/wav" }), "voice.wav");
    return await fetch(`http://${authority}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: bearer() },
      body: form,
    });
  };
  try {
    const exact = await transcribe(minimalWav(2));
    assert.equal(exact.status, 200);
    assert.equal(relay.sttCalls, 1);

    const decodedOneOver = await transcribe(minimalWav(3));
    assert.equal(decodedOneOver.status, 413);
    assert.equal(relay.sttCalls, 1);

    const wireOneOver = await rawRequest(port,
      `POST /v1/audio/transcriptions HTTP/1.1\r\nHost: ${authority}\r\nAuthorization: ${bearer()}\r\nContent-Type: multipart/form-data; boundary=x\r\nContent-Length: 513\r\nConnection: close\r\n\r\n`);
    assert.match(wireOneOver, /^HTTP\/1\.1 413 /u);
    assert.equal(relay.sttCalls, 1);

    relay.transcript = "x".repeat(11);
    const oversizedTranscript = await transcribe(minimalWav(2));
    assert.equal(oversizedTranscript.status, 502);
    assert.doesNotMatch(await oversizedTranscript.text(), /xxxxxxxxxxx/u);

    relay.audio = Buffer.alloc(6, 1);
    const oversizedAudio = await httpRequest(port, "/v1/audio/speech", {
      method: "POST",
      headers: { Host: authority, Authorization: bearer(), "Content-Type": "application/json" },
      body: JSON.stringify({ input: "bounded" }),
    });
    assert.equal(oversizedAudio.status, 502);
    assert.doesNotMatch(oversizedAudio.body, /bounded/u);

    relay.transcript = "fresh";
    relay.audio = Buffer.from("audio");
    assert.equal((await transcribe(minimalWav(2))).status, 200);
  } finally {
    await server.close();
  }
});

test("Pi control aborts signal-aware provider work when the real client socket disconnects and recovers", async () => {
  const hub = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(hub, "listening");
  const hubAddress = hub.address();
  assert.ok(hubAddress && typeof hubAddress !== "string");
  const relayReady = Promise.withResolvers<void>();
  let relayCalls = 0;
  hub.on("connection", socket => {
    socket.on("message", raw => {
      const message = JSON.parse(raw.toString()) as { type?: unknown; requestId?: unknown };
      if (message.type === "hello") {
        socket.send(JSON.stringify({
          type: "hello.ack",
          sessionId: "relay-session",
          channelId: "relay-channel",
          deviceId: "pi-test-relay",
          deviceName: "Pi Test Relay",
          satelliteId: "pi-test-relay",
          satelliteName: "Pi Test Relay",
          capabilities: {},
        }));
        relayReady.resolve();
      } else if (message.type === "relay.tts" && typeof message.requestId === "string") {
        relayCalls += 1;
        if (relayCalls === 2) {
          socket.send(JSON.stringify({
            type: "relay.tts.chunk",
            requestId: message.requestId,
            audio: Buffer.from("audio").toString("base64"),
          }));
          socket.send(JSON.stringify({
            type: "relay.tts.done",
            requestId: message.requestId,
            mimeType: "audio/mpeg",
          }));
        }
      }
    });
  });
  const relay = new HubOpenAiRelayClient(piConfig(`ws://127.0.0.1:${hubAddress.port}/`));
  relay.start();
  await relayReady.promise;
  const server = await startServer({ asClient: () => relay }, testLimits({
    maxProviderOperations: 1,
    providerTimeoutMs: 2_000,
  }));
  const port = serverPort(server);
  const authority = `127.0.0.1:${port}`;
  try {
    const socket = await openProviderRequest(port, authority);
    await waitFor(() => relayCalls === 1);
    const disconnectedAt = Date.now();
    socket.destroy();

    const recovered = await requestUntilAdmitted(port, "/v1/audio/speech", {
      method: "POST",
      headers: { Host: authority, Authorization: bearer(), "Content-Type": "application/json" },
      body: JSON.stringify({ input: "fresh" }),
    }, disconnectedAt + 500);
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body, "audio");
    assert.equal(relayCalls, 2);
  } finally {
    await server.close();
    relay.stop();
    for (const socket of hub.clients) socket.terminate();
    await new Promise<void>(resolve => hub.close(() => resolve()));
  }
});

test("Pi control retains provider admission after disconnect when cancellation is ignored", async () => {
  const relay = new BlockingRelay();
  const server = await startServer(relay, testLimits({
    maxProviderOperations: 1,
    providerTimeoutMs: 2_000,
  }));
  const port = serverPort(server);
  const authority = `127.0.0.1:${port}`;
  const options = {
    method: "POST",
    headers: { Host: authority, Authorization: bearer(), "Content-Type": "application/json" },
    body: JSON.stringify({ input: "bounded" }),
  };
  try {
    const socket = await openProviderRequest(port, authority);
    await waitFor(() => relay.calls === 1 && relay.active === 1);
    socket.destroy();

    const rejected = await httpRequest(port, "/v1/audio/speech", options);
    assert.equal(rejected.status, 429);
    assert.equal(relay.calls, 1);
    assert.equal(relay.active, 1);

    relay.releaseAll();
    await waitFor(() => relay.active === 0);
    const recoveredPromise = httpRequest(port, "/v1/audio/speech", options);
    await waitFor(() => relay.calls === 2);
    relay.releaseAll();
    assert.equal((await recoveredPromise).status, 200);
  } finally {
    relay.releaseAll();
    await server.close();
  }
});

test("Pi control caps provider concurrency during a 200-request flood and drains shutdown", async () => {
  const relay = new BlockingRelay();
  const limits = testLimits({
    maxConnections: 256,
    maxInflightRequests: 4,
    maxProviderOperations: 2,
    providerTimeoutMs: 100,
    shutdownTimeoutMs: 80,
  });
  const server = await startServer(relay, limits);
  const port = serverPort(server);
  const authority = `127.0.0.1:${port}`;
  const options = {
    method: "POST",
    headers: { Host: authority, Authorization: bearer(), "Content-Type": "application/json" },
    body: JSON.stringify({ input: "bounded" }),
  };
  try {
    const flood = Array.from({ length: 200 }, () => httpRequest(port, "/v1/audio/speech", options));
    await waitFor(() => relay.calls === 2);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(relay.calls, 2);
    assert.equal(relay.peak, 2);
    relay.releaseAll();
    await Promise.allSettled(flood);
    assert.ok(relay.peak <= 2);

    const callsAfterFlood = relay.calls;
    const freshPromise = httpRequest(port, "/v1/audio/speech", options);
    await waitFor(() => relay.calls === callsAfterFlood + 1);
    relay.releaseAll();
    assert.equal((await freshPromise).status, 200);

    const callsBeforeTimeout = relay.calls;
    const cancellationIgnoring = [
      httpRequest(port, "/v1/audio/speech", options),
      httpRequest(port, "/v1/audio/speech", options),
    ];
    await waitFor(() => relay.calls === callsBeforeTimeout + 2);
    const timedOut = await Promise.all(cancellationIgnoring);
    assert.deepEqual(timedOut.map(response => response.status), [504, 504]);
    assert.equal(relay.active, 2);
    const repeatFlood = await Promise.all(Array.from(
      { length: 20 },
      () => httpRequest(port, "/v1/audio/speech", options),
    ));
    assert.ok(repeatFlood.every(response => response.status === 429));
    assert.equal(relay.calls, callsBeforeTimeout + 2);
    const started = Date.now();
    await Promise.all([server.close(), server.close()]);
    assert.ok(Date.now() - started < 500);
    assert.equal(relay.active, 2);
    relay.releaseAll();
    await waitFor(() => relay.active === 0);
  } finally {
    await server.close();
  }
});

class FakeRelay {
  ttsCalls = 0;
  sttCalls = 0;
  audio = Buffer.from("audio");
  transcript = "transcript";

  asClient(): HubOpenAiRelayClient {
    return this as unknown as HubOpenAiRelayClient;
  }

  async synthesizeSpeech(): Promise<{ audio: Buffer; mimeType: string }> {
    this.ttsCalls += 1;
    return { audio: this.audio, mimeType: "audio/mpeg" };
  }

  async transcribePcm(): Promise<{ text: string; provider: string; latencyMs: number }> {
    this.sttCalls += 1;
    return { text: this.transcript, provider: "fake", latencyMs: 1 };
  }
}

class BlockingRelay {
  calls = 0;
  active = 0;
  peak = 0;
  private releases: Array<() => void> = [];

  asClient(): HubOpenAiRelayClient {
    return this as unknown as HubOpenAiRelayClient;
  }

  async synthesizeSpeech(): Promise<{ audio: Buffer; mimeType: string }> {
    this.calls += 1;
    this.active += 1;
    this.peak = Math.max(this.peak, this.active);
    await new Promise<void>(resolve => this.releases.push(resolve));
    this.active -= 1;
    return { audio: Buffer.from("audio"), mimeType: "audio/mpeg" };
  }

  releaseAll(): void {
    for (const release of this.releases.splice(0)) release();
  }
}

async function startServer(
  relay: { asClient(): HubOpenAiRelayClient },
  limits: Readonly<PiControlResourceLimits>,
): Promise<PiClientApiServer> {
  const server = new PiClientApiServer(
    { bindHost: "127.0.0.1", port: 0, token: CONTROL_TOKEN },
    relay.asClient(),
    null,
    limits,
  );
  await server.start();
  return server;
}

function testLimits(overrides: Partial<PiControlResourceLimits>): Readonly<PiControlResourceLimits> {
  return { ...DEFAULT_PI_CONTROL_RESOURCE_LIMITS, ...overrides };
}

function serverPort(server: PiClientApiServer): number {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address.port;
}

function bearer(): string {
  return `Bearer ${CONTROL_TOKEN}`;
}

interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

async function httpRequest(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string | undefined>; body?: string } = {},
): Promise<HttpResponse> {
  return await new Promise<HttpResponse>((resolve, reject) => {
    const body = options.body ?? "";
    const headers = Object.fromEntries(Object.entries(options.headers ?? {}).filter((entry): entry is [string, string] =>
      typeof entry[1] === "string"));
    if (body && headers["Content-Length"] === undefined) headers["Content-Length"] = String(Buffer.byteLength(body));
    const request = http.request({ host: "127.0.0.1", port, path, method: options.method ?? "GET", headers }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

async function requestUntilAdmitted(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string | undefined>; body?: string },
  deadline: number,
): Promise<HttpResponse> {
  while (true) {
    const response = await httpRequest(port, path, options);
    if (response.status !== 429) return response;
    if (Date.now() >= deadline) throw new Error("Provider capacity did not recover after disconnect");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function rawRequest(port: number, request: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let response = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.end(request));
    socket.on("data", chunk => { response += chunk; });
    socket.on("end", () => resolve(response));
    socket.on("error", reject);
  });
}

async function openProviderRequest(port: number, authority: string): Promise<net.Socket> {
  const body = JSON.stringify({ input: "disconnect" });
  const socket = net.createConnection({ host: "127.0.0.1", port });
  socket.on("error", () => undefined);
  await onceConnected(socket);
  socket.write([
    "POST /v1/audio/speech HTTP/1.1",
    `Host: ${authority}`,
    `Authorization: ${bearer()}`,
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(body)}`,
    "Connection: keep-alive",
    "",
    body,
  ].join("\r\n"));
  return socket;
}

async function onceConnected(socket: net.Socket): Promise<void> {
  if (!socket.connecting) return;
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
}

async function slowRequest(port: number, request: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let response = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(request));
    socket.on("data", chunk => { response += chunk; });
    socket.on("end", () => resolve(response));
    socket.on("error", reject);
  });
}

function minimalWav(pcmBytes: number): Buffer {
  const wav = Buffer.alloc(44 + pcmBytes);
  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + pcmBytes, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.writeUInt32LE(32_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(pcmBytes, 40);
  return wav;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Pi control test timed out");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function piConfig(hubUrl = "ws://127.0.0.1:1/"): PiClientConfig {
  return {
    hubUrl,
    deviceId: "pi-test",
    deviceName: "Pi Test",
    realtimeAudioEnabled: false,
    relayRequestTimeoutMs: 100,
    amicaBridge: null,
    control: null,
    inputCommand: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
    outputCommand: [process.execPath, "-e", "process.stdin.resume()"],
    sampleRate: 16_000,
    startThreshold: 0.008,
    continueThreshold: 0.004,
    ambientStartRatio: 1.5,
    interruptRatio: 1,
    startChunks: 1,
    releaseMs: 180,
    initialSilenceMs: 500,
    endSilenceMs: 700,
    maxTurnMs: 30_000,
    prerollChunks: 1,
    prerollLeadChunks: 1,
    micGain: 1,
    ducking: null,
  };
}
