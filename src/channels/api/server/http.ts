import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { readFileSync } from 'node:fs';
import type { Duplex } from 'node:stream';
import { sendJson } from '../../backplane/http/primitives.js';
import {
  corsAllowlistIsEmpty,
  evaluateCorsPolicy,
  type CorsAllowedOrigins,
} from '../http-policy.js';
import { buildApiErrorEnvelope } from '../response-format.js';

export const MAX_BODY_SIZE = 1_048_576; // 1MB
export const SATELLITE_HUB_BODY_SIZE = MAX_BODY_SIZE * 2;
export const DEFAULT_CHAT_REQUEST_TIMEOUT_MS = 90_000;
export const DEFAULT_SCHEDULER_HEALTHCHECK_STALE_AFTER_MS = 65 * 60_000;

export interface ApiServerLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface ApiHttpServerHandlers {
  handleRequest(req: IncomingMessage, res: ServerResponse, target: CanonicalApiRequestTarget): void;
  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    target: CanonicalApiRequestTarget,
  ): void;
  /** Privacy-safe diagnostic hook for a contained request-local HTTP failure. */
  handleRequestFailure?(): void;
  /** Privacy-safe diagnostic hook for a contained request-local upgrade failure. */
  handleUpgradeFailure?(): void;
}

export interface CanonicalApiRequestTarget {
  readonly url: URL;
  readonly path: string;
  readonly form: 'origin' | 'absolute';
}

export type ApiHttpServer = Server | HttpsServer;

/**
 * Optional direct-TLS termination for the API listener. When configured, the
 * server requests (but does not require) a client certificate so satellite
 * mTLS bindings can be verified against the REAL peer certificate.
 * `rejectUnauthorized` stays false because non-satellite API clients present
 * no client certificate; identity is enforced by fail-closed binding
 * matching: fingerprint/SPKI pins are self-authenticating, and subject/SAN
 * attributes are only honored when the chain validates against `caPath`.
 */
export interface ApiHttpServerTlsConfig {
  certPath: string;
  keyPath: string;
  caPath?: string;
}

export interface ListenApiHttpServerOptions {
  server: ApiHttpServer;
  host: string;
  port: number;
  apiKey?: string;
  /** See `ApiServerAuthConfig.hasAlternatePrincipalSource`. */
  hasAlternatePrincipalSource?: boolean;
  corsAllowedOrigins: CorsAllowedOrigins;
  logger: ApiServerLogger;
}

function hasOnlyCanonicalTargetCharacters(value: string, allowPercentEncoding: boolean): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code >= 0x7f) return false;
    if (value[index] !== '%') continue;
    if (!allowPercentEncoding || !/^[0-9a-f]{2}$/iu.test(value.slice(index + 1, index + 3))) {
      return false;
    }
    index += 2;
  }
  return true;
}

function queryIsCanonical(query: string): boolean {
  if (!hasOnlyCanonicalTargetCharacters(query, true)) return false;
  try {
    return !/[\u0000-\u001f\u007f]/u.test(decodeURIComponent(query));
  } catch {
    return false;
  }
}

const PATH_ENCODING_FORBIDDEN_ASCII = /^[0-9A-Za-z\-._~/\\%\u0000-\u001f\u007f]$/u;

function pathIsCanonical(path: string): boolean {
  if (!path.startsWith('/')
    || path.includes('//')
    || path.includes('#')
    || path.includes('\\')
    || path.split('/').some(segment => segment === '.' || segment === '..')) {
    return false;
  }
  if (!hasOnlyCanonicalTargetCharacters(path, true)) return false;
  // Clients must percent-encode reserved bytes inside a segment (Garden session
  // ids carry ':'), so encoding is admitted only where it is the single
  // spelling: uppercase hex, never for an unreserved character, a separator,
  // a backslash, '%' itself or a control byte, and only as valid UTF-8.
  // Encoded letters, digits, dots and slashes therefore cannot disguise a route
  // prefix, and refusing %25 rules out a second decode reaching '/' later.
  for (const match of path.matchAll(/%(..)/gu)) {
    const hex = match[1]!;
    if (hex !== hex.toUpperCase()) return false;
    const byte = Number.parseInt(hex, 16);
    if (byte < 0x80 && PATH_ENCODING_FORBIDDEN_ASCII.test(String.fromCharCode(byte))) return false;
  }
  try {
    decodeURIComponent(path);
    return true;
  } catch {
    return false;
  }
}

