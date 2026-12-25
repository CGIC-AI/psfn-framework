import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import {
  getBearerToken,
  getCookieValue,
  INSECURE_LOCAL_API_PRINCIPAL,
  resolveConfiguredApiTokenPrincipal,
  type ApiAuthPrincipal,
  type TestingHarnessApiPrincipalCredential,
  type UnscopedApiAuthPrincipal,
} from '../../backplane/http/auth.js';
import {
  hasExactTrustedRequestOrigin,
  resolveApiRequestPrincipal,
} from '../http-policy.js';
import { sendApiError, type ApiServerLogger } from './http.js';
import { assertDistinctCredentials } from '../../../shared/security/credentials.js';

export interface ApiServerAuthConfig {
  host: string;
  port: number;
  apiKey?: string;
  adminToken?: string;
  allowInsecureWithoutAuth: boolean;
  /**
   * True when the server authenticates through a principal source other than
   * API_KEY (ADMIN_TOKEN, API_SATELLITE_KEYS, testing-harness key, fleet SSO
   * routes). Such a server is authenticated and must not be refused for a
   * missing API_KEY.
   */
  hasAlternatePrincipalSource?: boolean;
  logger: ApiServerLogger;
}

export interface ResolveApiServerPrincipalOptions {
  apiKey?: string;
  adminToken?: string;
  /** Per-satellite credentials; see `ResolveApiPrincipalOptions.satelliteApiKeys`. */
  satelliteApiKeys?: readonly string[];
  allowInsecureWithoutAuth: boolean;
  isTelemetryIngest: boolean;
}

export type ApiVoiceCredentialSource =
  | 'bearer'
  | 'subprotocol'
  | 'api_cookie'
  | 'admin_cookie'
  | 'insecure_local';

export type ApiVoicePrincipalResolution =
  | {
    ok: true;
    principal: Readonly<UnscopedApiAuthPrincipal>;
    credentialSource: ApiVoiceCredentialSource;
  }
  | { ok: false; status: 401 | 403 };

export interface ResolveApiServerVoicePrincipalOptions {
  apiKey?: string;
  adminToken?: string;
  satelliteApiKeys?: readonly string[];
  testingHarnessPrincipal?: TestingHarnessApiPrincipalCredential;
  allowInsecureWithoutAuth: boolean;
  hasAlternatePrincipalSource: boolean;
  listenerHost: string;
  trustedBrowserOrigins: ReadonlySet<string>;
}

const AUTH_SUBPROTOCOL_PREFIX = 'auth.b64.';

function decodeBase64Url(value: string): string | null {
  if (!value) return null;
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const remainder = normalized.length % 4;
  if (remainder === 1) return null;
  const padded = remainder === 0 ? normalized : `${normalized}${'='.repeat(4 - remainder)}`;
  try {
    return Buffer.from(padded, 'base64').toString('utf8').trim() || null;
  } catch {
    return null;
  }
}

function getAuthTokenFromSubprotocol(req: IncomingMessage): string | null {
  const headerValue = req.headers['sec-websocket-protocol'];
  if (!headerValue) return null;
  const combined = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  for (const rawProtocol of combined.split(',')) {
    const protocol = rawProtocol.trim();
    if (!protocol.startsWith(AUTH_SUBPROTOCOL_PREFIX)) continue;
    const decoded = decodeBase64Url(protocol.slice(AUTH_SUBPROTOCOL_PREFIX.length));
    if (decoded) return decoded;
  }
  return null;
}

function isLiteralLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  const candidate = normalized.startsWith('[') && normalized.endsWith(']')
    ? normalized.slice(1, -1)
    : normalized;
  if (isIP(candidate) === 0) return false;
  return ipaddr.process(candidate).range() === 'loopback';
}

function isLoopbackPeerAddress(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.toLowerCase();
  if (normalized === '::1') return true;
  const ipv4 = normalized.startsWith('::ffff:') ? normalized.slice('::ffff:'.length) : normalized;
  return isLiteralLoopbackHost(ipv4);
}

