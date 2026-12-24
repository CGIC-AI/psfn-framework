import { hasExactKeys, isRecord, isRfc4122Uuid } from '../utils/types.js';

export interface HubDeviceAssertionExpectedBinding {
  deviceId: string;
  enrollmentVersion: number;
  enrollmentStatus: 'active' | 'revoked';
  companionId: string;
  sessionId: string;
  placeId?: string;
}

/**
 * A verified Hub device assertion from a `virtual_space` projection (the
 * Hub's world connector for Eidoverse, Virt-a-Mate, ...). Unlike a
 * `human_surface` admission it mints no attachment and no channel: the turn
 * keeps its ordinary satellite identity, and this snapshot only tells the
 * shared-device arbiter that the caller is a registered surface
 * (psfn-framework-rqm6t).
 */
export interface HubVirtualSpaceAdmission {
  kind: 'virtual_space';
  deviceId: string;
  enrollmentVersion: number;
  companionId: string;
  satelliteId: string;
  endpointId: string;
  sessionId: string;
  placeId?: string;
  jti: string;
  expiresAt: string;
}

export interface HubDevicePrincipal {
  kind: 'hub_device';
  issuer: string;
  keyId: string;
  deviceId: string;
  enrollmentVersion: number;
  enrollmentAssurance: 'device_credential';
  placeId?: string;
  audience: string;
  companionId: string;
  sessionId: string;
  issuedAt: Date;
  expiresAt: Date;
  jti: string;
}

/** JSON-safe form carried across the authenticated gateway-to-agent RPC. */
export interface HubDevicePrincipalSnapshot extends Omit<HubDevicePrincipal, 'issuedAt' | 'expiresAt'> {
  issuedAt: string;
  expiresAt: string;
}

/** The fleet human behind an attachment, as the gateway resolved them. */
export type AttachedHumanSnapshot = Readonly<{
  kind: 'human';
  principalId: string;
  companionId: string;
  providerSubject: Readonly<{ provider: 'discord'; subjectId: string }>;
  contact: Readonly<{ bindingId: string; contactId: string; bindingVersion: number }>;
  operator: Readonly<{
    grantId: string;
    role: 'owner' | 'admin' | 'member' | 'guest';
    grantVersion: number;
  }>;
  session: Readonly<{ recordId: string; authorityGeneration: number; globalAuthEpoch: number }>;
}>;

export interface HubDeviceAttachmentSnapshot {
  readonly attachmentId: string;
  readonly disposition: 'created' | 'retry' | 'guest_created' | 'human_detached';
  readonly deviceActor: Readonly<{
    kind: 'hub_device';
    principal: Readonly<HubDevicePrincipalSnapshot>;
    connectionId: string;
  }>;
  readonly actor: AttachedHumanSnapshot | Readonly<{
    kind: 'guest';
    companionId: string;
  }>;
  readonly channel: Readonly<{
    source: 'server';
    id: string;
    companionId: string;
  }>;
}

export function isHubDevicePrincipalSnapshot(value: unknown): value is HubDevicePrincipalSnapshot {
  return isRecord(value)
    && Object.keys(value).every(key => [
      'kind', 'issuer', 'keyId', 'deviceId', 'enrollmentVersion',
      'enrollmentAssurance', 'placeId', 'audience', 'companionId',
      'sessionId', 'issuedAt', 'expiresAt', 'jti',
    ].includes(key))
    && value.kind === 'hub_device'
    && typeof value.issuer === 'string'
    && typeof value.keyId === 'string'
    && typeof value.deviceId === 'string'
    && Number.isSafeInteger(value.enrollmentVersion)
    && value.enrollmentAssurance === 'device_credential'
    && (value.placeId === undefined || typeof value.placeId === 'string')
    && typeof value.audience === 'string'
    && typeof value.companionId === 'string'
    && typeof value.sessionId === 'string'
    && typeof value.issuedAt === 'string'
    && Number.isFinite(Date.parse(value.issuedAt))
    && typeof value.expiresAt === 'string'
    && Number.isFinite(Date.parse(value.expiresAt))
    && Date.parse(value.expiresAt) > Date.now()
    && typeof value.jti === 'string';
}

function isPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 1;
}

/**
 * `isAuthorityRecordId` checks the binding and grant ids, the one part that
 * differs between attachments: not every admitted human has durable rows there.
 */
export function isAttachedHumanSnapshot(
  actor: unknown,
  isAuthorityRecordId: (id: unknown) => boolean,
): actor is AttachedHumanSnapshot {
  return isRecord(actor)
    && actor.kind === 'human'
    && hasExactKeys(
      actor,
      ['kind', 'principalId', 'companionId', 'providerSubject', 'contact', 'operator', 'session'],
    )
    && isRfc4122Uuid(actor.principalId)
    && isRfc4122Uuid(actor.companionId)
    && isRecord(actor.providerSubject)
    && hasExactKeys(actor.providerSubject, ['provider', 'subjectId'])
    && actor.providerSubject.provider === 'discord'
    && typeof actor.providerSubject.subjectId === 'string'
    && /^[1-9][0-9]{16,19}$/u.test(actor.providerSubject.subjectId)
    && isRecord(actor.contact)
    && hasExactKeys(actor.contact, ['bindingId', 'contactId', 'bindingVersion'])
    && isAuthorityRecordId(actor.contact.bindingId)
    && typeof actor.contact.contactId === 'string'
    && actor.contact.contactId.length > 0
    && isPositiveInteger(actor.contact.bindingVersion)
    && isRecord(actor.operator)
    && hasExactKeys(actor.operator, ['grantId', 'role', 'grantVersion'])
    && isAuthorityRecordId(actor.operator.grantId)
    && ['owner', 'admin', 'member', 'guest'].includes(String(actor.operator.role))
    && isPositiveInteger(actor.operator.grantVersion)
    && isRecord(actor.session)
    && hasExactKeys(actor.session, ['recordId', 'authorityGeneration', 'globalAuthEpoch'])
    && isRfc4122Uuid(actor.session.recordId)
    && isPositiveInteger(actor.session.authorityGeneration)
    && isPositiveInteger(actor.session.globalAuthEpoch);
}

export function isHubDeviceAttachmentSnapshot(value: unknown): value is HubDeviceAttachmentSnapshot {
  if (!isRecord(value)
    || !hasExactKeys(value, ['attachmentId', 'disposition', 'deviceActor', 'actor', 'channel'])
    || !isRfc4122Uuid(value.attachmentId)
    || !['created', 'retry', 'guest_created', 'human_detached'].includes(String(value.disposition))
    || !isRecord(value.deviceActor)
    || !hasExactKeys(value.deviceActor, ['kind', 'principal', 'connectionId'])
    || value.deviceActor.kind !== 'hub_device'
    || !isHubDevicePrincipalSnapshot(value.deviceActor.principal)
    || typeof value.deviceActor.connectionId !== 'string'
    || value.deviceActor.connectionId.length === 0
    || !isRecord(value.channel)
    || !hasExactKeys(value.channel, ['source', 'id', 'companionId'])
    || value.channel.source !== 'server'
    || typeof value.channel.id !== 'string'
    || !/^hub-device:[0-9a-f]{64}$/u.test(value.channel.id)
    || !isRfc4122Uuid(value.channel.companionId)
    || !isRecord(value.actor)) return false;

  if (value.actor.kind === 'guest') {
    return hasExactKeys(value.actor, ['kind', 'companionId'])
      && isRfc4122Uuid(value.actor.companionId);
  }
  return isAttachedHumanSnapshot(value.actor, isRfc4122Uuid);
}
