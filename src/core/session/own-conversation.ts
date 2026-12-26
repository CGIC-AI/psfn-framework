import type { SessionStore } from '../../persistence/sessions/store.js';
import { isCompanionDmChannel } from '../../shared/contracts/companion-channels.js';
import type { OwnChannel, OwnConversation } from '../../shared/contracts/own-conversation.js';
import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import {
  joinsOwnChannels,
  resolveBondedUserIds,
  resolveChannelPlatformKey,
  type TurnChannelBondInput,
} from './channel-bond.js';
import type { ConversationScope } from './conversation-scope.js';
import { detectInternalAuthorId } from './entry-attribution.js';
import type { RoomContentWindow } from './room-content-window.js';
import type { SourceChannelSessionRoute } from './session-routes.js';

const log = createComponentLogger('OwnConversation');

/** Why a channel stays a conversation of its own (docs/runtime/session.md, section 6). */
type Refusal =
  | 'turn_not_private_one_to_one'
  | 'turn_in_another_session'
  | 'platform_not_bonded'
  | 'not_stored_as_private'
  | 'no_user_line'
  | 'user_line_by_somebody_else'
  | 'user_lines_unproven'
  | 'not_one_to_one';

export interface OwnConversationTurn {
  /** The physical channel the turn arrived on and the session it belongs to. */
  sourceChannelId: string;
  logicalSessionId: string;
  scope: ConversationScope;
  bond: TurnChannelBondInput;
}

interface OwnConversationResolverDeps {
  store: Pick<SessionStore, 'getStoredConversation' | 'readUserLineSpeakers'>;
  listSessionRoutes(): readonly SourceChannelSessionRoute[];
  resolveRoomContentWindow(channelId: string): RoomContentWindow;
}

/**
 * Decides which private one-to-one channels of a person are one conversation.
 * Each has to prove it by what is stored of it, one channel at a time, and
 * stays apart otherwise. That holds for the channel of the turn as well: its
 * platform may call a chat one to one that somebody else has joined.
 */
export class OwnConversationResolver {
  /** What was last said about a channel, so that a refusal is not logged with every message. */
  private readonly lastAnswer = new Map<string, 'own' | Refusal>();

  constructor(private readonly deps: OwnConversationResolverDeps) {}

  async resolve(turn: OwnConversationTurn): Promise<OwnConversation | undefined> {
    const { bond, sourceChannelId } = turn;
    if (!joinsOwnChannels(bond)) return undefined;
    const others = new Set(bond.conversationChannelIds);
    others.delete(sourceChannelId);
    if (others.size === 0) return undefined;

    const currentSessionOf = this.readCurrentSessions();
    const bondedUserIds = resolveBondedUserIds(bond, sourceChannelId);
    if (!bondedUserIds || !this.isPrivateOneToOne(turn)) {
      return this.refuse(sourceChannelId, 'turn_not_private_one_to_one', 'turn');
    }
    // `session resume` can point an API channel at any stored conversation.
    if (currentSessionOf(sourceChannelId) !== turn.logicalSessionId) {
      return this.refuse(sourceChannelId, 'turn_in_another_session', 'turn');
    }
    const { sessionIds } = this.deps.store.getStoredConversation(turn.logicalSessionId);
    const refusal = await this.refusalByStoredLines(sourceChannelId, sessionIds, bondedUserIds);
    // The first message of a conversation finds no line of the person yet.
    if (refusal && refusal !== 'no_user_line') return this.refuse(sourceChannelId, refusal, 'turn');

    const own = await Promise.all([...others].map(async channelId => (
      this.proveOwnChannel(channelId, currentSessionOf(channelId), bondedUserIds)
    )));
    const proven = own.filter(channel => channel !== undefined);
    if (proven.length === 0) return undefined;
    return [{ channelId: sourceChannelId, sessionIds }, ...proven];
  }

  /** What a worker got from the turn that sent it, until the owner resets one of these conversations. */
  recheck(own: OwnConversation): OwnConversation | undefined {
    const currentSessionOf = this.readCurrentSessions();
    return own.every(({ channelId, sessionIds }) => currentSessionOf(channelId) === sessionIds[0]) ? own : undefined;
  }

  private readCurrentSessions(): (channelId: string) => string {
    const routes = new Map(this.deps.listSessionRoutes().map(
      route => [route.sourceChannelId, route.activeLogicalSessionId],
    ));
    return channelId => routes.get(channelId) ?? channelId;
  }

  private isPrivateOneToOne({ scope, sourceChannelId, logicalSessionId }: OwnConversationTurn): boolean {
    return scope.kind === 'dm'
      && scope.audienceChannelId === undefined
      && scope.envelope.channelPrivacy === 'private'
      && !scope.envelope.broadcast
      && this.isOneToOneChannel(sourceChannelId)
      && this.isOneToOneChannel(logicalSessionId);
  }

  private isOneToOneChannel(channelId: string): boolean {
    return !isCompanionDmChannel(channelId)
      && this.deps.resolveRoomContentWindow(channelId).kind === 'unwindowed';
  }

  private async proveOwnChannel(
    channelId: string,
    sessionId: string,
    bondedUserIds: ReadonlyMap<string, ReadonlySet<string>>,
  ): Promise<OwnChannel | undefined> {
    if (!this.isOneToOneChannel(channelId)) return this.refuse(channelId, 'not_one_to_one');
    if (!bondedUserIds.has(resolveChannelPlatformKey(channelId) ?? '')) {
      return this.refuse(channelId, 'platform_not_bonded');
    }
    const { sessionIds, storedChannelPrivacy } = this.deps.store.getStoredConversation(sessionId);
    if (storedChannelPrivacy !== 'private') return this.refuse(channelId, 'not_stored_as_private');
    const refusal = await this.refusalByStoredLines(channelId, sessionIds, bondedUserIds);
    if (refusal) return this.refuse(channelId, refusal);

    this.lastAnswer.set(`other ${channelId}`, 'own');
    return { channelId, sessionIds };
  }

  /** Every line of a person that is stored has to be this person's, and none may have been said to a group. */
  private async refusalByStoredLines(
    channelId: string,
    sessionIds: readonly string[],
    bondedUserIds: ReadonlyMap<string, ReadonlySet<string>>,
  ): Promise<Refusal | undefined> {
    let speakers;
    try {
      speakers = await this.deps.store.readUserLineSpeakers(sessionIds);
    } catch (error) {
      log.warn('Could not read who wrote a conversation; it stays apart for this turn', {
        channelId,
        error: toErrorMessage(error),
      });
    }
    if (!speakers) return 'user_lines_unproven';
    const allowedAuthors = bondedUserIds.get(resolveChannelPlatformKey(channelId) ?? '');
    // Older conversations keep a few lines of the runtime itself with the role of a person.
    const people = [...speakers.authorIds].map(authorId => authorId?.trim() ?? '')
      .filter(authorId => !detectInternalAuthorId(authorId));
    if (people.some(authorId => !allowedAuthors?.has(authorId))) return 'user_line_by_somebody_else';
    if (speakers.saidInGroup) return 'not_one_to_one';
    return people.length === 0 ? 'no_user_line' : undefined;
  }

  private refuse(channelId: string, reason: Refusal, seenAs: 'turn' | 'other' = 'other'): undefined {
    const key = `${seenAs} ${channelId}`;
    const before = this.lastAnswer.get(key);
    if (before === reason) return undefined;
    this.lastAnswer.set(key, reason);
    // Louder when a conversation falls apart that was one before.
    log[before === 'own' ? 'info' : 'debug']('Channel stays a conversation of its own', { channelId, reason });
    return undefined;
  }
}
