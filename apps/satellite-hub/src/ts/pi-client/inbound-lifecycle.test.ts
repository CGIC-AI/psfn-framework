import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";

import type { PiClientConfig } from "../shared/env.js";
import { PiRealtimeClient } from "./client.js";
import { HubOpenAiRelayClient } from "./relay-client.js";

test("Pi realtime client contains a malformed Hub frame and reconnects", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  let connectionCount = 0;
  const recoveredHello = Promise.withResolvers<void>();
  server.on("connection", socket => {
    connectionCount += 1;
    const generation = connectionCount;
    socket.once("message", raw => {
      const hello = JSON.parse(raw.toString()) as { type?: unknown };
      assert.equal(hello.type, "hello");
      if (generation === 1) socket.send("{");
      else recoveredHello.resolve();
    });
  });
  const client = new PiRealtimeClient(piConfig(`ws://127.0.0.1:${address.port}/`, true));
  client.start();
  try {
    await withTimeout(recoveredHello.promise, 5_000);
    assert.equal(connectionCount, 2);
  } finally {
    client.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("Pi relay client rejects a malformed frame, reconnects, and completes fresh work", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  let connectionCount = 0;
  const recovered = Promise.withResolvers<void>();
  server.on("connection", socket => {
    connectionCount += 1;
    const generation = connectionCount;
    socket.on("message", raw => {
      const message = JSON.parse(raw.toString()) as { type?: unknown; requestId?: unknown };
      if (message.type === "hello") {
        if (generation === 1) socket.send("{");
        else {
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
          recovered.resolve();
        }
      } else if (message.type === "relay.stt" && typeof message.requestId === "string") {
        socket.send(JSON.stringify({
          type: "relay.stt.result",
          requestId: message.requestId,
          text: "recovered",
          provider: "test",
          latencyMs: 1,
        }));
      }
    });
  });
  const client = new HubOpenAiRelayClient(piConfig(`ws://127.0.0.1:${address.port}/`, false));
  client.start();
  try {
    await withTimeout(recovered.promise, 5_000);
    const result = await withTimeout(client.transcribePcm(Buffer.from([1, 0])), 1_000);
    assert.deepEqual(result, { text: "recovered", provider: "test", latencyMs: 1 });
    assert.equal(connectionCount, 2);
  } finally {
    client.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("Pi realtime diagnostics never emit attacker-controlled Hub error text", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const sentinel = "UPSTREAM_ERROR_PRIVATE_SENTINEL";
  const observed: string[] = [];
  const originalError = globalThis.console.error;
  globalThis.console.error = (...values: unknown[]) => { observed.push(values.map(String).join(" ")); };
  const delivered = Promise.withResolvers<void>();
  server.on("connection", socket => {
    socket.once("message", () => {
      socket.send(JSON.stringify({ type: "error-event", data: { message: sentinel } }));
      delivered.resolve();
    });
  });
  const client = new PiRealtimeClient(piConfig(`ws://127.0.0.1:${address.port}/`, true));
  client.start();
  try {
    await withTimeout(delivered.promise, 1_000);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(observed.join("\n").includes('"event":"Hub error:"'));
    assert.doesNotMatch(observed.join("\n"), /UPSTREAM_ERROR_PRIVATE_SENTINEL/u);
  } finally {
    client.stop();
    globalThis.console.error = originalError;
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return await Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Pi security test timed out")), timeoutMs);
      timer.unref();
    }),
  ]);
}

function piConfig(hubUrl: string, realtimeAudioEnabled: boolean): PiClientConfig {
  return {
    hubUrl,
    deviceCredential: "test-device-credential",
    relayDeviceCredential: "test-relay-credential",
    deviceId: "pi-test",
    deviceName: "Pi Test",
    realtimeAudioEnabled,
    relayRequestTimeoutMs: 1_000,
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
