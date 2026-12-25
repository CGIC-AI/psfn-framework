import { readFileSync } from 'node:fs';
import {
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type RequestOptions as HttpRequestOptions,
} from 'node:http';
import {
  request as httpsRequest,
  type RequestOptions as HttpsRequestOptions,
} from 'node:https';
import { createConnection } from 'node:net';
import type { ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { ConnectionOptions } from 'node:tls';
import { WebSocket, WebSocketServer, type ClientOptions } from 'ws';
import { createComponentLogger } from '../../shared/logger.js';
import { sendText } from '../../channels/backplane/http/primitives.js';
import { parseFleetModelUsageInternalRequestTarget } from '../../shared/telemetry/fleet-model-usage-request.js';
import { gardenRouteHopTimeoutMs } from '../../boundary/fleet-auth/garden-route-capabilities.js';
import {
  createSpiffeCheckServerIdentity,
  requireMtlsPeerFileConfig,
} from '../../shared/net/mtls.js';
import {
  BoundedWebSocketOutput,
  normalizeWebSocketCloseCode,
  WEBSOCKET_OUTPUT_LIMITS,
} from '../../shared/net/bounded-websocket-output.js';
import type {
  GardenAdminTransportClientEndpoint,
  GardenAdminTransportNetworkClientEndpoint,
  GardenAdminTransportSocketEndpoint,
} from './transport-paths.js';

const log = createComponentLogger('GardenAdminTransportProxy');
const HEALTH_PROBE_TIMEOUT_MS = 1_500;
export const HEALTH_PROBE_PATH = '/api/admin/__transport_probe__';
export const FLEET_MODEL_USAGE_INTERNAL_HEADER = 'x-psfn-fleet-model-usage-query';
export const FLEET_MODEL_USAGE_PARENT_COMPANION_HEADER =
  'x-psfn-fleet-model-usage-parent-companion';
export const FLEET_MODEL_USAGE_PARENT_TARGET_HEADER = 'x-psfn-fleet-model-usage-parent-target';
const INTERNAL_RESPONSE_BOUNDS = Object.freeze({ jsonBytes: 16 * 1_024 * 1_024 });

export function isFleetModelUsageInternalRequestTarget(requestTarget: string): boolean {
  return parseFleetModelUsageInternalRequestTarget(requestTarget) !== null;
}

export interface GardenAdminTransportHealth {
  mode: GardenAdminTransportClientEndpoint['mode'];
  reachable: boolean;
  status: 'ok' | 'degraded';
  httpStatus?: number;
  error?: string;
}

interface TransportProbePayload {
  status?: unknown;
  error?: unknown;
}

interface ProxyTimeoutRef {
  value: boolean;
}

interface TlsRequestOptions {
  ca: Buffer;
  cert: Buffer;
  key: Buffer;
  rejectUnauthorized: true;
  checkServerIdentity: NonNullable<ConnectionOptions['checkServerIdentity']>;
}

type WebSocketTlsRequestOptions = Omit<TlsRequestOptions, 'checkServerIdentity'> & {
  checkServerIdentity: NonNullable<ClientOptions['checkServerIdentity']>;
};

const PSFN_ADMIN_SESSION_COOKIE = 'psfn_token';
const FLEET_FORWARD_HEADER_ALLOWLIST = Object.freeze(new Set([
  'accept',
  'accept-encoding',
  'content-length',
  'content-type',
  'if-match',
  'if-none-match',
  'x-request-id',
]));

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Removes standalone operator authority cookies from a Cookie
 * header while preserving every other cookie (e.g. `psfn_garden_session`).
 * Returns undefined when nothing survives.
 */
function stripAdminSessionCookie(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader) return undefined;
  const kept = cookieHeader
    .split(';')
    .map(part => part.trim())
    .filter((part) => {
      if (!part) return false;
      const eq = part.indexOf('=');
      const name = eq < 0 ? part : part.slice(0, eq);
      return name !== PSFN_ADMIN_SESSION_COOKIE && name !== '__Host-psfn_session' && name !== '__Host-psfn_csrf';
    });
  return kept.length > 0 ? kept.join('; ') : undefined;
}

