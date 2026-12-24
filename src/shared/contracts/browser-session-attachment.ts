import { createHash } from 'node:crypto';
import { hasExactKeys, isBoundedString, isRecord, isRfc4122Uuid } from '../utils/types.js';
import {
  isAttachedHumanSnapshot,
  type AttachedHumanSnapshot,
  type HubDeviceAttachmentSnapshot,
} from './hub-device-ingress.js';

export const COMPANION_UI_THREAD_CHANNEL_PREFIX = 'companion-ui-thread:';

/** Changing this label gives every person a new, empty thread. */
const THREAD_DERIVATION_LABEL = 'psfn.companion-ui-thread.v1';

/**
 * The durable channel of one person talking to one companion in their own
 * browser. Gateway and agent both derive it from the authenticated ids, so
 * nothing a browser sends can name or influence it.
 */
export function companionUiThreadChannelId(companionId: string, principalId: string): string {
  if (!isRfc4122Uuid(companionId) || !isRfc4122Uuid(principalId)) {
    throw new Error('A Companion UI thread needs canonical companion and principal ids');
  }
  const digest = createHash('sha256')
    .update(`${THREAD_DERIVATION_LABEL}\0${companionId}\0${principalId}`)
    .digest('hex');
  return `${COMPANION_UI_THREAD_CHANNEL_PREFIX}${digest}`;
}

/**
 * A signed-in human whose browser is connected straight to the gateway. There
 * is no enrolled device behind it, so it never stands in for a Hub attachment.
 */
export interface BrowserSessionAttachmentSnapshot {
  readonly deviceActor: Readonly<{
    kind: 'browser_session';
    sessionRecordId: string;
    connectionId: string;
  }>;
  readonly actor: AttachedHumanSnapshot;
  readonly channel: Readonly<{
    source: 'server';
    id: string;
    companionId: string;
  }>;
}

/** Whoever stands behind a fleet Companion UI socket. */
export type CompanionUiAttachmentSnapshot =
  | HubDeviceAttachmentSnapshot
  | BrowserSessionAttachmentSnapshot;

/** Also recomputes the channel: an attachment on anybody else's thread is not valid. */
export function isBrowserSessionAttachmentSnapshot(
  value: unknown,
): value is BrowserSessionAttachmentSnapshot {
  return isRecord(value)
    && hasExactKeys(value, ['deviceActor', 'actor', 'channel'])
    // A rostered account is admitted without durable binding and grant rows.
    && isAttachedHumanSnapshot(value.actor, isBoundedString)
    && isRecord(value.deviceActor)
    && hasExactKeys(value.deviceActor, ['kind', 'sessionRecordId', 'connectionId'])
    && value.deviceActor.kind === 'browser_session'
    && value.deviceActor.sessionRecordId === value.actor.session.recordId
    && isRfc4122Uuid(value.deviceActor.connectionId)
    && isRecord(value.channel)
    && hasExactKeys(value.channel, ['source', 'id', 'companionId'])
    && value.channel.source === 'server'
    && value.channel.companionId === value.actor.companionId
    && value.channel.id === companionUiThreadChannelId(value.actor.companionId, value.actor.principalId);
}