export function resolveApiServerVoicePrincipal(
  req: IncomingMessage,
  options: ResolveApiServerVoicePrincipalOptions,
): ApiVoicePrincipalResolution {
  const bearerToken = getBearerToken(req);
  const subprotocolToken = getAuthTokenFromSubprotocol(req);
  const apiCookies = [
    getCookieValue(req, 'psfn_api_token'),
    getCookieValue(req, 'api_key'),
  ];
  const adminCookie = getCookieValue(req, 'psfn_token');
  const resolutions: Array<{
    principal: ApiAuthPrincipal | null;
    source: ApiVoiceCredentialSource;
  }> = [
    {
      principal: resolveConfiguredApiTokenPrincipal(bearerToken, options),
      source: 'bearer',
    },
    {
      principal: resolveConfiguredApiTokenPrincipal(subprotocolToken, options),
      source: 'subprotocol',
    },
    ...apiCookies.map(candidate => ({
      principal: resolveConfiguredApiTokenPrincipal(candidate, {
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      }),
      source: 'api_cookie' as const,
    })),
    {
      principal: resolveConfiguredApiTokenPrincipal(adminCookie, {
        ...(options.adminToken ? { adminToken: options.adminToken } : {}),
      }),
      source: 'admin_cookie',
    },
  ];
  for (const { principal, source } of resolutions) {
    if (!principal) continue;
    if (principal.scope !== undefined) {
      return { ok: false, status: 403 };
    }
    const cookieCredential = source === 'api_cookie' || source === 'admin_cookie';
    if (!hasExactTrustedRequestOrigin(req, options.trustedBrowserOrigins, cookieCredential)) {
      return { ok: false, status: 403 };
    }
    return {
      ok: true,
      principal: { id: principal.id, mode: principal.mode },
      credentialSource: source,
    };
  }

  const hasConfiguredAuth = Boolean(options.apiKey) || options.hasAlternatePrincipalSource;
  if (!hasConfiguredAuth
    && options.allowInsecureWithoutAuth
    && isLiteralLoopbackHost(options.listenerHost)
    && isLoopbackPeerAddress(req.socket.remoteAddress)) {
    if (!hasExactTrustedRequestOrigin(req, options.trustedBrowserOrigins, false)) {
      return { ok: false, status: 403 };
    }
    return {
      ok: true,
      principal: INSECURE_LOCAL_API_PRINCIPAL,
      credentialSource: 'insecure_local',
    };
  }
  return { ok: false, status: 401 };
}

export function validateApiServerAuthConfig(config: ApiServerAuthConfig): void {
  assertDistinctCredentials({ API_KEY: config.apiKey, ADMIN_TOKEN: config.adminToken });
  const authenticated = Boolean(config.apiKey) || config.hasAlternatePrincipalSource === true;
  if (!authenticated && !config.allowInsecureWithoutAuth) {
    const err = new Error('API_KEY is required unless ALLOW_INSECURE_LOCAL_API=true');
    config.logger.error('Refusing to start API server without authentication', {
      host: config.host,
      port: config.port,
      requiredEnv: 'API_KEY or ALLOW_INSECURE_LOCAL_API=true',
    });
    throw err;
  }

  if (config.allowInsecureWithoutAuth && !config.apiKey && !isLiteralLoopbackHost(config.host)) {
    const err = new Error(
      'ALLOW_INSECURE_LOCAL_API=true requires API_HOST to be loopback using a literal address (127.0.0.0/8 or ::1)',
    );
    config.logger.error('Refusing to start insecure API server on non-loopback host', {
      host: config.host,
      port: config.port,
    });
    throw err;
  }
}

export function resolveApiServerRequestPrincipal(
  req: IncomingMessage,
  res: ServerResponse,
  options: ResolveApiServerPrincipalOptions,
): ApiAuthPrincipal | null {
  const resolution = resolveApiRequestPrincipal(req, {
    apiKey: options.apiKey,
    alternateApiToken: options.adminToken,
    alternateCookieTokenNames: options.adminToken ? ['psfn_token'] : [],
    ...(options.satelliteApiKeys ? { satelliteApiKeys: options.satelliteApiKeys } : {}),
    allowInsecureWithoutAuth: options.allowInsecureWithoutAuth,
    isTelemetryIngest: options.isTelemetryIngest,
  });

  if (resolution.ok) {
    return resolution.principal;
  }
  sendApiError(res, resolution.error.status, resolution.error.type, resolution.error.message);
  return null;
}
