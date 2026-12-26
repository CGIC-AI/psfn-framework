import type { ChannelOutboundDock } from '../../channels/backplane/types.js';
import {
  emitHealthEvent,
  processObserverId,
  stableHealthConditionCorrelationId,
  type HealthEventPublisher,
} from '../../shared/contracts/health-event.js';
import {
  resolveOperatorAlertSinkConfiguration,
  type OperatorAlertSinkConfiguration,
  type OperatorAlertSinkId,
} from '../../shared/contracts/operator-alerting.js';
import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import { INCIDENT_ALERT_SENDER } from './incident-alert-render.js';
import { normalizeNotificationSenderMetadata } from './notification-sender.js';
import type {
  NotifyNtfyParams,
  NotifyNtfyResult,
  OperatorAlertDelivery,
  OperatorAlertResult,
} from './protocol.js';

const log = createComponentLogger('OperatorAlertDispatcher');

interface OperatorAlertLogger {
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface GatewayOperatorAlertDispatcherOptions {
  ntfy: {
    isConfigured(): boolean;
    send(params: NotifyNtfyParams): Promise<NotifyNtfyResult>;
  };
  telegramDock?: ChannelOutboundDock;
  telegramChatId?: string;
  discordDock?: ChannelOutboundDock;
  discordChannelId?: string;
  /** Records a failed delivery, so an operator who was not told can still find it. */
  healthEvents: HealthEventPublisher;
  logger?: OperatorAlertLogger;
}

/**
 * Gateway-owned system-alert fan-out. Every configured sink is attempted;
 * one failed sink never prevents another from firing.
 */
export class GatewayOperatorAlertDispatcher {
  private readonly ntfy: GatewayOperatorAlertDispatcherOptions['ntfy'];
  private readonly telegramDock?: ChannelOutboundDock;
  private readonly telegramChatId?: string;
  private readonly discordDock?: ChannelOutboundDock;
  private readonly discordChannelId?: string;
  private readonly healthEvents: HealthEventPublisher;
  private readonly logger: OperatorAlertLogger;

  constructor(options: GatewayOperatorAlertDispatcherOptions) {
    this.ntfy = options.ntfy;
    this.telegramDock = options.telegramDock;
    this.telegramChatId = options.telegramChatId?.trim() || undefined;
    this.discordDock = options.discordDock;
    this.discordChannelId = options.discordChannelId?.trim() || undefined;
    this.healthEvents = options.healthEvents;
    this.logger = options.logger ?? log;
  }

  configuration(): OperatorAlertSinkConfiguration {
    return resolveOperatorAlertSinkConfiguration({
      ntfyConfigured: this.ntfy.isConfigured(),
      telegramEnabled: this.telegramDock !== undefined,
      telegramChatId: this.telegramChatId,
      discordEnabled: this.discordDock !== undefined,
      discordChannelId: this.discordChannelId,
    });
  }

  async dispatch(params: NotifyNtfyParams): Promise<OperatorAlertResult> {
    const sender = normalizeNotificationSenderMetadata(params.sender);
    if (sender.kind !== 'system') {
      throw new Error('notify.operator accepts only system-derived notifications');
    }
    const message = params.message.trim();
    if (!message) {
      throw new Error('notify.operator requires a non-empty message');
    }
    const idempotencyKey = params.idempotencyKey?.trim();
    if (params.idempotencyKey !== undefined && !idempotencyKey) {
      throw new Error('notify.operator idempotencyKey must be non-empty when provided');
    }
    const normalizedParams = idempotencyKey
      ? { ...params, idempotencyKey, sender, message }
      : { ...params, sender, message };

    const configuration = this.configuration();
    if (configuration.status === 'unconfigured') {
      return {
        outcome: 'unconfigured',
        deliveries: [],
        warning: configuration.warning!,
      };
    }

    const attempts: Array<Promise<OperatorAlertDelivery>> = [];
    if (this.ntfy.isConfigured()) {
      attempts.push(
        this.ntfy.send(normalizedParams)
          .then(result => ({
            sink: 'ntfy' as const,
            status: result.status,
            target: result.topic,
            ...(result.messageId ? { messageId: result.messageId } : {}),
          }))
          .catch(error => this.recordFailure('ntfy', error, sender.provenance)),
      );
    }

    if (this.telegramDock && this.telegramChatId) {
      const target = `telegram:${this.telegramChatId}`;
      const title = params.title?.trim();
      const content = escapeTelegramMarkdown(title ? `${title}\n\n${message}` : message);
      attempts.push(
        this.telegramDock.outbound.sendText({ channelId: target }, content)
          .then(() => ({ sink: 'telegram' as const, status: 'sent' as const, target }))
          .catch(error => this.recordFailure('telegram', error, sender.provenance)),
      );
    }

    if (this.discordDock && this.discordChannelId) {
      const target = `discord:${this.discordChannelId}`;
      const title = params.title?.trim();
      const content = title ? `**${escapeDiscordMarkdown(title)}**\n\n${message}` : message;
      attempts.push(
        // Discord channel ids carry no channel prefix, unlike Telegram's.
        this.discordDock.outbound.sendText({ channelId: this.discordChannelId }, content)
          .then(() => ({ sink: 'discord' as const, status: 'sent' as const, target }))
          .catch(error => this.recordFailure('discord', error, sender.provenance)),
      );
    }

    const deliveries = await Promise.all(attempts);
    this.recordUndelivered(deliveries, sender.provenance);
    if (deliveries.every(delivery => delivery.status === 'failed')) {
      throw new Error(
        `Operator alert delivery failed for every configured sink (${deliveries
          .map(delivery => `${delivery.sink}: ${delivery.error ?? 'unknown error'}`)
          .join('; ')})`,
      );
    }
    return { deliveries };
  }

  /**
   * Put an alert that some sink failed to deliver on the Garden's incident
   * timeline. The incident is itself alerted through this dispatcher; when that
   * alert fails, the escalation ledger already keeps it, and recording it here
   * would make a dead sink feed itself.
   */
  private recordUndelivered(deliveries: readonly OperatorAlertDelivery[], provenance: string): void {
    const failureCount = deliveries.filter(delivery => delivery.status === 'failed').length;
    if (failureCount === 0 || provenance === INCIDENT_ALERT_SENDER.provenance) return;
    const owner = { kind: 'system' } as const;
    const code = 'operator_alert_delivery_failed';
    // Not awaited: the incident path sends an alert of its own before it settles.
    void emitHealthEvent(this.healthEvents, {
      owner,
      severity: failureCount === deliveries.length ? 'critical' : 'degraded',
      code,
      correlationId: stableHealthConditionCorrelationId(code, owner),
      provenance: {
        process: 'gateway',
        component: 'operator_alerting',
        observerId: processObserverId(),
      },
      observedAtMs: Date.now(),
      evidence: { configuredSinkCount: deliveries.length, failureCount },
    }).catch((error: unknown) => {
      this.logger.error('Failed operator alert could not be recorded on the health plane', {
        error: toErrorMessage(error),
      });
    });
  }

  private recordFailure(
    sink: OperatorAlertSinkId,
    error: unknown,
    provenance: string,
  ): OperatorAlertDelivery {
    const message = toErrorMessage(error);
    this.logger.error('Operator alert sink delivery failed', {
      sink,
      provenance,
      error: message,
    });
    return { sink, status: 'failed', error: message };
  }
}

function escapeTelegramMarkdown(value: string): string {
  return value.replace(/([\\_*[\]`])/g, '\\$1');
}

function escapeDiscordMarkdown(value: string): string {
  return value.replace(/([\\_*~|`])/g, '\\$1');
}