function singleCanonicalHost(req: IncomingMessage): string | null {
  const hosts: string[] = [];
  for (let index = 0; index < req.rawHeaders.length; index += 2) {
    if (req.rawHeaders[index]?.toLowerCase() !== 'host') continue;
    const value = req.rawHeaders[index + 1];
    if (value !== undefined) hosts.push(value);
  }
  if (hosts.length !== 1) return null;
  const host = hosts[0]!;
  if (!host
    || !hasOnlyCanonicalTargetCharacters(host, false)
    || host.includes('/')
    || host.includes('?')
    || host.includes('#')
    || host.includes('@')
    || host.includes('\\')) {
    return null;
  }
  try {
    const parsed = new URL(`http://${host}`);
    const normalizedHost = host.toLowerCase();
    return parsed.hostname
      && !parsed.hostname.endsWith('.')
      && !parsed.username
      && !parsed.password
      && parsed.host === normalizedHost
      ? parsed.host
      : null;
  } catch {
    return null;
  }
}

/**
 * Non-throwing API listener parser for strict HTTP origin- and absolute-form
 * targets. It validates Host before any route, auth or resource owner runs.
 */
export function parseCanonicalApiRequestTarget(req: IncomingMessage): CanonicalApiRequestTarget | null {
  const rawTarget = req.url;
  const canonicalHost = singleCanonicalHost(req);
  if (!rawTarget || !canonicalHost || rawTarget.includes('#') || rawTarget.includes('\\')) return null;

  if (rawTarget.startsWith('/')) {
    const queryIndex = rawTarget.indexOf('?');
    const path = queryIndex === -1 ? rawTarget : rawTarget.slice(0, queryIndex);
    const query = queryIndex === -1 ? '' : rawTarget.slice(queryIndex + 1);
    if (!pathIsCanonical(path) || !queryIsCanonical(query)) return null;
    try {
      return {
        url: new URL(rawTarget, `http://${canonicalHost}`),
        path,
        form: 'origin',
      };
    } catch {
      return null;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(rawTarget);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.host !== canonicalHost
    || parsed.username
    || parsed.password
    || parsed.hash
    || parsed.href !== rawTarget
    || !pathIsCanonical(parsed.pathname)
    || !queryIsCanonical(parsed.search.slice(1))) {
    return null;
  }
  return {
    url: parsed,
    path: parsed.pathname,
    form: 'absolute',
  };
}

function sendContentFreeBadRequest(response: ServerResponse): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.statusCode = 400;
  response.setHeader('Connection', 'close');
  response.setHeader('Content-Length', '0');
  response.end();
}

function rejectUpgradeBadRequest(socket: Duplex): void {
  if (socket.destroyed) return;
  socket.write(
    'HTTP/1.1 400 Bad Request\r\n'
    + 'Connection: close\r\n'
    + 'Content-Length: 0\r\n\r\n',
  );
  socket.destroy();
}

export function createApiHttpServer(
  handlers: ApiHttpServerHandlers,
  tls?: ApiHttpServerTlsConfig,
): ApiHttpServer {
  const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    const target = parseCanonicalApiRequestTarget(req);
    if (!target) {
      sendContentFreeBadRequest(res);
      return;
    }
    try {
      handlers.handleRequest(req, res, target);
    } catch {
      handlers.handleRequestFailure?.();
      sendContentFreeBadRequest(res);
    }
  };
  const server = tls
    ? createHttpsServer(
      {
        cert: readFileSync(tls.certPath),
        key: readFileSync(tls.keyPath),
        ...(tls.caPath ? { ca: readFileSync(tls.caPath) } : {}),
        requestCert: true,
        rejectUnauthorized: false,
        minVersion: 'TLSv1.2',
      },
      handleRequest,
    )
    : createServer(handleRequest);
  server.on('upgrade', (req, socket, head) => {
    // Node hands an upgraded socket over without its own error listener, and an
    // admission may have to wait for a lookup. A caller that resets the
    // connection meanwhile would end the process.
    socket.on('error', () => socket.destroy());
    const target = parseCanonicalApiRequestTarget(req);
    if (!target) {
      rejectUpgradeBadRequest(socket);
      return;
    }
    try {
      handlers.handleUpgrade(req, socket, head, target);
    } catch {
      handlers.handleUpgradeFailure?.();
      rejectUpgradeBadRequest(socket);
    }
  });
  return server;
}

