import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { createComponentLogger } from '../../shared/logger.js';
import type {
  VoiceWireTransportData,
  WebSocketVoiceConnection,
} from '../../primitives/voice/transports/websocket/types.js';
import { DEFAULT_MAX_FRAME_BYTES } from '../../primitives/voice/transports/websocket/server.js';
import { ApiVoiceSocketOutput } from './voice-websocket-output.js';
import {
  type UnscopedApiAuthPrincipal,
} from '../backplane/http/auth.js';
import {
  resolveApiServerVoicePrincipal,
  type ApiVoiceCredentialSource,
  type ApiVoicePrincipalResolution,
} from './server/auth.js';
import {
  parseCanonicalApiRequestTarget,
  type CanonicalApiRequestTarget,
} from './server/http.js';

const log = createComponentLogger('ApiVoiceWebSocket');

const DEFAULT_VOICE_WEBSOCKET_PATH = '/v1/voice/ws';
const CLOSE_CODE_SERVER_SHUTDOWN = 1012;
type UpgradeRejectStatus = 400 | 401 | 403 | 404 | 503;

export type VoiceWebSocketCloseReason = 'client_disconnect' | 'shutdown';

export interface ApiWebSocketVoiceSession {
  id: string;
  openedAtMs: number;
  lastSeenAtMs: number;
}

export interface VoiceWebSocketRuntimeContext {
  request: IncomingMessage;
  principal: Readonly<UnscopedApiAuthPrincipal>;
  credentialSource: ApiVoiceCredentialSource;
}

export interface VoiceWebSocketRuntime {
  readonly maxFrameBytes?: number;
  attach(connection: WebSocketVoiceConnection, context: VoiceWebSocketRuntimeContext): () => void;
  stop(): void | Promise<void>;
}

export interface VoiceWebSocketRuntimeHooks {
  onSessionOpen?: (session: ApiWebSocketVoiceSession, context: VoiceWebSocketRuntimeContext) => void | Promise<void>;
  onSessionClose?: (session: ApiWebSocketVoiceSession, reason: VoiceWebSocketCloseReason) => void | Promise<void>;
  onMessage?: (session: ApiWebSocketVoiceSession, data: VoiceWireTransportData) => void | Promise<void>;
}

export interface ApiVoiceWebSocketConfig {
  apiKey?: string;
  principalResolver?: (req: IncomingMessage) => ApiVoicePrincipalResolution;
  path?: string;
  runtime?: VoiceWebSocketRuntime;
  runtimeHooks?: VoiceWebSocketRuntimeHooks;
  now?: () => number;
  createWebSocketServer?: () => WebSocketServer;
  resourceLimits?: Partial<ApiVoiceWebSocketResourceLimits>;
}

export interface ApiVoiceWebSocketResourceLimits {
  maxConnections: number;
  maxConnectionsPerPrincipal: number;
  maxBufferedBytes: number;
  maxPendingWrites: number;
  outputTimeoutMs: number;
}

export const DEFAULT_API_VOICE_WEBSOCKET_RESOURCE_LIMITS: Readonly<ApiVoiceWebSocketResourceLimits> = Object.freeze({
  maxConnections: 32,
  maxConnectionsPerPrincipal: 4,
  maxBufferedBytes: 1024 * 1024,
  maxPendingWrites: 32,
  outputTimeoutMs: 5_000,
});

interface ActiveConnection {
  close: () => void;
}

class PendingVoiceUpgrade {
  readonly done: Promise<void>;
  private readonly timeout: NodeJS.Timeout;
  private readonly resolveDone: () => void;
  private settled = false;

  constructor(
    private readonly socket: Duplex,
    private readonly releaseAdmission: () => void,
    timeoutMs: number,
    private readonly onSettled: () => void,
  ) {
    let resolveDone!: () => void;
    this.done = new Promise<void>((resolve) => { resolveDone = resolve; });
    this.resolveDone = resolveDone;
    socket.once('close', this.handleTerminal);
    socket.once('error', this.handleTerminal);
    socket.once('end', this.handleTerminal);
    this.timeout = setTimeout(() => this.terminate(), timeoutMs);
    this.timeout.unref();
  }

  transfer(): boolean {
    return this.settle(false);
  }

  terminate(): void {
    if (this.settled) return;
    try {
      this.socket.destroy();
    } finally {
      // Duplex.destroy() marks the transport terminal synchronously even though
      // its close event is delivered on a later turn.
      if (this.socket.destroyed) this.settle(true);
    }
  }

