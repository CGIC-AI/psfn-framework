import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { hasCookieValue } from '../../channels/backplane/http/auth.js';
import { ifNoneMatchSatisfied } from '../../channels/backplane/http/primitives.js';
import {
  avatarFilePath,
  avatarManifestPath,
  COMPANION_BASE_PREFIX,
} from '../../shared/contracts/avatar-manifest.js';
import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import { isRfc4122Uuid } from '../../shared/utils/types.js';
import { CompanionAvatarFolder, contentOf } from './companion-avatar-folder.js';
import type { GatewayFleetAuthBroker } from './fleet-auth-broker.js';
import { FleetAuthorizationDeniedError } from './fleet-authorization-context.js';
import { readOpaqueSessionCookie, resolveFleetSsoBrowserOrigin } from './fleet-sso-router.js';

const log = createComponentLogger('CompanionAvatar');

/** Every allowed file is binary glTF (see the manifest contract). */
const FILE_TYPE = 'model/gltf-binary';

const COMMON_HEADERS = {
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

export interface CompanionAvatarRouteOptions {
  /** The one origin her screen is served from. */
  canonicalOrigin: string;
  companions: ReadonlyArray<Readonly<{ companionId: string; companionDataDir: string }>>;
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
 * Serves her private avatar files to a browser that may use her: signed in to
 * the fleet, or holding the ADMIN_TOKEN cookie. Whatever is missing, the
 * companion, the folder, the file or the permission, the answer is the same.
 */
export class CompanionAvatarRoute {
  private readonly canonicalHost: string;
  private readonly folders: ReadonlyMap<string, CompanionAvatarFolder>;

  constructor(private readonly options: CompanionAvatarRouteOptions) {
    this.canonicalHost = new URL(options.canonicalOrigin).host;
    this.folders = new Map(options.companions.map(companion => [
      companion.companionId,
      new CompanionAvatarFolder(companion.companionDataDir),
    ]));
  }

  matches(rawTarget: string): boolean {
    return rawTarget.startsWith(COMPANION_BASE_PREFIX);
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const target = readTarget(request);
    const folder = target && this.comesFromHerScreen(request)
      ? await this.folderFor(request, target.companionId)
      : undefined;
    if (!target || !folder) {
      sendNotFound(response);
      return;
    }
    // From here on the caller is known, so a failure is worth a line in the log.
    try {
      const sent = target.sha256 === undefined
        ? await sendManifest(folder, request, response)
        : await sendFile(folder, target.sha256, request, response);
      if (!sent) sendNotFound(response);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE') return;
      log.warn('Avatar request failed', { companionId: target.companionId, reason: toErrorMessage(error) });
      if (response.headersSent) response.destroy();
      else sendNotFound(response);
    }
  }

  private comesFromHerScreen(request: IncomingMessage): boolean {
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

  private async folderFor(
    request: IncomingMessage,
    companionId: string,
  ): Promise<CompanionAvatarFolder | undefined> {
    const { adminToken, fleet } = this.options;
    const folder = this.folders.get(companionId);
    if (adminToken && hasCookieValue(request, 'psfn_token', adminToken)) return folder;
    const sessionToken = readOpaqueSessionCookie(request);
    if (!fleet || !sessionToken) return undefined;
    try {
      const context = await fleet.broker.resolveAuthorizationContext({
        sessionToken,
        audience: 'fleet',
        companionId,
        action: 'companion.read',
        correlationId: randomUUID(),
      });
      return context.companionId === companionId && context.authorization.action === 'companion.read'
        ? folder
        : undefined;
    } catch (error) {
      if (!(error instanceof FleetAuthorizationDeniedError)) {
        log.warn('Avatar request could not be authorized', { companionId, reason: toErrorMessage(error) });
      }
      return undefined;
    }
  }
}

/** Exactly the two paths of the contract. The hash is only looked up, so it needs no check of its own. */
function readTarget(request: IncomingMessage): { companionId: string; sha256?: string } | undefined {
  if (request.method !== 'GET' && request.method !== 'HEAD') return undefined;
  const path = request.url ?? '';
  const [companionId, , , sha256 = ''] = path.slice(COMPANION_BASE_PREFIX.length).split('/');
  if (!isRfc4122Uuid(companionId)) return undefined;
  if (path === avatarManifestPath(companionId)) return { companionId };
  return path === avatarFilePath(companionId, sha256) ? { companionId, sha256 } : undefined;
}

async function sendManifest(
  folder: CompanionAvatarFolder,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  const parsed = await folder.readManifest();
  if (!parsed) return false;
  const body = Buffer.from(JSON.stringify(parsed.manifest), 'utf8');
  await send(request, response, {
    headers: { 'Cache-Control': 'private, no-cache' },
    etag: `"${createHash('sha256').update(body).digest('hex')}"`,
    type: 'application/json; charset=utf-8',
    bytes: body.byteLength,
    content: [body],
  });
  return true;
}

async function sendFile(
  folder: CompanionAvatarFolder,
  sha256: string,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  const opened = await folder.openFile(sha256);
  if (!opened) return false;
  try {
    await send(request, response, {
      // The hash is in the URL, so what it names can never change.
      headers: { 'Cache-Control': 'private, max-age=31536000, immutable', 'Accept-Ranges': 'none' },
      etag: `"${sha256}"`,
      type: FILE_TYPE,
      bytes: opened.stats.size,
      content: contentOf(opened),
    });
    return true;
  } finally {
    await opened.handle.close();
  }
}

async function send(request: IncomingMessage, response: ServerResponse, answer: Answer): Promise<void> {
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

function sendNotFound(response: ServerResponse): void {
  const body = 'Not found';
  response.writeHead(404, {
    ...COMMON_HEADERS,
    'Cache-Control': 'no-store',
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
  }).end(body);
}
