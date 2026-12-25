import type { ContactStorePort } from '../../core/contacts/contact-store-port.js';
import type { ContactIdentityLinkResult } from '../../core/contacts/types.js';
import type { ChannelType } from '../../shared/contracts/channel-types.js';
import type { AttachedHumanSnapshot } from '../../shared/contracts/hub-device-ingress.js';
import type { NotifyNtfyParams } from '../../shared/contracts/notification-port.js';
import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import type { ApiRuntimeError } from './types.js';

const log = createComponentLogger('SignedInContact');

const APP_CHANNEL: ChannelType = 'companion-ui';

/**
 * Makes the app an identity of the contact a sign-in is bound to, once, when
 * that person first speaks through it. From then on it belongs to the operator:
 * what they untick in the Garden stays unticked.
 *
 * A sign-in whose contact does not exist, or whose app identity belongs to
 * another contact, is refused. A link is never moved from here, because the
 * wrong person would then read somebody's private messages.
 */
export class SignedInContacts {
  /** Broken bindings the operator was told about. */
  private readonly reported = new Set<string>();

  constructor(
    private readonly contactStore: ContactStorePort | null,
    private readonly notifyOperator: ((notice: NotifyNtfyParams) => Promise<unknown>) | null,
  ) {}

  /** Why the message of this person is refused, or null when they speak as their contact. */
  async refusal(human: AttachedHumanSnapshot): Promise<ApiRuntimeError | null> {
    if (!this.contactStore) {
      return {
        status: 503,
        type: 'identity_claim_unavailable',
        message: 'A signed-in person cannot be resolved because contact store is not configured',
      };
    }
    const { contactId } = human.contact;
    switch (await this.link(this.contactStore, human)) {
      case 'linked':
      case 'already_linked':
        return null;
      case 'contact_not_found':
        return this.report(human, {
          status: 404,
          type: 'identity_claim_contact_not_found',
          message: `Canonical contact ${contactId} was not found`,
        }, `The account is bound to the contact ${contactId}, which does not exist here. Bind it to one that does.`);
      case 'identity_conflict':
        return this.report(human, {
          status: 409,
          type: 'identity_claim_conflict',
          message: `The app identity of this sign-in is linked to another contact than ${contactId}`,
        }, `The account is bound to the contact ${contactId}, but its app identity is linked to another one. `
          + 'Unlink it there, or bind the account to that contact.');
    }
  }

  private async link(
    contactStore: ContactStorePort,
    { principalId, contact: { contactId } }: AttachedHumanSnapshot,
  ): Promise<ContactIdentityLinkResult> {
    const contact = await contactStore.getById(contactId);
    if (!contact) return 'contact_not_found';
    // An archived contact has given its identities back and gets no new one.
    if (contact.archivedAt || contact.channels?.some(link => (
      link.channel === APP_CHANNEL && link.userId === principalId
    ))) return 'already_linked';
    return await contactStore.linkChannelIdentity(
      contactId,
      APP_CHANNEL,
      principalId,
      { privacyLevel: 'private', bonded: true },
      'app-sign-in',
    );
  }

  /** One notice for a broken binding, however often the person tries. */
  private report(human: AttachedHumanSnapshot, failure: ApiRuntimeError, repair: string): ApiRuntimeError {
    const { principalId, contact: { contactId } } = human;
    log.error('A signed-in person has no contact here; their message is refused', {
      reason: failure.type,
      principalId,
      contactId,
    });
    const binding = `${failure.type}:${principalId}:${contactId}`;
    if (!this.notifyOperator || this.reported.has(binding)) return failure;
    this.reported.add(binding);
    this.notifyOperator({
      sender: { kind: 'system', provenance: 'system.contacts.unlinked_sign_in' },
      title: 'App sign-in without a contact',
      priority: 4,
      idempotencyKey: `unlinked-sign-in:${binding}`,
      message: [
        `Everything the signed-in account ${principalId} writes in the app is refused.`,
        repair,
        'Contacts and their identities: /contacts in the Garden.',
      ].join('\n'),
    }).catch((error: unknown) => {
      this.reported.delete(binding);
      log.error('Could not tell the operator about a sign-in without a contact', { error: toErrorMessage(error) });
    });
    return failure;
  }
}