function buildProxyHeaders(
  headers: IncomingHttpHeaders,
  trustedAuthorityHeaders?: Readonly<Record<string, string>>,
): IncomingHttpHeaders {
  const forwardedHeaders: IncomingHttpHeaders = trustedAuthorityHeaders
    ? Object.fromEntries(Object.entries(headers).filter(([name]) => (
        FLEET_FORWARD_HEADER_ALLOWLIST.has(name.toLowerCase())
      )))
    : { ...headers };
  delete forwardedHeaders.connection;
  delete forwardedHeaders.upgrade;
  delete forwardedHeaders['proxy-connection'];

  // The operator ADMIN_TOKEN authenticates the browser↔operator boundary only.
  // The agent authenticates transport peers via mTLS/SPIFFE and never needs the
  // ADMIN_TOKEN, so it must not travel onward into the less-trusted agent
  // process where it could be captured or replayed (x5rt.10). Strip the bearer
  // credential and the `psfn_token` session cookie; other cookies are kept.
  delete forwardedHeaders.authorization;
  delete forwardedHeaders['x-csrf-token'];
  if (!trustedAuthorityHeaders) {
    const strippedCookie = stripAdminSessionCookie(firstHeader(headers.cookie));
    if (strippedCookie === undefined) {
      delete forwardedHeaders.cookie;
    } else {
      forwardedHeaders.cookie = strippedCookie;
    }
  }

  const forwardedHost = trustedAuthorityHeaders
    ? 'localhost'
    : firstHeader(headers['x-forwarded-host']) ?? firstHeader(headers.host);
  if (forwardedHost) {
    forwardedHeaders['x-forwarded-host'] = forwardedHost;
  }

  const forwardedProto = trustedAuthorityHeaders
    ? 'http'
    : firstHeader(headers['x-forwarded-proto']) ?? 'http';
  forwardedHeaders['x-forwarded-proto'] = forwardedProto;
  forwardedHeaders.host = forwardedHost ?? 'localhost';
  for (const [name, value] of Object.entries(trustedAuthorityHeaders ?? {})) {
    forwardedHeaders[name] = value;
  }
  return forwardedHeaders;
}

function buildWebSocketHeaders(
  headers: IncomingHttpHeaders,
  trustedAuthorityHeaders?: Readonly<Record<string, string>>,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(buildProxyHeaders(headers, trustedAuthorityHeaders))) {
    const firstValue = firstHeader(value);
    if (firstValue !== undefined) {
      normalized[key] = firstValue;
    }
  }
  return normalized;
}

function buildProxyResponseHeaders(headers: IncomingHttpHeaders, res: ServerResponse): IncomingHttpHeaders {
  if (!res.hasHeader('Content-Security-Policy')) return headers;
  const forwarded = { ...headers };
  // The less-trusted agent cannot weaken the operator browser boundary.
  for (const name of ['content-security-policy', 'x-frame-options', 'x-content-type-options',
    'referrer-policy', 'strict-transport-security', 'cache-control']) delete forwarded[name];
  const cookies = forwarded['set-cookie']?.filter(value => {
    const name = value.split('=', 1)[0]?.trim();
    return name !== 'psfn_token' && name !== '__Host-psfn_session' && name !== '__Host-psfn_csrf';
  });
  if (cookies?.length) {
    const existing = res.getHeader('Set-Cookie');
    const previous = Array.isArray(existing) ? existing : (existing ? [String(existing)] : []);
    forwarded['set-cookie'] = [...previous, ...cookies];
  }
  else delete forwarded['set-cookie'];
  return forwarded;
}

function toWebSocketTlsOptions(tlsOptions: TlsRequestOptions): WebSocketTlsRequestOptions {
  return tlsOptions as unknown as WebSocketTlsRequestOptions;
}

function asSocketEndpoint(
  endpoint: GardenAdminTransportClientEndpoint,
): GardenAdminTransportSocketEndpoint {
  if (endpoint.mode !== 'socket') {
    throw new Error('Garden admin transport endpoint is not socket-backed');
  }
  return endpoint;
}