/**
 * Parse API TLS listener config from env. Partial configuration is a startup
 * error: cert and key must be configured together, and a client CA without a
 * cert/key pair is meaningless.
 */
export function resolveApiHttpServerTlsConfig(env: NodeJS.ProcessEnv): ApiHttpServerTlsConfig | undefined {
  const certPath = env.API_TLS_CERT_PATH?.trim() || undefined;
  const keyPath = env.API_TLS_KEY_PATH?.trim() || undefined;
  const caPath = env.API_TLS_CLIENT_CA_PATH?.trim() || undefined;
  if (!certPath && !keyPath) {
    if (caPath) {
      throw new Error('API_TLS_CLIENT_CA_PATH requires API_TLS_CERT_PATH and API_TLS_KEY_PATH');
    }
    return undefined;
  }
  if (!certPath || !keyPath) {
    throw new Error('API_TLS_CERT_PATH and API_TLS_KEY_PATH must be configured together');
  }
  return {
    certPath,
    keyPath,
    ...(caPath ? { caPath } : {}),
  };
}

export function parseChatRequestTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_CHAT_REQUEST_TIMEOUT_MS;
  if (!Number.isFinite(value) || value <= 0) {
    return DEFAULT_CHAT_REQUEST_TIMEOUT_MS;
  }
  return Math.floor(value);
}

export function parseSchedulerHealthcheckStaleAfterMs(value: number | undefined): number {
  if (value !== undefined && Number.isFinite(value) && value >= 1_000) {
    return Math.floor(value);
  }

  const envValue = process.env.API_HEALTH_SCHEDULER_HEALTHCHECK_STALE_AFTER_MS;
  if (envValue) {
    const parsed = Number.parseInt(envValue, 10);
    if (Number.isFinite(parsed) && parsed >= 1_000) {
      return parsed;
    }
  }

  return DEFAULT_SCHEDULER_HEALTHCHECK_STALE_AFTER_MS;
}

export function applyApiCorsPolicy(
  req: IncomingMessage,
  res: ServerResponse,
  corsAllowedOrigins: CorsAllowedOrigins,
): boolean {
  const policy = evaluateCorsPolicy(req, corsAllowedOrigins, res.getHeader('Vary'));
  if (!policy.ok) {
    sendApiError(res, policy.error.status, policy.error.type, policy.error.message);
    return false;
  }

  if (!policy.headers) return true;
  for (const [key, value] of Object.entries(policy.headers)) {
    res.setHeader(key, value);
  }
  return true;
}

export function listenApiHttpServer(options: ListenApiHttpServerOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      options.logger.error('API server failed to start', {
        host: options.host,
        port: options.port,
        code: err.code,
        errno: err.errno,
        syscall: err.syscall,
        error: err.message,
      });
      reject(err);
    };

    options.server.once('error', onError);
    options.server.listen(options.port, options.host, () => {
      options.server.off('error', onError);
      options.logger.info(`Listening on ${options.host}:${options.port}`);
      if (!options.apiKey && !options.hasAlternatePrincipalSource) {
        options.logger.warn('API authentication disabled by explicit ALLOW_INSECURE_LOCAL_API=true');
      }
      if (corsAllowlistIsEmpty(options.corsAllowedOrigins)) {
        options.logger.warn('API CORS allowlist is empty; cross-origin browser requests are denied by default');
      }
      resolve();
    });
  });
}

export function stopApiHttpServer(server: ApiHttpServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

export function canWriteResponse(res: ServerResponse): boolean {
  return !res.writableEnded && !res.destroyed;
}

export function sendApiError(
  res: ServerResponse,
  status: number,
  type: string,
  message: string,
  details?: Record<string, unknown>,
): void {
  sendJson(res, status, buildApiErrorEnvelope(type, message, details));
}
