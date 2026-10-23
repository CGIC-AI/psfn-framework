import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { WebSocketServer, type WebSocket } from "ws";

const DEVICE_CREDENTIAL = "PiDevice_7qZ!2pL@9vR#4mN$8sT%6xC&3kD";
const RELAY_CREDENTIAL = "PiRelay_8rA!3qM@0wS#5nP$9tU%7yD&4lE";
const CONTROL_TOKEN = "PiControl_9sB!4rN@1xT#6pQ$0uV%8zE&5mF";
const HOSTILE_SENTINEL = "PI_PROCESS_HOSTILE_PRIVATE_SENTINEL";
const PI_MAIN = fileURLToPath(new URL("./main.js", import.meta.url));

test("forked Pi entrypoint contains repeated malformed HTTP and WebSocket input, then recovers", async () => {
  const hub = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(hub, "listening");
  const hubAddress = hub.address();
  assert.ok(hubAddress && typeof hubAddress !== "string");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-process-parser-"));
  const audioMarker = path.join(root, "audio-started");
  const controlPort = await reservePort();
  const healthy = Promise.withResolvers<void>();
  const generations = { realtime: 0, relay: 0 };
  const authenticated = new Set<"realtime" | "relay">();
  let relayProviderRequests = 0;
  let relaySocket: WebSocket | null = null;

  hub.on("connection", socket => {
    let kind: "realtime" | "relay" | null = null;
    socket.on("message", raw => {
      const message = JSON.parse(raw.toString()) as {
        type?: unknown;
        deviceId?: unknown;
        credential?: unknown;
        requestId?: unknown;
      };
      if (!kind) {
        assert.equal(message.type, "hello");
        kind = String(message.deviceId).endsWith("-relay") ? "relay" : "realtime";
        assert.equal(message.credential, kind === "relay" ? RELAY_CREDENTIAL : DEVICE_CREDENTIAL);
        generations[kind] += 1;
        const generation = generations[kind];
        if (generation === 1) socket.send("{");
        else if (generation === 2) {
          socket.send(JSON.stringify({ type: "unknown.provider.command", data: HOSTILE_SENTINEL }));
        } else if (generation === 3) {
          socket.send(JSON.stringify({ type: "text", data: "audio-init", extra: HOSTILE_SENTINEL }));
        } else {
          socket.send(JSON.stringify(helloAck(kind)));
          if (kind === "realtime") {
            socket.send(JSON.stringify({ type: "status", data: "call_initialized" }));
          } else {
            relaySocket = socket;
          }
          authenticated.add(kind);
          if (authenticated.size === 2) healthy.resolve();
        }
        return;
      }
      if (kind === "relay" && message.type === "relay.tts" && typeof message.requestId === "string") {
        relayProviderRequests += 1;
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
    });
  });

  const child = spawnPiMain(`ws://127.0.0.1:${hubAddress.port}/`, controlPort, {
    PI_TEST_AUDIO_MARKER: audioMarker,
    AUDIO_OUTPUT_COMMAND: `${process.execPath} -e "require('node:fs').writeFileSync(process.env.PI_TEST_AUDIO_MARKER,'started');process.stdin.resume()"`,
  });
  try {
    await withTimeout(healthy.promise, 15_000);
    assert.equal(child.process.exitCode, null);
    assert.deepEqual(generations, { realtime: 4, relay: 4 });
    assert.ok(relaySocket);
    assert.equal(relayProviderRequests, 0);
    assert.equal(fs.existsSync(audioMarker), false);

    const authority = `127.0.0.1:${controlPort}`;
    const hostileTargets = [
      "http://[",
      `http://attacker.example/${HOSTILE_SENTINEL}`,
      `//attacker.example/${HOSTILE_SENTINEL}`,
      "/mic%ZZ",
      `/mic?value=${HOSTILE_SENTINEL}`,
    ];
    for (let repetition = 0; repetition < 2; repetition += 1) {
      for (const target of hostileTargets) {
        const response = await rawHttp(controlPort, [
          `GET ${target} HTTP/1.1`,
          `Host: ${authority}`,
          `Authorization: Bearer ${CONTROL_TOKEN}`,
          "Connection: close",
          "",
          "",
        ].join("\r\n"));
        assert.match(response, /^HTTP\/1\.1 400 /u);
      }
    }
    assert.equal(child.process.exitCode, null);
    assert.equal(relayProviderRequests, 0);

    const state = await request(controlPort, "/mic", {
      headers: { Host: authority, Authorization: `Bearer ${CONTROL_TOKEN}` },
    });
    assert.equal(state.status, 200);
    assert.match(state.body, /"muted":false/u);

    const speech = await request(controlPort, "/v1/audio/speech", {
      method: "POST",
      headers: {
        Host: authority,
        Authorization: `Bearer ${CONTROL_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ input: "legitimate recovery" }),
    });
    assert.equal(speech.status, 200);
    assert.equal(speech.body, "audio");
    assert.equal(relayProviderRequests, 1);
    assertPrivateProcessOutput(child.output(), [
      HOSTILE_SENTINEL,
      DEVICE_CREDENTIAL,
      RELAY_CREDENTIAL,
      CONTROL_TOKEN,
    ]);
  } finally {
    await stopChild(child.process);
    for (const socket of hub.clients) socket.terminate();
    await closeWebSocketServer(hub);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("forked Pi entrypoint rejects reachable non-loopback plaintext before TCP or credential use", async () => {
  const destination = nonLoopbackIpv4();
  const tcp = net.createServer();
  let connections = 0;
  let received = "";
  tcp.on("connection", socket => {
    connections += 1;
    socket.on("data", chunk => { received += chunk.toString("utf8"); });
  });
  await new Promise<void>((resolve, reject) => {
    tcp.once("error", reject);
    tcp.listen(0, "0.0.0.0", resolve);
  });
  const address = tcp.address() as AddressInfo;
  const child = spawnPiMain(`ws://${destination}:${address.port}/`, undefined);
  try {
    const [exitCode] = await withTimeout(once(child.process, "exit"), 3_000);
    assert.equal(exitCode, 1);
    assert.equal(connections, 0);
    assert.equal(received, "");
    assertPrivateProcessOutput(child.output(), [DEVICE_CREDENTIAL, RELAY_CREDENTIAL]);
  } finally {
    await stopChild(child.process);
    await new Promise<void>(resolve => tcp.close(() => resolve()));
  }
});

test("forked Pi entrypoint authenticates neither client over untrusted WSS", async () => {
  const fixture = loadLoopbackTlsFixture();
  const secure = https.createServer({ key: fixture.key, cert: fixture.certificate });
  const hub = new WebSocketServer({ server: secure });
  let tlsFailures = 0;
  let connections = 0;
  secure.on("tlsClientError", () => { tlsFailures += 1; });
  hub.on("connection", () => { connections += 1; });
  await new Promise<void>((resolve, reject) => {
    secure.once("error", reject);
    secure.listen(0, "127.0.0.1", resolve);
  });
  const address = secure.address() as AddressInfo;
  const child = spawnPiMain(`wss://127.0.0.1:${address.port}/`, await reservePort());
  try {
    await waitFor(() => tlsFailures >= 2, 3_000);
    assert.equal(child.process.exitCode, null);
    assert.equal(connections, 0);
    assertPrivateProcessOutput(child.output(), [DEVICE_CREDENTIAL, RELAY_CREDENTIAL, CONTROL_TOKEN]);
  } finally {
    await stopChild(child.process);
    for (const socket of hub.clients) socket.terminate();
    await closeWebSocketServer(hub);
    await new Promise<void>(resolve => secure.close(() => resolve()));
  }
});

test("forked Pi entrypoint authenticates realtime and relay only when WSS is explicitly trusted", async () => {
  const fixture = loadLoopbackTlsFixture();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-wss-trust-"));
  const caPath = path.join(root, "loopback-ca.pem");
  fs.writeFileSync(caPath, fixture.certificate);
  const secure = https.createServer({ key: fixture.key, cert: fixture.certificate });
  const hub = new WebSocketServer({ server: secure });
  const hellos = new Map<string, unknown>();
  const authenticated = Promise.withResolvers<void>();
  hub.on("connection", socket => {
    socket.once("message", raw => {
      const message = JSON.parse(raw.toString()) as { type?: unknown; deviceId?: unknown; credential?: unknown };
      assert.equal(message.type, "hello");
      hellos.set(String(message.deviceId), message.credential);
      if (hellos.size === 2) authenticated.resolve();
    });
  });
  await new Promise<void>((resolve, reject) => {
    secure.once("error", reject);
    secure.listen(0, "127.0.0.1", resolve);
  });
  const address = secure.address() as AddressInfo;
  const child = spawnPiMain(
    `wss://127.0.0.1:${address.port}/`,
    await reservePort(),
    { NODE_EXTRA_CA_CERTS: caPath },
  );
  try {
    await withTimeout(authenticated.promise, 5_000);
    assert.equal(child.process.exitCode, null);
    assert.equal(hellos.get("pi-process-test"), DEVICE_CREDENTIAL);
    assert.equal(hellos.get("pi-process-test-relay"), RELAY_CREDENTIAL);
    assertPrivateProcessOutput(child.output(), [DEVICE_CREDENTIAL, RELAY_CREDENTIAL, CONTROL_TOKEN]);
  } finally {
    await stopChild(child.process);
    for (const socket of hub.clients) socket.terminate();
    await closeWebSocketServer(hub);
    await new Promise<void>(resolve => secure.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function helloAck(kind: "realtime" | "relay"): Record<string, unknown> {
  return {
    type: "hello.ack",
    sessionId: `${kind}-session`,
    channelId: `${kind}-channel`,
    deviceId: kind === "relay" ? "pi-process-test-relay" : "pi-process-test",
    deviceName: kind === "relay" ? "Pi Process Test OpenAI Relay" : "Pi Process Test",
    satelliteId: kind === "relay" ? "pi-process-test-relay" : "pi-process-test",
    satelliteName: kind === "relay" ? "Pi Process Test OpenAI Relay" : "Pi Process Test",
    capabilities: {},
  };
}

function spawnPiMain(
  hubUrl: string,
  controlPort?: number,
  extraEnv: NodeJS.ProcessEnv = {},
): { process: ChildProcess; output: () => string } {
  let output = "";
  const child = spawn(process.execPath, [PI_MAIN], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HUB_WS_URL: hubUrl,
      DEVICE_ID: "pi-process-test",
      DEVICE_NAME: "Pi Process Test",
      HUB_DEVICE_TOKEN: DEVICE_CREDENTIAL,
      HUB_RELAY_DEVICE_TOKEN: RELAY_CREDENTIAL,
      PI_CLIENT_REALTIME_AUDIO_ENABLED: "true",
      PI_CLIENT_RELAY_REQUEST_TIMEOUT_MS: "2000",
      AUDIO_INPUT_COMMAND: `${process.execPath} -e "setInterval(() => {}, 1000)"`,
      AUDIO_OUTPUT_COMMAND: `${process.execPath} -e "process.stdin.resume()"`,
      PI_CLIENT_CONTROL_BIND_HOST: controlPort === undefined ? "" : "127.0.0.1",
      PI_CLIENT_CONTROL_PORT: controlPort === undefined ? "" : String(controlPort),
      PI_CLIENT_CONTROL_TOKEN: controlPort === undefined ? "" : CONTROL_TOKEN,
      PI_CLIENT_CONTROL_TRUSTED_ORIGIN: "",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", chunk => { output += chunk.toString("utf8"); });
  child.stderr?.on("data", chunk => { output += chunk.toString("utf8"); });
  return { process: child, output: () => output };
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  try {
    await withTimeout(exited, 2_000);
  } catch {
    child.kill("SIGKILL");
    await exited;
  }
}

async function reservePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return address.port;
}

function nonLoopbackIpv4(): string {
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal && !entry.address.startsWith("169.254.")) {
        return entry.address;
      }
    }
  }
  throw new Error("Pi transport security test requires a reachable non-loopback IPv4 address");
}

function loadLoopbackTlsFixture(): { certificate: string; key: string } {
  let root = process.cwd();
  while (path.dirname(root) !== root && !fs.existsSync(path.join(root, "src/test-support/loopback-tls-certificate.ts"))) {
    root = path.dirname(root);
  }
  const source = fs.readFileSync(path.join(root, "src/test-support/loopback-tls-certificate.ts"), "utf8");
  const certificate = source.match(/LOOPBACK_TLS_CERTIFICATE = `([\s\S]*?)`;/u)?.[1];
  const key = source.match(/LOOPBACK_TLS_PRIVATE_KEY = `([\s\S]*?)`;/u)?.[1];
  if (!certificate || !key) throw new Error("Loopback TLS test fixture is malformed");
  return { certificate, key };
}

function assertPrivateProcessOutput(output: string, sentinels: readonly string[]): void {
  for (const sentinel of sentinels) assert.equal(output.includes(sentinel), false);
  assert.doesNotMatch(output, /NODE_TLS_REJECT_UNAUTHORIZED|rejectUnauthorized/u);
}

async function rawHttp(port: number, payload: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let response = "";
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.end(payload));
    socket.on("data", chunk => { response += chunk; });
    socket.once("end", () => resolve(response));
    socket.once("error", reject);
  });
}

async function request(
  port: number,
  requestPath: string,
  options: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  return await new Promise((resolve, reject) => {
    const body = options.body ?? "";
    const headers = { ...options.headers };
    if (body) headers["Content-Length"] = String(Buffer.byteLength(body));
    const outgoing = http.request({
      host: "127.0.0.1",
      port,
      path: requestPath,
      method: options.method ?? "GET",
      headers,
    }, incoming => {
      const chunks: Buffer[] = [];
      incoming.on("data", chunk => chunks.push(Buffer.from(chunk)));
      incoming.once("end", () => resolve({
        status: incoming.statusCode ?? 0,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    outgoing.once("error", reject);
    outgoing.end(body);
  });
}

async function closeWebSocketServer(server: WebSocketServer): Promise<void> {
  await new Promise<void>(resolve => server.close(() => resolve()));
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Pi process security test timed out");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function withTimeout<T>(promise: PromiseLike<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Pi process security test timed out")), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