function parseTransportProbePayload(body: string): { status?: string; error?: string } | null {
  if (!body.trim()) return null;

  try {
    const payload = JSON.parse(body) as TransportProbePayload;
    return {
      status: typeof payload.status === 'string' ? payload.status : undefined,
      error: typeof payload.error === 'string' ? payload.error : undefined,
    };
  } catch {
    return null;
  }
}

function normalizeRequestPath(path: string): string {
  return path.startsWith('/') ? path : `/${path}`;
}

function buildNetworkUrl(endpointUrl: URL, requestPath: string): URL {
  const url = new URL(endpointUrl.toString());
  const parsedPath = new URL(normalizeRequestPath(requestPath), 'http://localhost');
  url.pathname = parsedPath.pathname;
  url.search = parsedPath.search;
  url.hash = '';
  return url;
}

function buildNetworkRequestOptions(
  endpoint: GardenAdminTransportNetworkClientEndpoint,
  requestPath: string,
  method: string | undefined,
  headers: IncomingHttpHeaders | undefined,
  tlsOptions: TlsRequestOptions | undefined,
): HttpRequestOptions | HttpsRequestOptions {
  const url = buildNetworkUrl(endpoint.httpUrl, requestPath);
  return {
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port,
    path: `${url.pathname}${url.search}`,
    method,
    headers,
    ...(url.protocol === 'https:' ? tlsOptions : {}),
  };
}

function buildTlsRequestOptions(
  endpoint: GardenAdminTransportClientEndpoint,
): TlsRequestOptions | undefined {
  if (endpoint.mode !== 'network') {
    return undefined;
  }
  const peerAuthMode: string = endpoint.peerAuthMode;
  if (
    peerAuthMode !== 'mtls-spiffe'
    || endpoint.httpUrl.protocol !== 'https:'
    || endpoint.wsUrl.protocol !== 'wss:'
  ) {
    throw new Error('Garden admin network transport requires HTTPS/WSS mTLS with SPIFFE peer authorization');
  }

  const tlsConfig = requireMtlsPeerFileConfig(endpoint.tls, 'Garden admin transport client TLS');
  return {
    ca: readFileSync(tlsConfig.caPath),
    cert: readFileSync(tlsConfig.certPath),
    key: readFileSync(tlsConfig.keyPath),
    rejectUnauthorized: true,
    checkServerIdentity: createSpiffeCheckServerIdentity(tlsConfig.expectedPeerSpiffeUri),
  };
}

