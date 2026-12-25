import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { timingSafeStringEqual } from '../../../shared/utils/secret-compare.js';
import { TESTING_HARNESS_API_PRINCIPAL_ID } from '../../../shared/contracts/runtime-base.js';
import { assertStrongCredential } from '../../../shared/security/credentials.js';

const API_KEY_PRINCIPAL_DIGEST_LENGTH = 24;
export const INSECURE_LOCAL_API_PRINCIPAL_ID = 'local-insecure';

export interface ApiAuthPrincipal {
  id: string;
  mode: 'api_key' | 'insecure_local';
  /**
   * `satellite` marks a principal derived from a per-satellite credential
   * (`API_SATELLITE_KEYS`). Satellite-scoped principals are only valid on
   * satellite surfaces and only for endpoints that explicitly list their
   * principal id in `auth.apiKeyPrincipalIds` (Sprint-10 finding H4).
   * `testing_harness` marks the dedicated persistent external-test room.
   * Absent scope means the shared operator API key / admin token.
   */
  scope?: 'satellite' | 'testing_harness';
}

export type UnscopedApiAuthPrincipal = ApiAuthPrincipal & {
  scope?: never;
};

export interface TestingHarnessApiPrincipalCredential {
  principalId: string;
  apiKey: string;
}

export interface ResolveConfiguredApiTokenPrincipalOptions {
  apiKey?: string;
  adminToken?: string;
  satelliteApiKeys?: readonly string[];
  testingHarnessPrincipal?: TestingHarnessApiPrincipalCredential;
}

export const INSECURE_LOCAL_API_PRINCIPAL: Readonly<UnscopedApiAuthPrincipal> = Object.freeze({
  id: INSECURE_LOCAL_API_PRINCIPAL_ID,
  mode: 'insecure_local',
});

function normalizeToken(value: string): string {
  return value.trim();
}

export function isExpectedApiToken(candidate: string | null | undefined, expected: string): boolean {
  if (!candidate) return false;

  const normalizedCandidate = normalizeToken(candidate);
  const normalizedExpected = normalizeToken(expected);
  if (!normalizedCandidate || !normalizedExpected) return false;

  const candidateBuffer = Buffer.from(normalizedCandidate);
  const expectedBuffer = Buffer.from(normalizedExpected);
  if (candidateBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(candidateBuffer, expectedBuffer);
}

export function deriveApiKeyPrincipalId(apiToken: string): string {
  const normalized = normalizeToken(apiToken);
  const digest = createHash('sha256')
    .update(normalized)
    .digest('hex');
  return `api-key-${digest.slice(0, API_KEY_PRINCIPAL_DIGEST_LENGTH)}`;
}

export function principalFromApiKeyToken(apiToken: string): UnscopedApiAuthPrincipal {
  return {
    id: deriveApiKeyPrincipalId(apiToken),
    mode: 'api_key',
  };
}

export function principalFromSatelliteApiKeyToken(apiToken: string): ApiAuthPrincipal {
  return {
    id: deriveApiKeyPrincipalId(apiToken),
    mode: 'api_key',
    scope: 'satellite',
  };
}

export function principalFromTestingHarnessCredential(
  credential: TestingHarnessApiPrincipalCredential,
): ApiAuthPrincipal {
  return {
    id: credential.principalId,
    mode: 'api_key',
    scope: 'testing_harness',
  };
}

/** Resolve one presented credential through the server's configured key authorities. */
export function resolveConfiguredApiTokenPrincipal(
  candidate: string | null | undefined,
  options: ResolveConfiguredApiTokenPrincipalOptions,
): ApiAuthPrincipal | null {
  if (!candidate) return null;
  if (options.apiKey && isExpectedApiToken(candidate, options.apiKey)) {
    return principalFromApiKeyToken(options.apiKey);
  }
  if (options.adminToken && isExpectedApiToken(candidate, options.adminToken)) {
    return principalFromApiKeyToken(options.adminToken);
  }
  for (const satelliteApiKey of options.satelliteApiKeys ?? []) {
    if (isExpectedApiToken(candidate, satelliteApiKey)) {
      return principalFromSatelliteApiKeyToken(satelliteApiKey);
    }
  }
  if (options.testingHarnessPrincipal
    && isExpectedApiToken(candidate, options.testingHarnessPrincipal.apiKey)) {
    return principalFromTestingHarnessCredential(options.testingHarnessPrincipal);
  }
  return null;
}

export function normalizeTestingHarnessApiPrincipalId(value: string): string {
  const principalId = value.trim();
  if (principalId !== TESTING_HARNESS_API_PRINCIPAL_ID) {
    throw new Error(
      `Testing-harness API principal id must be "${TESTING_HARNESS_API_PRINCIPAL_ID}"`,
    );
  }
  return principalId;
}

export function validateTestingHarnessApiPrincipalCredential(
  credential: TestingHarnessApiPrincipalCredential | undefined,
  options: { reservedTokens?: Array<string | undefined> } = {},
): TestingHarnessApiPrincipalCredential | undefined {
  if (!credential) return undefined;

  const principalId = normalizeTestingHarnessApiPrincipalId(credential.principalId);
  const apiKey = credential.apiKey.trim();
  if (apiKey.length < 16) {
    throw new Error('Testing-harness API key must be at least 16 characters');
  }
  const reservedTokens = (options.reservedTokens ?? [])
    .map(token => token?.trim())
    .filter((token): token is string => Boolean(token));
  if (reservedTokens.some(token => token === apiKey)) {
    throw new Error(
      'Testing-harness API key must not reuse API_KEY, ADMIN_TOKEN, or a satellite API key',
    );
  }
  return { principalId, apiKey };
}

/**
 * Parse `API_SATELLITE_KEYS` (comma-separated bearer tokens). Each key yields
 * a distinct satellite-scoped principal id that `satellites.json` endpoints
 * reference via `auth.apiKeyPrincipalIds`, so distinct satellites hold
 * distinct credentials and cannot impersonate each other. Fails closed on
 * weak or colliding keys.
 */
export function parseSatelliteApiKeys(
  raw: string | undefined,
  options: { reservedTokens?: Array<string | undefined> } = {},
): string[] {
  const trimmedRaw = raw?.trim();
  if (!trimmedRaw) return [];

  const keys = trimmedRaw
    .split(',')
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0);
  return validateSatelliteApiKeys(keys, options);
}

