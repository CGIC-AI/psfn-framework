import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";

import type { PiClientConfig } from "../shared/env.js";
import { HubOpenAiRelayClient } from "./relay-client.js";

test("Pi relay rejects oversized input and bounds callers waiting for readiness", async () => {
  const client = new HubOpenAiRelayClient(piConfig("ws://127.0.0.1:1/"));
  try {
    await assert.rejects(
      withTimeout(client.transcribePcm(Buffer.alloc(128 * 1024 + 1)), 100),
      /Relay request exceeds resource limit/u,
    );
    await assert.rejects(
      withTimeout(client.synthesizeSpeech("x".repeat(16 * 1024 + 1)), 100),
      /Relay request exceeds resource limit/u,
    );

    const controller = new AbortController();
    const cancelled = client.transcribePcm(Buffer.alloc(0), {}, controller.signal);
    controller.abort();
    await assert.rejects(cancelled, /Relay request cancelled/u);

    const admitted = Array.from({ length: 128 }, () => client.transcribePcm(Buffer.alloc(0)));
    await assert.rejects(
      withTimeout(client.transcribePcm(Buffer.alloc(0)), 100),
      /Relay request quota exceeded/u,
    );
    client.stop();
    assert.equal((await Promise.allSettled(admitted)).filter(result => result.status === "rejected").length, 128);
    await assert.rejects(client.transcribePcm(Buffer.alloc(0)), /Relay client is stopped/u);
  } finally {
    client.stop();
  }
});

test("Pi relay caps pending work and response memory, then accepts fresh work", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const socketReady = Promise.withResolvers<WebSocket>();
  const sttRequests: Array<{ socket: WebSocket; requestId: string }> = [];
  server.on("connection", socket => {
    socket.on("message", raw => {
      const message = JSON.parse(raw.toString()) as { type?: unknown; requestId?: unknown; text?: unknown };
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
        socketReady.resolve(socket);
      } else if (message.type === "relay.stt" && typeof message.requestId === "string") {
        sttRequests.push({ socket, requestId: message.requestId });
      } else if (message.type === "relay.tts" && typeof message.requestId === "string") {
        const chunkCount = typeof message.text === "string" && Buffer.byteLength(message.text) === 16 * 1024 ? 1 : 33;
        for (let index = 0; index < chunkCount; index += 1) {
          socket.send(JSON.stringify({ type: "relay.tts.chunk", requestId: message.requestId, audio: "AA==" }));
        }
        socket.send(JSON.stringify({ type: "relay.tts.done", requestId: message.requestId, mimeType: "audio/mpeg" }));
      }
    });
  });

  const client = new HubOpenAiRelayClient(piConfig(`ws://127.0.0.1:${address.port}/`));
  client.start();
  try {
    await withTimeout(socketReady.promise, 1_000);
    const exactCapacity = [
      client.transcribePcm(Buffer.alloc(128 * 1024)),
      ...Array.from({ length: 7 }, () => client.transcribePcm(Buffer.alloc(0))),
    ];
    await waitFor(() => sttRequests.length === 8);
    await assert.rejects(client.transcribePcm(Buffer.alloc(0)), /Relay request quota exceeded/u);

    for (const [index, request] of sttRequests.entries()) {
      request.socket.send(JSON.stringify({
        type: "relay.stt.result",
        requestId: request.requestId,
        text: index === 0 ? "x".repeat(64 * 1024) : "ok",
        provider: "test",
        latencyMs: 1,
      }));
    }
    const exactResults = await Promise.all(exactCapacity);
    assert.equal(exactResults.length, 8);
    assert.equal(Buffer.byteLength(exactResults[0]?.text ?? ""), 64 * 1024);

    const exactTts = await client.synthesizeSpeech("x".repeat(16 * 1024));
    assert.equal(exactTts.audio.byteLength, 1);

    await assert.rejects(client.synthesizeSpeech("bounded"), /Relay response exceeds resource limit/u);

    const oversizedResult = client.transcribePcm(Buffer.alloc(0));
    await waitFor(() => sttRequests.length === 9);
    const oversized = sttRequests[8];
    assert.ok(oversized);
    oversized.socket.send(JSON.stringify({
      type: "relay.stt.result",
      requestId: oversized.requestId,
      text: "x".repeat(64 * 1024 + 1),
      provider: "test",
      latencyMs: 1,
    }));
    await assert.rejects(oversizedResult, /Relay response exceeds resource limit/u);

    const freshRequest = client.transcribePcm(Buffer.alloc(0));
    await waitFor(() => sttRequests.length === 10);
    const fresh = sttRequests[9];
    assert.ok(fresh);
    fresh.socket.send(JSON.stringify({
      type: "relay.stt.result",
      requestId: fresh.requestId,
      text: "recovered",
      provider: "test",
      latencyMs: 1,
    }));
    assert.equal((await freshRequest).text, "recovered");

    const controller = new AbortController();
    const cancelled = client.transcribePcm(Buffer.alloc(0), {}, controller.signal);
    await waitFor(() => sttRequests.length === 11);
    controller.abort();
    await assert.rejects(cancelled, /Relay request cancelled/u);

    const postCancel = client.transcribePcm(Buffer.alloc(0));
    await waitFor(() => sttRequests.length === 12);
    const recovery = sttRequests[11];
    assert.ok(recovery);
    recovery.socket.send(JSON.stringify({
      type: "relay.stt.result",
      requestId: recovery.requestId,
      text: "post-cancel",
      provider: "test",
      latencyMs: 1,
    }));
    assert.equal((await postCancel).text, "post-cancel");
  } finally {
    client.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Pi relay test timed out");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return await Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => setTimeout(() => reject(new Error("Pi relay test timed out")), timeoutMs)),
  ]);
}

function piConfig(hubUrl: string): PiClientConfig {
  return {
    hubUrl,
    deviceId: "pi-test",
    deviceName: "Pi Test",
    realtimeAudioEnabled: false,
    relayRequestTimeoutMs: 2_000,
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
