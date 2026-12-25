// Routed inbound channel delivery: single-companion broadcast, multi-companion
// exact-owner delivery, the per-companion replay queue that holds notifications
// until the owning agent is ready, and the audited operator alert when the
// replay queue drops a message.
import { createComponentLogger } from '../../../shared/logger.js';
import { toErrorMessage } from '../../../shared/utils/errors.js';
import { DEFAULT_COMPANION_ID } from '../../../core/identity/companion-naming.js';
import type { CompanionId } from '../../../shared/routing/companion-id.js';
import type { ChannelFetchedMessage } from '../../../shared/contracts/channel-fetched-message.js';
import type { ChannelPluginAccountRoute } from '../../../channels/plugins/types.js';
import type { GatewayChannelSurface } from '../multi-companion.js';
import {
  GatewayInboundChannelReplay,
  inboundChannelMessageId,
  type InboundChannelReplayDrop,
  type InboundChannelReplayOwner,
} from '../inbound-channel-replay.js';
import type { GatewayRpcConnection } from '../transport.js';
import type { GatewayServerPorts } from './ports.js';

const log = createComponentLogger('Gateway');

export class GatewayInboundChannelDelivery {
  private readonly inboundChannelReplay: GatewayInboundChannelReplay;

  constructor(
    private readonly ports: Pick<
      GatewayServerPorts,
      | 'multiCompanion'
      | 'options'
      | 'notifyAll'
      | 'notifyOne'
      | 'audit'
      | 'auditComplete'
      | 'operatorAlertDispatcher'
      | 'resolveReadyCompanionConnection'
      | 'resolveListeningSoleAgentConnection'
      | 'resolveRoutedCompanionId'
      | 'refreshConnectionHealth'
      | 'recordCompanionViolation'
    >,
  ) {
    this.inboundChannelReplay = new GatewayInboundChannelReplay({
      onDrop: drop => this.alertInboundChannelDrop(drop),
    });
  }

  /**
   * Deliver an inbound channel message to its owning agent.
   * Single-companion mode keeps today's broadcast semantics byte-identical;
   * multi-companion mode resolves exactly one companion via the channels.json
   * routing table and fails closed on any ambiguity.
   */
  notifyChannelMessage(
    surface: GatewayChannelSurface,
    method: string,
    params: unknown,
    discordAccountId?: string,
  ): number {
    if (!this.ports.multiCompanion.enabled) {
      this.ports.refreshConnectionHealth();
      return this.ports.notifyAll(method, params);
    }
    const companionId = this.ports.resolveRoutedCompanionId(
      surface,
      discordAccountId ? { kind: 'discord', accountId: discordAccountId } : undefined,
    );
    return this.deliverOrHold(companionId, surface, method, params);
  }

  /**
   * Held in both modes while she is away or still starting: until her runtime
   * hears it, her reply is not on her transcript. A gateway stop loses it.
   */
  notifyRoomReplyFetched(
    reply: ChannelFetchedMessage,
    accountRoute?: ChannelPluginAccountRoute,
  ): void {
    const companionId = this.ports.multiCompanion.enabled
      ? this.ports.resolveRoutedCompanionId(
          'external',
          accountRoute ? { kind: 'plugin', ...accountRoute } : undefined,
        )
      : this.soleCompanionId();
    this.deliverOrHold(companionId, 'external', 'channel.roomReplyFetched', reply);
  }

  private soleCompanionId(): InboundChannelReplayOwner {
    return this.ports.options.companionId ?? DEFAULT_COMPANION_ID;
  }

  private resolveOwnerConnection(companionId: InboundChannelReplayOwner): GatewayRpcConnection | null {
    return this.ports.multiCompanion.enabled && companionId !== DEFAULT_COMPANION_ID
      ? this.ports.resolveReadyCompanionConnection(companionId)
      : this.ports.resolveListeningSoleAgentConnection();
  }