  private readonly handleTerminal = (): void => {
    this.settle(true);
  };

  private settle(release: boolean): boolean {
    if (this.settled) return false;
    this.settled = true;
    clearTimeout(this.timeout);
    this.socket.removeListener('close', this.handleTerminal);
    this.socket.removeListener('error', this.handleTerminal);
    this.socket.removeListener('end', this.handleTerminal);
    if (release) this.releaseAdmission();
    this.onSettled();
    this.resolveDone();
    return true;
  }
}

function fireHook(fn: (() => void | Promise<void>) | undefined): void {
  if (!fn) return;
  Promise.resolve(fn()).catch((error) => {
    log.warn('Voice websocket hook failed', { error: String(error) });
  });
}

function decodeTextRawData(raw: RawData): string {
  if (typeof raw === 'string') return raw;
  if (raw instanceof Buffer) return raw.toString('utf8');
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8');
  if (raw instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(raw)).toString('utf8');
  }
  return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8');
}

function decodeBinaryRawData(raw: RawData): Uint8Array {
  if (raw instanceof Buffer) return new Uint8Array(raw);
  if (Array.isArray(raw)) return new Uint8Array(Buffer.concat(raw));
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
}

function sendUpgradeRejection(socket: Duplex, status: UpgradeRejectStatus): void {
  if (socket.destroyed) return;

  const statusText = status === 400
    ? 'Bad Request'
    : status === 401
      ? 'Unauthorized'
      : status === 403
        ? 'Forbidden'
        : status === 404
          ? 'Not Found'
          : 'Service Unavailable';
  socket.write(
    `HTTP/1.1 ${status} ${statusText}\r\n` +
    'Connection: close\r\n' +
    'Content-Length: 0\r\n\r\n',
  );
  socket.destroy();
}

function resolveResourceLimits(
  overrides: Partial<ApiVoiceWebSocketResourceLimits> = {},
): ApiVoiceWebSocketResourceLimits {
  const limits = { ...DEFAULT_API_VOICE_WEBSOCKET_RESOURCE_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`API voice ${name} must be a positive integer`);
    }
  }
  return limits;
}
function redactRequestPath(rawUrl: string | undefined): string {
  if (!rawUrl) return '/';
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    return parsed.pathname;
  } catch {
    return rawUrl.split('?')[0] ?? '/';
  }
}

function createVoiceConnection(
  connectionId: string,
  socket: WebSocket,
  maxFrameBytes: number,
  resourceLimits: ApiVoiceWebSocketResourceLimits,
): WebSocketVoiceConnection {
  const messageHandlers = new Set<(data: VoiceWireTransportData) => void>();
  const closeHandlers = new Set<() => void>();
  const nativeClose = socket.close.bind(socket);
  const output = new ApiVoiceSocketOutput({
    get bufferedAmount() { return socket.bufferedAmount; },
    send: (data, options, callback) => socket.send(data, options, callback),
    pong: (data, mask, callback) => socket.pong(data, mask, callback),
    close: (code, reason) => nativeClose(code, reason),
    terminate: () => socket.terminate(),
  }, {
    maxFrameBytes,
    maxBufferedBytes: resourceLimits.maxBufferedBytes,
    maxPendingWrites: resourceLimits.maxPendingWrites,
    outputTimeoutMs: resourceLimits.outputTimeoutMs,
  }, () => {
    log.warn('API voice websocket output pressure; closing connection', { connectionId });
  });
  // ws replies to peer and protocol close frames by calling the instance
  // method. Interpose that path so internal replies share the same projection
  // and five-second terminal deadline as application/shutdown closes.
  socket.close = ((code?: number, reason?: string | Buffer) => {
    output.close(code, reason);
  }) as typeof socket.close;
  const handlePing = (data: Buffer): void => {
    output.pong(data);
  };
  // ws emits errors for transport-level rejection before application parsing.
  socket.on('error', () => {
    output.closed();
    socket.terminate();
  });
  socket.on('ping', handlePing);

  socket.on('message', (raw: RawData, isBinary: boolean) => {
    const data = isBinary
      ? decodeBinaryRawData(raw)
      : decodeTextRawData(raw);
    for (const handler of [...messageHandlers]) {
      handler(data);
    }
  });

  socket.once('close', () => {
    output.closed();
    socket.off('ping', handlePing);
    for (const handler of [...closeHandlers]) {
      handler();
    }
    messageHandlers.clear();
    closeHandlers.clear();
  });

  return {
    id: connectionId,
    send(data: VoiceWireTransportData): void {
      if (socket.readyState !== WebSocket.OPEN) return;
      output.send(data);
    },
    close(code?: number, reason?: string): void {
      if (socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED) return;
      output.close(code, reason);
    },
    onMessage(handler: (data: VoiceWireTransportData) => void): () => void {
      messageHandlers.add(handler);
      return () => {
        messageHandlers.delete(handler);
      };
    },
    onClose(handler: () => void): () => void {
      closeHandlers.add(handler);
      return () => {
        closeHandlers.delete(handler);
      };
    },
  };
}

