import type { ContactStorePort } from '../../core/contacts/contact-store-port.js';
import type { Contact, ContactIdentityLinkResult } from '../../core/contacts/types.js';
import type { ChannelType } from '../../shared/contracts/channel-types.js';
import type { AttachedHumanSnapshot } from '../../shared/contracts/hub-device-ingress.js';
import type { NotifyNtfyParams } from '../../shared/contracts/notification-port.js';
import { createComponentLogger } from '../../shared/logger.js';
import { toErrorMessage } from '../../shared/utils/errors.js';
import type { ApiRuntimeError } from './types.js';

const log = createComponentLogger('SignedInContact');

const APP_CHANNEL: ChannelType = 'companion-ui';

/** Why a new link leaves it to the operator to join the app with the contact's other channels. */
type Doubt = 'other_discord_account' | 'other_sign_in' | 'taken_off_before';

/**
 * Makes the app an identity of the contact a sign-in is bound to, once, when
 * that person first speaks through it. From then on it belongs to the operator:
 * what they untick in the Garden stays unticked.
 *
 * A sign-in whose contact does not exist, or whose app identity belongs to
 * another contact, is refused. A link is never moved from here, because the
 * wrong person would then read somebody's private messages. For the same reason
 * a sign-in that may be somebody else's is linked without the mark.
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
        return this.refuse(human, {
          status: 404,
          type: 'identity_claim_contact_not_found',
          message: `Canonical contact ${contactId} was not found`,
        }, `The account is bound to the contact ${contactId}, which does not exist here. Bind it to one that does.`);
      case 'identity_conflict':
        return this.refuse(human, {
          status: 409,
          type: 'identity_claim_conflict',
          message: `The app identity of this sign-in is linked to another contact than ${contactId}`,
        }, `The account is bound to the contact ${contactId}, but its app identity is linked to another one. `
          + 'Unlink it there, or bind the account to that contact.');
    }
  }

  private async link(
    contactStore: ContactStorePort,
    human: AttachedHumanSnapshot,
  ): Promise<ContactIdentityLinkResult> {
    const { principalId, contact: { contactId } } = human;
    const contact = await contactStore.getById(contactId);
    if (!contact) return 'contact_not_found';
    if (contact.archivedAt) {
      // It has given its identities back, to the contact it was merged into or to nobody, and gets no new one.
      return await contactStore.getByChannelIdentity(APP_CHANNEL, principalId)
        ? 'identity_conflict'
        : 'already_linked';
    }
    if (contact.channels?.some(link => link.channel === APP_CHANNEL && link.userId === principalId)) {
      return 'already_linked';
    }
    const doubt = await this.findDoubt(contactStore, contact, human);
    const result = await contactStore.linkChannelIdentity(
      contactId,
      APP_CHANNEL,
      principalId,
      { privacyLevel: 'private', bonded: doubt === undefined },
      'app-sign-in',
    );
    if (result === 'linked' && doubt) this.reportDoubt(human, doubt);
    return result;
  }

  private async findDoubt(
    contactStore: ContactStorePort,
    { channels = [] }: Contact,
    { principalId, providerSubject, contact: { contactId } }: AttachedHumanSnapshot,
  ): Promise<Doubt | undefined> {
    const onDiscord = channels.filter(link => link.channel === 'discord');
    if (onDiscord.length > 0 && !onDiscord.some(link => link.userId === providerSubject.subjectId)) {
      return 'other_discord_account';
    }
    if (channels.some(link => link.channel === APP_CHANNEL)) return 'other_sign_in';
    const takenOff = await contactStore.listMutationAuditEntries({ contactId, field: 'channel_link', limit: 200 });
    return takenOff.some(({ oldValue }) => oldValue?.includes(principalId)) ? 'taken_off_before' : undefined;
  }

  private reportDoubt({ principalId, contact: { contactId } }: AttachedHumanSnapshot, reason: Doubt): void {
    log.warn('The app of a signed-in person stays apart from their other channels until the operator joins them', {
      reason,
      principalId,
      contactId,
    });
    if (reason !== 'other_discord_account') return;
    this.tellOperator(`${reason}:${principalId}:${contactId}`, 'App sign-in with another Discord account', [
      `The account ${principalId} speaks in the app as the contact ${contactId}, `
        + 'but it signed in with a Discord account that this contact does not have.',
      'If it belongs to somebody else, bind it to their contact. If both accounts belong to this person, '
        + 'mark the app of the contact as "Cross-channel capable". Until then it shows nothing of their other channels.',
    ]);
  }

  private refuse(human: AttachedHumanSnapshot, failure: ApiRuntimeError, repair: string): ApiRuntimeError {
    const { principalId, contact: { contactId } } = human;
    log.error('A signed-in person has no contact here; their message is refused', {
      reason: failure.type,
      principalId,
      contactId,
    });
    this.tellOperator(`${failure.type}:${principalId}:${contactId}`, 'App sign-in without a contact', [
      `Everything the signed-in account ${principalId} writes in the app is refused.`,
      repair,
    ]);
    return failure;
  }

  /** One notice for a broken binding, however often the person tries. */
  private tellOperator(binding: string, title: string, message: readonly string[]): void {
    if (!this.notifyOperator || this.reported.has(binding)) return;
    this.reported.add(binding);
    this.notifyOperator({
      sender: { kind: 'system', provenance: 'system.contacts.unlinked_sign_in' },
      title,
      priority: 4,
      idempotencyKey: `unlinked-sign-in:${binding}`,
      message: [...message, 'Contacts and their identities: /contacts in the Garden.'].join('\n'),
    }).catch((error: unknown) => {
      this.reported.delete(binding);
      log.error('Could not tell the operator about the binding of a sign-in', { error: toErrorMessage(error) });
    });
  }
}
