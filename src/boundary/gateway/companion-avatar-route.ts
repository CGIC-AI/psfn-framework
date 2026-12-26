import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  avatarFilePath,
  avatarManifestPath,
  COMPANION_BASE_PREFIX,
} from '../../shared/contracts/avatar-manifest.js';
import { isRfc4122Uuid } from '../../shared/utils/types.js';
import { CompanionAvatarFolder } from './companion-avatar-folder.js';
import {
  CompanionScreenDoor,
  sendContent,
  sendNotFound,
  sendUnchangingFile,
  type CompanionScreenDoorOptions,
} from './companion-screen-door.js';

/** Every allowed file is binary glTF (see the manifest contract). */
const FILE_TYPE = 'model/gltf-binary';

export interface CompanionAvatarRouteOptions extends CompanionScreenDoorOptions {
  companions: ReadonlyArray<Readonly<{ companionId: string; companionDataDir: string }>>;
}

/**
 * Serves her private avatar files to a browser that may use her: signed in to
 * the fleet, or holding the ADMIN_TOKEN cookie. Whatever is missing, the
 * companion, the folder, the file or the permission, the answer is the same.
 */
export class CompanionAvatarRoute {
  private readonly door: CompanionScreenDoor;
  private readonly folders: ReadonlyMap<string, CompanionAvatarFolder>;

  constructor(options: CompanionAvatarRouteOptions) {
    this.door = new CompanionScreenDoor(options, 'Avatar');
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
    const folder = target && await this.door.admit(request, target.companionId, 'companion.read')
      ? this.folders.get(target.companionId)
      : undefined;
    if (!target || !folder) {
      sendNotFound(response);
      return;
    }
    await this.door.answer(response, target.companionId, async () => target.sha256 === undefined
      ? await sendManifest(folder, request, response)
      : await sendFile(folder, target.sha256, request, response));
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
  await sendContent(request, response, {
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
  await sendUnchangingFile(request, response, opened, { etag: `"${sha256}"`, type: FILE_TYPE });
  return true;
}