  private deliverOrHold(
    companionId: InboundChannelReplayOwner,
    surface: GatewayChannelSurface,
    method: string,
    params: unknown,
  ): number {
    this.ports.refreshConnectionHealth();
    this.flushInboundChannelReplay(companionId);

    if (this.inboundChannelReplay.size(companionId) === 0) {
      const conn = this.resolveOwnerConnection(companionId);
      if (conn && this.ports.notifyOne(conn, method, params)) {
        return 1;
      }
    }

    const queueDepth = this.inboundChannelReplay.enqueue({
      companionId,
      surface,
      method,
      params,
      enqueuedAt: Date.now(),
    });
    const messageId = inboundChannelMessageId(params);
    log.warn('Inbound channel message queued until companion is ready', {
      companionId,
      surface,
      method,
      queueDepth,
      ...(messageId ? { messageId } : {}),
    });
    // The gateway accepted durable-in-process responsibility for this
    // notification. Returning positive keeps the adapter from treating a
    // safely queued deploy-window message as an immediate delivery failure.
    return 1;
  }

  /** An agent of `companionId` became ready. A single companion need not have named herself. */
  onAgentReady(companionId: CompanionId | undefined): void {
    const owner = this.ports.multiCompanion.enabled ? companionId : this.soleCompanionId();
    if (owner) this.flushInboundChannelReplay(owner);
  }

  private flushInboundChannelReplay(companionId: InboundChannelReplayOwner): void {
    const conn = this.resolveOwnerConnection(companionId);
    if (!conn) return;

    let replayed = 0;
    let notification = this.inboundChannelReplay.peek(companionId);
    while (notification) {
      if (!this.ports.notifyOne(conn, notification.method, notification.params)) {
        break;
      }
      this.inboundChannelReplay.removeHead(companionId, notification);
      replayed += 1;
      notification = this.inboundChannelReplay.peek(companionId);
    }
    if (replayed > 0) {
      log.info('Replayed queued inbound channel messages', {
        companionId,
        replayed,
        remaining: this.inboundChannelReplay.size(companionId),
      });
    }
  }

  alertInboundChannelDrop(drop: InboundChannelReplayDrop): void {
    const { notification, reason } = drop;
    const messageId = inboundChannelMessageId(notification.params);
    const details = {
      companionId: notification.companionId,
      surface: notification.surface,
      method: notification.method,
      reason,
      enqueuedAt: notification.enqueuedAt,
      ...(messageId ? { messageId } : {}),
    };
    log.error('Inbound channel replay queue dropped a message', details);
    this.ports.recordCompanionViolation('inbound_channel_message_dropped', details);
    const startedAt = Date.now();
    const auditDrop = async (): Promise<void> => {
      try {
        const auditId = await this.ports.audit(
          'gateway.companion.inbound_channel_message_dropped',
          'DENY',
          details,
        );
        await this.ports.auditComplete(
          auditId,
          startedAt,
          'Inbound channel message dropped before replay',
        );
      } catch (error) {
        log.error('Failed to persist inbound channel drop audit', {
          ...details,
          error: toErrorMessage(error),
        });
      }
    };
    const deliverAlert = async (): Promise<void> => {
      try {
        await this.ports.operatorAlertDispatcher.dispatch({
          title: 'Inbound companion message dropped',
          priority: 5,
          message: [
            `Gateway replay queue dropped an inbound ${notification.surface} message.`,
            `Companion: ${notification.companionId}`,
            `Reason: ${reason}`,
            ...(messageId ? [`Message ID: ${messageId}`] : []),
          ].join('\n'),
          sender: {
            kind: 'system',
            provenance: 'system.operator_alert.inbound_channel_drop',
          },
        });
      } catch (error) {
        log.error('Failed to deliver inbound channel drop alert', {
          ...details,
          error: toErrorMessage(error),
        });
      }
    };
    void Promise.all([auditDrop(), deliverAlert()]);
  }
}