export function createHookVoiceWebSocketRuntime(
  hooks: VoiceWebSocketRuntimeHooks = {},
  now: () => number = () => Date.now(),
): VoiceWebSocketRuntime {
  const activeSessions = new Map<string, () => void>();

  return {
    attach(connection: WebSocketVoiceConnection, context: VoiceWebSocketRuntimeContext): () => void {
      const openedAtMs = now();
      const session: ApiWebSocketVoiceSession = {
        id: connection.id,
        openedAtMs,
        lastSeenAtMs: openedAtMs,
      };

      fireHook(() => hooks.onSessionOpen?.(session, context));

      let closed = false;
      let removeMessageListener = () => {};
      let removeCloseListener = () => {};

      const closeSession = (reason: VoiceWebSocketCloseReason): void => {
        if (closed) return;
        closed = true;

        removeMessageListener();
        removeCloseListener();
        activeSessions.delete(session.id);
        fireHook(() => hooks.onSessionClose?.(session, reason));
      };

      removeMessageListener = connection.onMessage((data) => {
        session.lastSeenAtMs = now();
        fireHook(() => hooks.onMessage?.(session, data));
      });

      removeCloseListener = connection.onClose(() => {
        closeSession('client_disconnect');
      });

      activeSessions.set(session.id, () => {
        closeSession('shutdown');
      });

      return () => {
        closeSession('shutdown');
      };
    },
    stop(): void {
      for (const closeSession of activeSessions.values()) {
        closeSession();
      }
      activeSessions.clear();
    },
  };
}

export class ApiVoiceWebSocketAdapter {
  private readonly principalResolver: (req: IncomingMessage) => ApiVoicePrincipalResolution;
  private readonly path: string;
  private readonly runtime: VoiceWebSocketRuntime;
  private readonly now: () => number;
  private readonly webSocketServer: WebSocketServer;
  private readonly maxFrameBytes: number;
  private readonly resourceLimits: ApiVoiceWebSocketResourceLimits;
  private readonly activeConnections = new Map<string, ActiveConnection>();
  private readonly pendingUpgrades = new Set<PendingVoiceUpgrade>();
  private readonly connectionCountsByPrincipal = new Map<string, number>();
  private reservedConnections = 0;
  private stopped = false;

