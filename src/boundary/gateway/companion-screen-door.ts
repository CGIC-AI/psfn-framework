import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { hasCookieValue } from '../../channels/backplane/http/auth.js';
import { ifNoneMatchSatisfied } from '../../channels/backplane/http/primitives.js';
import { createComponentLogger } from '../../shared/logger.js';
import { contentOf, type OpenedContainedFile } from '../../shared/utils/contained-file.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import type { FleetAuthAction } from '../../system/config/fleet-auth-config.js';
import type { GatewayFleetAuthBroker } from './fleet-auth-broker.js';
import { FleetAuthorizationDeniedError, type FleetAuthorizationContext } from './fleet-authorization-context.js';
import { readOpaqueSessionCookie, resolveFleetSsoBrowserOrigin } from './fleet-sso-router.js';

const COMMON_HEADERS = {
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

export interface CompanionScreenDoorOptions {
  /** The one origin her screen is served from. */
  canonicalOrigin: string;
  adminToken?: string;
  /** Fleet sign-in, where the gateway has it. */
  fleet?: Readonly<{
    broker: Pick<GatewayFleetAuthBroker, 'resolveAuthorizationContext'>;
    trustProxy: boolean;
  }>;
}

interface Answer {
  headers: Readonly<Record<string, string>>;
  etag: string;
  type: string;
  bytes: number;
  content: Iterable<Buffer> | AsyncIterable<Buffer>;
}

/**
 * What the private files of a companion have in common: who may open them in a
 * browser, and that whatever is missing, the companion, the file or the
 * permission, the answer is the same.
 */
export class CompanionScreenDoor {
  private readonly canonicalHost: string;
  private readonly log: ReturnType<typeof createComponentLogger>;

  constructor(
    private readonly options: CompanionScreenDoorOptions,
    private readonly what: 'Avatar' | 'Picture',
  ) {
    this.canonicalHost = new URL(options.canonicalOrigin).host;
    this.log = createComponentLogger(`Companion${what}`);
  }

  /** The operator, or the person who is signed in and may do this with her. */
  async admit(
    request: IncomingMessage,
    companionId: string,
    action: FleetAuthAction,
  ): Promise<'operator' | FleetAuthorizationContext | undefined> {
    if (!this.comesFromHerScreen(request)) return undefined;
    const { adminToken, fleet } = this.options;
    if (adminToken && hasCookieValue(request, 'psfn_token', adminToken)) return 'operator';
    const sessionToken = readOpaqueSessionCookie(request);
    if (!fleet || !sessionToken) return undefined;
    try {
      const context = await fleet.broker.resolveAuthorizationContext({
        sessionToken,
        audience: 'fleet',
        companionId,
        action,
        correlationId: randomUUID(),
      });
      return context.companionId === companionId && context.authorization.action === action
        ? context
        : undefined;
    } catch (error) {
      if (!(error instanceof FleetAuthorizationDeniedError)) {
        this.log.warn(`${this.what} request could not be authorized`, { companionId, reason: toErrorMessage(error) });
      }
      return undefined;
    }
  }

  comesFromHerScreen(request: IncomingMessage): boolean {
    const { canonicalOrigin, fleet } = this.options;
    if (fleet) {
      try {
        resolveFleetSsoBrowserOrigin(request, { canonicalOrigin, trustProxy: fleet.trustProxy });
      } catch {
        return false;
      }
    } else if (request.headers.host !== this.canonicalHost) {
      return false;
    }
    // A browser may leave these out, but it never lets another site forge them.
    const { origin, 'sec-fetch-site': site } = request.headers;
    return (origin === undefined || origin === canonicalOrigin)
      && (site === undefined || site === 'same-origin');
  }

  /**
   * Answers a caller who has been let in; `send` says whether it found
   * something. The caller is known, so a failure is worth a line in the log.
   */
  async answer(response: ServerResponse, companionId: string, send: () => Promise<boolean>): Promise<void> {
    try {
      if (!await send()) sendNotFound(response);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE') return;
      this.log.warn(`${this.what} request failed`, { companionId, reason: toErrorMessage(error) });
      if (response.headersSent) response.destroy();
      else sendNotFound(response);
    }
  }
}

export async function sendContent(
  request: IncomingMessage,
  response: ServerResponse,
  answer: Answer,
): Promise<void> {
  const headers = { ...COMMON_HEADERS, ...answer.headers, ETag: answer.etag };
  if (ifNoneMatchSatisfied(request.headers['if-none-match'], answer.etag)) {
    response.writeHead(304, headers).end();
    return;
  }
  response.writeHead(200, {
    ...headers,
    'Content-Type': answer.type,
    'Content-Length': String(answer.bytes),
  });
  if (request.method === 'HEAD') {
    response.end();
    return;
  }
  await pipeline(answer.content, response);
}

/** Sends a file whose address will never name another one, so a browser needs to ask for it only once. Closes it. */
export async function sendUnchangingFile(
  request: IncomingMessage,
  response: ServerResponse,
  file: OpenedContainedFile,
  { etag, type, headers }: Pick<Answer, 'etag' | 'type'> & Partial<Pick<Answer, 'headers'>>,
): Promise<void> {
  try {
    await sendContent(request, response, {
      headers: { 'Cache-Control': 'private, max-age=31536000, immutable', 'Accept-Ranges': 'none', ...headers },
      etag,
      type,
      bytes: file.stats.size,
      content: contentOf(file),
    });
  } finally {
    await file.handle.close();
  }
}

export function sendNotFound(response: ServerResponse): void {
  const body = 'Not found';
  response.writeHead(404, {
    ...COMMON_HEADERS,
    'Cache-Control': 'no-store',
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
  }).end(body);
}
