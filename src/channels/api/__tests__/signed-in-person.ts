import { generateKeyPairSync, randomUUID } from 'node:crypto';
import {
  compileCompanionUiAction,
  companionUiDeviceFreeCeiling,
  type CompiledCompanionUiAction,
} from '../../../boundary/fleet-auth/companion-ui-action.js';
import {
  createGatewayRequestCapabilitySigner,
  createRequestCapabilityVerifier,
  type RequestCapabilityAuthContext,
  type RequestCapabilityAuthorityVersions,
  type RequestCapabilityParentBinding,
  type RequestCapabilityVerifier,
} from '../../../boundary/fleet-auth/request-capability.js';
import {
  companionUiThreadChannelId,
  type BrowserSessionAttachmentSnapshot,
} from '../../../shared/contracts/browser-session-attachment.js';
import type { CompanionId } from '../../../shared/routing/companion-id.js';

/** Somebody who signed in to the app with a Discord account that is bound to a contact. */
export interface SignedInPerson {
  principalId: string;
  discordUserId: string;
  contactId: string;
}

export interface SignedBrowserFrame {
  compiled: CompiledCompanionUiAction;
  operatorToken: string;
  /** What the gateway hands the agent beside the frame. */
  signed: {
    token: string;
    requestId: string;
    decisionId: string;
    versions: RequestCapabilityAuthorityVersions;
    parent: RequestCapabilityParentBinding;
    rawBodyBase64Url: string;
  };
}

/** The gateway's side of a signed-in page: the attachment of a person, and a signature on each of the page's frames. */
export function createSignedInPages(companionId: CompanionId): {
  verifier: RequestCapabilityVerifier;
  attachment(person: SignedInPerson): BrowserSessionAttachmentSnapshot;
  sign(
    person: SignedInPerson,
    resource: string,
    body: Record<string, unknown>,
    signedFor?: Partial<RequestCapabilityAuthContext>,
    signedVersions?: Partial<RequestCapabilityAuthorityVersions>,
  ): SignedBrowserFrame;
} {
  const keys = generateKeyPairSync('ed25519');
  const signer = createGatewayRequestCapabilitySigner({
    issuer: 'fleet-auth', kid: 'agent-key', ttlSeconds: 30,
    privateKeyPem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  });
  const verifier = createRequestCapabilityVerifier({
    issuer: 'fleet-auth', maxTtlSeconds: 30,
    keys: [{
      issuer: 'fleet-auth', kid: 'agent-key',
      publicKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      notBefore: '2025-01-01T00:00:00.000Z', notAfter: '2099-01-01T00:00:00.000Z', status: 'active',
    }],
  });

  const attachment = (person: SignedInPerson): BrowserSessionAttachmentSnapshot => {
    const recordId = '66666666-6666-4666-8666-666666666666';
    return {
      deviceActor: {
        kind: 'browser_session', sessionRecordId: recordId, connectionId: '77777777-7777-4777-8777-777777777777',
      },
      actor: {
        kind: 'human', principalId: person.principalId, companionId,
        providerSubject: { provider: 'discord', subjectId: person.discordUserId },
        contact: {
          bindingId: '44444444-4444-4444-8444-444444444444', contactId: person.contactId, bindingVersion: 1,
        },
        operator: { grantId: '55555555-5555-4555-8555-555555555555', role: 'member', grantVersion: 1 },
        session: { recordId, authorityGeneration: 1, globalAuthEpoch: 1 },
      },
      channel: { source: 'server', companionId, id: companionUiThreadChannelId(companionId, person.principalId) },
    };
  };

  return {
    verifier,
    attachment,
    sign(person, resource, body, signedFor = {}, signedVersions = {}) {
      const raw = Buffer.from(JSON.stringify({
        schemaVersion: 1, requestId: 'browser-chosen-id',
        action: resource.endsWith('.history') || resource.endsWith('.list') ? 'companion.read' : 'companion.interact',
        resource, body,
      }));
      const compiled = compileCompanionUiAction(
        raw, companionId, companionUiDeviceFreeCeiling({ hears: true, speaks: false }),
      );
      const { target } = compiled;
      const { actor } = attachment(person);
      const versions = {
        authorityGeneration: 1, globalAuthEpoch: 1, sessionAuthnVersion: 1,
        sessionAuthzVersion: 1, bindingVersion: 1, grantVersion: 1, policyVersion: 1,
        ...signedVersions,
      };
      const authContext: RequestCapabilityAuthContext = {
        principalId: actor.principalId, provider: 'discord',
        providerSubjectId: actor.providerSubject.subjectId, companionId,
        contactBindingId: actor.contact.bindingId, contactId: actor.contact.contactId,
        operatorGrantId: actor.operator.grantId, role: actor.operator.role,
        sessionRecordId: actor.session.recordId, sessionAssurance: 'oauth', fleetAccessMode: 'multi_admin',
        authorizationEventId: randomUUID(), resolvedAt: new Date().toISOString(),
        ...signedFor,
      };
      const parentInput = { target, requestId: randomUUID(), decisionId: randomUUID(), versions };
      const operatorToken = signer.signOperator({ ...parentInput, authContext });
      const verifiedParent = verifier.verifyOperator({ token: operatorToken, ...parentInput });
      const parent = {
        audience: verifiedParent.audience as `operator:${string}`,
        requestId: verifiedParent.requestId, decisionId: verifiedParent.decisionId,
        jti: verifiedParent.jti, targetDigest: verifiedParent.targetDigest,
      };
      const child = { target, requestId: randomUUID(), decisionId: randomUUID(), versions, parent };
      return {
        compiled,
        operatorToken,
        signed: {
          token: signer.signAgent({ ...child, authContext }),
          requestId: child.requestId, decisionId: child.decisionId, versions, parent,
          rawBodyBase64Url: raw.toString('base64url'),
        },
      };
    },
  };
}