  constructor(config: ApiVoiceWebSocketConfig = {}) {
    const apiKey = config.apiKey?.trim() || undefined;
    this.principalResolver = config.principalResolver ?? ((req) => resolveApiServerVoicePrincipal(req, {
      ...(apiKey ? { apiKey } : {}),
      allowInsecureWithoutAuth: false,
      hasAlternatePrincipalSource: false,
      listenerHost: '127.0.0.1',
      trustedBrowserOrigins: new Set(),
    }));
    this.path = config.path ?? DEFAULT_VOICE_WEBSOCKET_PATH;
    this.now = config.now ?? (() => Date.now());
    this.runtime = config.runtime ?? createHookVoiceWebSocketRuntime(config.runtimeHooks, this.now);
    this.resourceLimits = resolveResourceLimits(config.resourceLimits);
    const maxPayload = this.runtime.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    if (!Number.isSafeInteger(maxPayload) || maxPayload < 1) {
      throw new Error('API voice maxFrameBytes must be a positive integer');
    }
    this.maxFrameBytes = maxPayload;
    this.webSocketServer = config.createWebSocketServer
      ? config.createWebSocketServer()
      : new WebSocketServer({ noServer: true, autoPong: false, maxPayload, perMessageDeflate: false });
  }

  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    parsedTarget?: CanonicalApiRequestTarget,
  ): boolean {
    const target = parsedTarget ?? parseCanonicalApiRequestTarget(req);
    if (!target) {
      sendUpgradeRejection(socket, 400);
      return true;
    }
    if (target.path !== this.path) {
      return false;
    }

    const resolution = this.principalResolver(req);
    if (!resolution.ok) {
      sendUpgradeRejection(socket, resolution.status);
      return true;
    }

    if (this.stopped) {
      sendUpgradeRejection(socket, 503);
      return true;
    }

    const releaseAdmission = this.reserveConnection(resolution.principal.id);
    if (!releaseAdmission) {
      sendUpgradeRejection(socket, 503);
      return true;
    }

    let pending!: PendingVoiceUpgrade;
    pending = new PendingVoiceUpgrade(
      socket,
      releaseAdmission,
      this.resourceLimits.outputTimeoutMs,
      () => this.pendingUpgrades.delete(pending),
    );
    this.pendingUpgrades.add(pending);

    try {
      this.webSocketServer.handleUpgrade(req, socket, head, (ws) => {
        if (!pending.transfer()) {
          ws.terminate();
          return;
        }
        this.attachSocket(
          ws,
          req,
          resolution.principal,
          resolution.credentialSource,
          releaseAdmission,
        );
      });
    } catch (error) {
      pending.terminate();
      throw error;
    }

    return true;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;

    const pending = [...this.pendingUpgrades];
    for (const upgrade of pending) upgrade.terminate();
    await Promise.all(pending.map(upgrade => upgrade.done));

    for (const active of this.activeConnections.values()) {
      active.close();
    }
    await Promise.resolve(this.runtime.stop());

    await new Promise<void>((resolve, reject) => {
      this.webSocketServer.close((error) => {
        if (error && error.message !== 'The server is not running') {
          reject(error);
          return;
        }
        resolve();
      });
    });
    this.activeConnections.clear();
  }

  private attachSocket(
    ws: WebSocket,
    req: IncomingMessage,
    principal: Readonly<UnscopedApiAuthPrincipal>,
    credentialSource: ApiVoiceCredentialSource,
    releaseAdmission: () => void,
  ): void {
    const connection = createVoiceConnection(
      `api-voice-${randomUUID()}`,
      ws,
      this.maxFrameBytes,
      this.resourceLimits,
    );
    let detachRuntime: () => void;
    try {
      detachRuntime = this.runtime.attach(connection, { request: req, principal, credentialSource });
    } catch (error) {
      releaseAdmission();
      ws.terminate();
      throw error;
    }

    let finalized = false;
    let detached = false;
    let shutdownRequested = false;
    let removeCloseListener = () => {};

    const detachRuntimeOnce = (): void => {
      if (detached) return;
      detached = true;
      detachRuntime();
    };

    const finalizeConnection = (): void => {
      if (finalized) return;
      finalized = true;

      removeCloseListener();
      this.activeConnections.delete(connection.id);
      detachRuntimeOnce();
      releaseAdmission();
    };

    const requestShutdown = (): void => {
      if (shutdownRequested || finalized) return;
      shutdownRequested = true;
      detachRuntimeOnce();
      connection.close(CLOSE_CODE_SERVER_SHUTDOWN, 'server shutdown');
    };

    removeCloseListener = connection.onClose(() => {
      finalizeConnection();
    });

    this.activeConnections.set(connection.id, {
      close: requestShutdown,
    });

    log.debug('Voice websocket connected', {
      connectionId: connection.id,
      path: redactRequestPath(req.url),
    });
  }

  rejectUnknownUpgrade(socket: Duplex): void {
    sendUpgradeRejection(socket, 404);
  }

  private reserveConnection(principalId: string): (() => void) | null {
    const principalConnections = this.connectionCountsByPrincipal.get(principalId) ?? 0;
    if (
      this.reservedConnections >= this.resourceLimits.maxConnections
      || principalConnections >= this.resourceLimits.maxConnectionsPerPrincipal
    ) {
      return null;
    }

    this.reservedConnections += 1;
    this.connectionCountsByPrincipal.set(principalId, principalConnections + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.reservedConnections -= 1;
      const remaining = (this.connectionCountsByPrincipal.get(principalId) ?? 1) - 1;
      if (remaining > 0) this.connectionCountsByPrincipal.set(principalId, remaining);
      else this.connectionCountsByPrincipal.delete(principalId);
    };
  }
}