/**
 * Validate an already-split satellite key list (fail closed on weak keys,
 * duplicates, or collisions with the shared API key / admin token).
 */
export function validateSatelliteApiKeys(
  keys: readonly string[],
  options: { reservedTokens?: Array<string | undefined> } = {},
): string[] {
  const normalized = keys.map(key => key.trim()).filter(key => key.length > 0);
  if (normalized.length !== keys.length) {
    throw new Error('API_SATELLITE_KEYS entries must not be empty');
  }
  const reserved = (options.reservedTokens ?? [])
    .map(token => token?.trim())
    .filter((token): token is string => Boolean(token));
  const seenPrincipalIds = new Set<string>();
  for (const key of normalized) {
    assertStrongCredential(key, 'API_SATELLITE_KEYS');
    if (reserved.some(token => token === key)) {
      throw new Error('API_SATELLITE_KEYS entries must not reuse API_KEY or ADMIN_TOKEN');
    }
    const principalId = deriveApiKeyPrincipalId(key);
    if (seenPrincipalIds.has(principalId)) {
      throw new Error('API_SATELLITE_KEYS entries must be distinct');
    }
    seenPrincipalIds.add(principalId);
  }
  return normalized;
}

export function getBearerToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) return null;
  return auth.slice(7);
}

export function getBearerPrincipal(req: IncomingMessage, expected: string): ApiAuthPrincipal | null {
  const token = getBearerToken(req);
  if (!isExpectedApiToken(token, expected)) return null;
  return principalFromApiKeyToken(expected);
}

export function hasBearerToken(req: IncomingMessage, expected: string): boolean {
  return getBearerPrincipal(req, expected) !== null;
}

export function getCookieValue(req: IncomingMessage, cookieName: string): string | null {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return null;

  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const splitAt = trimmed.indexOf('=');
    if (splitAt < 0) continue;
    const name = trimmed.slice(0, splitAt);
    if (name !== cookieName) continue;
    const rawValue = trimmed.slice(splitAt + 1);
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }

  return null;
}

export function hasCookieValue(
  req: IncomingMessage,
  cookieName: string,
  expected: string,
): boolean {
  const actual = getCookieValue(req, cookieName);
  if (actual === null) return false;
  return timingSafeStringEqual(actual, expected);
}

export function isHtmxRequest(req: IncomingMessage): boolean {
  return req.headers['hx-request'] === 'true';
}

export function acceptsHtml(req: IncomingMessage): boolean {
  const accept = req.headers.accept ?? '';
  return accept.includes('text/html');
}