export class GardenAdminTransportProxy {
  private readonly webSocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: WEBSOCKET_OUTPUT_LIMITS.maxPayloadBytes,
    perMessageDeflate: false,
    autoPong: false,
  });
  private readonly tlsRequestOptions: TlsRequestOptions | undefined;
  private readonly activeBridges = new Set<() => void>();
  private readonly pendingBridges = new Set<() => void>();
  private stopped = false;
  private webSocketServerClosed = false;
  private closeComplete = false;
  private closeCallbacks: Array<() => void> = [];

  constructor(private readonly endpoint: GardenAdminTransportClientEndpoint) {
    this.tlsRequestOptions = buildTlsRequestOptions(endpoint);
  }

  close(callback: () => void): void {
    if (this.closeComplete) {
      queueMicrotask(callback);
      return;
    }
    this.closeCallbacks.push(callback);
    if (this.stopped) return;
    this.stopped = true;
    for (const close of [...this.pendingBridges]) close();
    for (const close of this.activeBridges) close();
    this.webSocketServer.close(() => {
      this.webSocketServerClosed = true;
      this.completeCloseIfDrained();
    });
  }

  private completeCloseIfDrained(): void {
    if (!this.stopped || !this.webSocketServerClosed || this.closeComplete
      || this.pendingBridges.size > 0 || this.activeBridges.size > 0) return;
    this.closeComplete = true;
    const callbacks = this.closeCallbacks.splice(0);
    for (const callback of callbacks) callback();
  }

  probeHealth(): Promise<GardenAdminTransportHealth> {
    return new Promise((resolve) => {
      let timedOut = false;
      const proxyRequest = this.createRequest(
        HEALTH_PROBE_PATH,
        'GET',
        undefined,
        (proxyResponse) => {
          let body = '';
          proxyResponse.setEncoding('utf8');
          proxyResponse.on('data', (chunk: string) => {
            body += chunk;
            if (body.length > 4096) {
              proxyRequest.destroy(new Error('Transport health probe response exceeded 4096 bytes'));
            }
          });
          proxyResponse.on('end', () => {
            const httpStatus = proxyResponse.statusCode ?? 502;
            const payload = parseTransportProbePayload(body);
            if (httpStatus < 200 || httpStatus >= 300) {
              resolve({
                mode: this.endpoint.mode,
                reachable: true,
                status: 'degraded',
                httpStatus,
                error: payload?.error ?? payload?.status ?? `Transport health probe returned HTTP ${httpStatus}`,
              });
              return;
            }

            if (payload?.status !== 'ok') {
              resolve({
                mode: this.endpoint.mode,
                reachable: true,
                status: 'degraded',
                httpStatus,
                error: payload?.error ?? payload?.status ?? 'Transport health probe did not report ok',
              });
              return;
            }

            resolve({
              mode: this.endpoint.mode,
              reachable: true,
              status: 'ok',
              httpStatus,
            });
          });
          proxyResponse.on('error', (error) => {
            resolve({
              mode: this.endpoint.mode,
              reachable: true,
              status: 'degraded',
              httpStatus: proxyResponse.statusCode,
              error: String(error),
            });
          });
        },
      );

      proxyRequest.setTimeout(HEALTH_PROBE_TIMEOUT_MS, () => {
        timedOut = true;
        proxyRequest.destroy(new Error(`Timed out after ${HEALTH_PROBE_TIMEOUT_MS}ms`));
      });

      proxyRequest.on('error', (error) => {
        resolve({
          mode: this.endpoint.mode,
          reachable: false,
          status: 'degraded',
          error: timedOut
            ? `Transport health probe timed out after ${HEALTH_PROBE_TIMEOUT_MS}ms`
            : String(error),
        });
      });

      proxyRequest.end();
    });
  }

  /**
   * Bounded request/response read for operator-owned fleet fan-out. The caller
   * supplies the transport-internal marker; browser proxy paths cannot add it.
   */
  requestJson(
    requestPath: string,
    headers: IncomingHttpHeaders,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error: Error | null, value?: unknown): void => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve(value);
      };
      const request = this.createRequest(requestPath, 'GET', headers, (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('data', (chunk: Buffer | string) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buffer.byteLength;
          if (bytes > INTERNAL_RESPONSE_BOUNDS.jsonBytes) {
            response.destroy(new Error('Fleet model-usage response exceeded the size limit'));
            return;
          }
          chunks.push(buffer);
        });
        response.on('error', error => finish(error));
        response.on('end', () => {
          const status = response.statusCode ?? 502;
          if (status < 200 || status >= 300) {
            finish(new Error(`Fleet model-usage transport returned HTTP ${status}`));
            return;
          }
          try {
            finish(null, JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown);
          } catch {
            finish(new Error('Fleet model-usage transport returned invalid JSON'));
          }
        });
      });
      request.setTimeout(this.endpoint.timeoutMs, () => {
        request.destroy(new Error(`Fleet model-usage transport timed out after ${this.endpoint.timeoutMs}ms`));
      });
      request.on('error', error => finish(error));
      request.end();
    });
  }

  proxyApiRequest(req: IncomingMessage, res: ServerResponse): void {
    const requestPath = req.url ?? '/';
    const proxyRequest = this.createRequest(
      requestPath,
      req.method,
      buildProxyHeaders(req.headers),
      (proxyResponse) => {
        res.writeHead(proxyResponse.statusCode ?? 502, buildProxyResponseHeaders(proxyResponse.headers, res));
        proxyResponse.pipe(res);
        proxyResponse.on('error', (error) => {
          log.warn('Garden admin proxy response stream failed', {
            path: requestPath,
            error: String(error),
          });
          if (!res.destroyed) {
            res.destroy(error);
          }
        });
      },
    );
    this.attachProxyStreamHandlers(proxyRequest, req, res, requestPath);

    req.pipe(proxyRequest);
  }

  /**
   * Proxies an admin API request whose body has already been read into a
   * buffer. Used by the operator surface when it must inspect the confirmation
   * payload before deciding whether to resolve it against the gateway or fall
   * back to agent-local resolution (x5rt.10). Credential headers are stripped by
   * {@link buildProxyHeaders} exactly as in {@link proxyApiRequest}.
   */
  proxyBufferedApiRequest(
    req: IncomingMessage,
    res: ServerResponse,
    body: Buffer,
    trustedAuthorityHeaders?: Readonly<Record<string, string>>,
    requestPath = req.url ?? '/',
    unavailableStatus: 502 | 503 = 502,
  ): void {
    const headers = buildProxyHeaders(req.headers, trustedAuthorityHeaders);
    delete headers['transfer-encoding'];
    headers['content-length'] = String(body.byteLength);
    const proxyRequest = this.createRequest(
      requestPath,
      req.method,
      headers,
      (proxyResponse) => {
        res.writeHead(proxyResponse.statusCode ?? 502, buildProxyResponseHeaders(proxyResponse.headers, res));
        proxyResponse.pipe(res);
        proxyResponse.on('error', (error) => {
          log.warn('Garden admin proxy response stream failed', {
            path: requestPath,
            error: String(error),
          });
          if (!res.destroyed) {
            res.destroy(error);
          }
        });
      },
    );
    this.attachProxyStreamHandlers(proxyRequest, req, res, requestPath, unavailableStatus);

    proxyRequest.end(body);
  }

  handleTelemetryUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    trustedAuthorityHeaders?: Readonly<Record<string, string>>,
    expiresAtSeconds?: number,
    requestPath = '/api/admin/events',
  ): void {
    if (this.stopped
      || this.activeBridges.size + this.pendingBridges.size >= WEBSOCKET_OUTPUT_LIMITS.maxConnections) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    let upstreamSocket: WebSocket;
    try {
      upstreamSocket = new WebSocket(
        this.resolveTelemetryWebSocketUrl(requestPath),
        this.buildTelemetryWebSocketOptions(req, trustedAuthorityHeaders),
      );
    } catch {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    let pending = true;
    let failureInitiated = false;
    let downstreamTerminal = socket.destroyed;
    let upstreamTerminal = upstreamSocket.readyState === WebSocket.CLOSED;
    let timeout: NodeJS.Timeout | undefined;
    let closePending!: () => void;
    const releasePending = (): void => {
      if (!pending) return;
      pending = false;
      if (timeout) clearTimeout(timeout);
      this.pendingBridges.delete(closePending);
      this.completeCloseIfDrained();
    };
    const releaseFailedIfTerminal = (): void => {
      if (failureInitiated && downstreamTerminal && upstreamTerminal) releasePending();
    };
    const failPending = (status?: 400 | 502 | 503): boolean => {
      if (!pending) return false;
      if (failureInitiated) {
        releaseFailedIfTerminal();
        return false;
      }
      failureInitiated = true;
      if (timeout) clearTimeout(timeout);
      if (!socket.destroyed) {
        if (status !== undefined) {
          const label = status === 400 ? 'Bad Request'
            : status === 502 ? 'Bad Gateway'
              : 'Service Unavailable';
          try {
            socket.write(`HTTP/1.1 ${status} ${label}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
          } catch {
            // Teardown below remains authoritative when a broken peer cannot receive the status.
          }
        }
        try { socket.destroy(); }
        catch { downstreamTerminal = true; }
      }
      if (upstreamSocket.readyState !== WebSocket.CLOSED) {
        try { upstreamSocket.terminate(); }
        catch { upstreamTerminal = true; }
      }
      upstreamTerminal ||= upstreamSocket.readyState === WebSocket.CLOSED;
      releaseFailedIfTerminal();
      return true;
    };
    closePending = (): void => {
      failPending(503);
    };
    this.pendingBridges.add(closePending);
    timeout = setTimeout(() => {
      failPending(502);
    }, this.endpoint.timeoutMs);
    timeout.unref();

    socket.once('error', () => {
      failPending();
    });
    socket.once('close', () => {
      downstreamTerminal = true;
      failPending();
      releaseFailedIfTerminal();
    });
    socket.once('end', () => {
      failPending();
    });

    upstreamSocket.once('open', () => {
      if (!pending) {
        upstreamSocket.terminate();
        return;
      }
      const promotion = { complete: false };
      try {
        this.webSocketServer.handleUpgrade(req, socket, head, (clientSocket) => {
          if (!pending || this.stopped
            || this.activeBridges.size >= WEBSOCKET_OUTPUT_LIMITS.maxConnections) {
            clientSocket.terminate();
            failPending();
            return;
          }
          try {
            this.attachTelemetryBridge(clientSocket, upstreamSocket, expiresAtSeconds);
            promotion.complete = true;
            releasePending();
          } catch {
            clientSocket.terminate();
            failPending();
          }
        });
      } catch {
        failPending(400);
        return;
      }
      if (!promotion.complete) failPending(400);
    });
    upstreamSocket.once('error', (error) => {
      if (failPending(502)) {
        log.warn('Garden telemetry upstream websocket failed before upgrade', { reason: String(error) });
      }
    });
    upstreamSocket.once('unexpected-response', (_request, response) => {
      response.resume();
      const reason = `Unexpected upstream websocket response: ${response.statusCode ?? 0}`;
      if (failPending(502)) {
        log.warn('Garden telemetry upstream websocket failed before upgrade', { reason });
      }
    });
    upstreamSocket.once('close', (code, reason) => {
      upstreamTerminal = true;
      const detail = `Upstream websocket closed before upgrade: ${code} ${reason.toString()}`;
      if (failPending(502)) {
        log.warn('Garden telemetry upstream websocket failed before upgrade', { reason: detail });
      }
      releaseFailedIfTerminal();
    });
  }

  private attachProxyStreamHandlers(
    proxyRequest: ClientRequest,
    req: IncomingMessage,
    res: ServerResponse,
    requestPath: string,
    unavailableStatus: 502 | 503 = 502,
  ): ProxyTimeoutRef {
    const timedOut: ProxyTimeoutRef = { value: false };
    const timeoutMs = gardenRouteHopTimeoutMs(req.method, requestPath, this.endpoint.timeoutMs);
    proxyRequest.setTimeout(timeoutMs, () => {
      timedOut.value = true;
      proxyRequest.destroy(new Error(`Timed out after ${timeoutMs}ms`));
    });
    proxyRequest.on('error', (error) => {
      log.warn('Garden admin proxy request failed', {
        path: requestPath,
        error: String(error),
      });
      if (res.writableEnded || res.destroyed) return;
      if (res.headersSent) {
        res.destroy(error);
        return;
      }
      const statusLabel = unavailableStatus === 503 ? 'Service Unavailable' : 'Bad Gateway';
      sendText(
        res,
        unavailableStatus,
        timedOut.value
          ? `${statusLabel}: admin transport timed out`
          : `${statusLabel}: admin transport unavailable`,
      );
    });
    req.on('aborted', () => {
      proxyRequest.destroy(new Error('Client request aborted'));
    });
    return timedOut;
  }

  private createRequest(
    requestPath: string,
    method: string | undefined,
    headers: IncomingHttpHeaders | undefined,
    callback: (res: IncomingMessage) => void,
  ): ClientRequest {
    if (this.endpoint.mode === 'socket') {
      return httpRequest({
        socketPath: this.endpoint.socketPath,
        path: normalizeRequestPath(requestPath),
        method,
        headers,
      }, callback);
    }

    const options = buildNetworkRequestOptions(
      this.endpoint,
      requestPath,
      method,
      headers,
      this.tlsRequestOptions,
    );
    return this.endpoint.httpUrl.protocol === 'https:'
      ? httpsRequest(options, callback)
      : httpRequest(options, callback);
  }

  private resolveTelemetryWebSocketUrl(requestPath: string): string {
    if (this.endpoint.mode === 'socket') {
      return `ws://localhost${normalizeRequestPath(requestPath)}`;
    }
    return buildNetworkUrl(this.endpoint.wsUrl, requestPath).toString();
  }

  private buildTelemetryWebSocketOptions(
    req: IncomingMessage,
    trustedAuthorityHeaders?: Readonly<Record<string, string>>,
  ): ClientOptions {
    const options: ClientOptions = {
      headers: buildWebSocketHeaders(req.headers, trustedAuthorityHeaders),
      handshakeTimeout: this.endpoint.timeoutMs,
      maxPayload: WEBSOCKET_OUTPUT_LIMITS.maxPayloadBytes,
      perMessageDeflate: false,
      autoPong: false,
    };

    if (this.endpoint.mode === 'socket') {
      const socketEndpoint = asSocketEndpoint(this.endpoint);
      return {
        ...options,
        createConnection: () => createConnection(socketEndpoint.socketPath),
      };
    }

    return {
      ...options,
      ...(this.endpoint.wsUrl.protocol === 'wss:' && this.tlsRequestOptions
        ? toWebSocketTlsOptions(this.tlsRequestOptions)
        : {}),
    };
  }

  private attachTelemetryBridge(
    clientSocket: WebSocket,
    upstreamSocket: WebSocket,
    expiresAtSeconds?: number,
  ): void {
    let closed = false;
    let clientTerminal = false;
    let upstreamTerminal = false;
    let expiryTimer: NodeJS.Timeout | undefined;
    let clientOutput!: BoundedWebSocketOutput;
    let upstreamOutput!: BoundedWebSocketOutput;
    const close = (code = 1_000, reason = 'bridge_closed'): void => {
      if (closed) return;
      closed = true;
      if (expiryTimer) clearTimeout(expiryTimer);
      const safeCode = normalizeWebSocketCloseCode(code);
      clientOutput.close(safeCode, reason);
      upstreamOutput.close(safeCode, reason);
    };
    const releaseIfTerminal = (): void => {
      if (!clientTerminal || !upstreamTerminal) return;
      this.activeBridges.delete(close);
      this.completeCloseIfDrained();
    };
    clientOutput = new BoundedWebSocketOutput(clientSocket, WEBSOCKET_OUTPUT_LIMITS, () => {
      close(1_011, 'client_output_failed');
    });
    upstreamOutput = new BoundedWebSocketOutput(upstreamSocket, WEBSOCKET_OUTPUT_LIMITS, () => {
      close(1_011, 'upstream_output_failed');
    });
    this.activeBridges.add(close);
    clientSocket.on('ping', data => clientOutput.pong(data));
    upstreamSocket.on('ping', data => upstreamOutput.pong(data));

    clientSocket.on('message', (data, isBinary) => {
      if (upstreamSocket.readyState !== WebSocket.OPEN) return;
      upstreamOutput.send(data, { binary: isBinary });
    });
    upstreamSocket.on('message', (data, isBinary) => {
      if (clientSocket.readyState !== WebSocket.OPEN) return;
      clientOutput.send(data, { binary: isBinary });
    });

    clientSocket.on('close', () => {
      clientTerminal = true;
      clientOutput.closed();
      close(1_000, 'client_closed');
      releaseIfTerminal();
    });
    upstreamSocket.on('close', (code, reason) => {
      upstreamTerminal = true;
      upstreamOutput.closed();
      const normalizedReason = reason.toString() || 'upstream_closed';
      close(code, normalizedReason);
      releaseIfTerminal();
    });

    clientSocket.on('error', (error) => {
      log.warn('Garden telemetry client websocket failed', {
        error: String(error),
      });
      close(1_011, 'client_error');
    });
    upstreamSocket.on('error', (error) => {
      log.warn('Garden telemetry upstream websocket failed', {
        error: String(error),
      });
      close(1_011, 'upstream_error');
    });

    if (expiresAtSeconds !== undefined) {
      expiryTimer = setTimeout(() => {
        close(1_008, 'fleet_capability_expired');
      }, Math.max(0, (expiresAtSeconds * 1_000) - Date.now()));
      expiryTimer.unref();
    }
  }
}
