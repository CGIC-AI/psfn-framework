import type { IncomingMessage, ServerResponse } from 'node:http';
import { getBearerToken, isExpectedApiToken } from '../../channels/backplane/http/auth.js';
import {
  openArtifactPreview,
  type CompanionEventRelay,
} from '../../channels/backplane/companion-relay/relay.js';
import { COMPANION_BASE_PREFIX } from '../../shared/contracts/avatar-manifest.js';
import { companionUiThreadChannelId } from '../../shared/contracts/browser-session-attachment.js';
import { companionPicturePath } from '../../shared/contracts/companion-pictures.js';
import { isRfc4122Uuid } from '../../shared/utils/types.js';
import type { FleetAuthConfig } from '../../system/config/fleet-auth-config.js';
import {
  CompanionScreenDoor,
  sendNotFound,
  sendUnchangingFile,
  type CompanionScreenDoorOptions,
} from './companion-screen-door.js';

export interface CompanionPictureRouteOptions extends CompanionScreenDoorOptions {
  relay: Pick<CompanionEventRelay, 'getPreviewSource'>;
  /** Keys that open her socket as a bearer, and with it all her pictures. */
  operatorKeys?: readonly string[];
  /** Present wherever `fleet` is. */
  disabledActionsByRole?: FleetAuthConfig['rolePolicy']['disabledActionsByRole'];
}

/**
 * Serves the pictures she has made since this gateway started: to a person
 * those of their own conversation with her, to the operator all of them. A
 * picture somebody may not see looks like one that nobody made.
 */
export class CompanionPictureRoute {
  private readonly door: CompanionScreenDoor;

  constructor(private readonly options: CompanionPictureRouteOptions) {
    this.door = new CompanionScreenDoor(options, 'Picture');
  }

  /** `/v1/companions/<companion>/pictures/…` */
  matches(rawTarget: string): boolean {
    return rawTarget.startsWith(COMPANION_BASE_PREFIX) && rawTarget.split('/', 5)[4] === 'pictures';
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const target = readTarget(request);
    // Who is asking comes first, so nobody else learns from the answer, or from its delay, what there is.
    const visitor = target && await this.admit(request, target.companionId);
    if (!visitor) {
      sendNotFound(response);
      return;
    }
    await this.door.answer(response, target.companionId, async () => {
      const picture = this.options.relay.getPreviewSource(
        target.artifactId,
        target.companionId,
        visitor === 'operator' ? undefined : companionUiThreadChannelId(target.companionId, visitor.principalId),
      );
      if (!picture) return false;
      await sendUnchangingFile(request, response, await openArtifactPreview(picture), {
        // An id is given once, and the file is only sent while it is the one that was announced with it.
        etag: `"${picture.artifactId}"`,
        type: picture.mediaType,
        // What was opened in a session must not come out of the browser's cache without it, or in another one.
        headers: { Vary: 'Cookie' },
      });
      return true;
    });
  }

  /** The people her socket would let in and give a picture to. */
  private async admit(
    request: IncomingMessage,
    companionId: string,
  ): ReturnType<CompanionScreenDoor['admit']> {
    const { disabledActionsByRole, operatorKeys = [] } = this.options;
    const bearer = getBearerToken(request);
    if (operatorKeys.some(key => isExpectedApiToken(bearer, key))) {
      return this.door.comesFromHerScreen(request) ? 'operator' : undefined;
    }
    const visitor = await this.door.admit(request, companionId, 'artifacts.read');
    if (!visitor || visitor === 'operator') return visitor;
    // Every role may use her unless the deployment takes that away, and then its pictures are out of reach too.
    const disabled = disabledActionsByRole?.[visitor.operator.role];
    return disabled && !disabled.includes('companion.read') ? visitor : undefined;
  }
}

/** Exactly the path of the contract. The id is only looked up, so it needs no check of its own. */
function readTarget(request: IncomingMessage): { companionId: string; artifactId: string } | undefined {
  if (request.method !== 'GET' && request.method !== 'HEAD') return undefined;
  const path = request.url ?? '';
  const [companionId, , artifactId = ''] = path.slice(COMPANION_BASE_PREFIX.length).split('/');
  return isRfc4122Uuid(companionId) && path === companionPicturePath(companionId, artifactId)
    ? { companionId, artifactId }
    : undefined;
}
