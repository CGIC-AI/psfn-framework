import { describe, expect, it, vi } from 'vitest';
import type { ContactStorePort } from '../../core/contacts/contact-store-port.js';
import type { NotifyNtfyParams } from '../../shared/contracts/notification-port.js';
import { createCompanionId } from '../../shared/routing/companion-id.js';
import { createTestPostgresContactStore } from '../../test-support/postgres-contact-store.js';
import { createSignedInPages } from './__tests__/signed-in-person.js';
import { SignedInContacts } from './signed-in-contact.js';

const PRINCIPAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DISCORD_USER = '100000000000000001';
const pages = createSignedInPages(createCompanionId('11111111-1111-4111-8111-111111111111'));

function signedInAs(contactId: string, person: { principalId?: string; discordUserId?: string } = {}) {
  return pages.attachment({ principalId: PRINCIPAL, discordUserId: DISCORD_USER, contactId, ...person }).actor;
}

async function setUp(notifyOperator: ((notice: NotifyNtfyParams) => Promise<unknown>) | null = null) {
  const { pool, store } = await createTestPostgresContactStore();
  const { id: contactId } = await store.upsert({ displayName: 'Robin', discordUserId: DISCORD_USER });
  return {
    store,
    contactId,
    signIns: new SignedInContacts(store, notifyOperator),
    appLinks: async () => (await store.getById(contactId))?.channels?.filter(link => link.channel === 'companion-ui'),
    /** What the store is asked, by the first word of each statement. */
    async statements(run: () => Promise<unknown>): Promise<string[]> {
      const query = vi.spyOn(pool, 'query');
      await run();
      const asked = query.mock.calls.map(([text]) => text.trim().split(/\s/u)[0]!.toUpperCase());
      query.mockRestore();
      return asked;
    },
  };
}

describe('the first message of a signed-in person', () => {
  it('makes the app a private, bonded identity of their contact, once', async () => {
    const { store, contactId, signIns, appLinks, statements } = await setUp();

    expect(await signIns.refusal(signedInAs(contactId))).toBeNull();
    expect(await appLinks()).toEqual([
      expect.objectContaining({ userId: PRINCIPAL, privacyLevel: 'private', bonded: true }),
    ]);
    expect(await store.listMutationAuditEntries({ contactId, field: 'channel_bond' })).toEqual([
      expect.objectContaining({ actor: 'app-sign-in' }),
    ]);

    // Later messages load the contact and nothing else.
    const loading = await statements(async () => await store.getById(contactId));
    expect(await statements(async () => await signIns.refusal(signedInAs(contactId)))).toEqual(loading);
    expect(new Set(loading)).toEqual(new Set(['SELECT']));
  });

  it('leaves the flag as the operator set it', async () => {
    const { store, contactId, signIns, appLinks } = await setUp();
    await signIns.refusal(signedInAs(contactId));
    await store.setChannelBonding(contactId, 'companion-ui', PRINCIPAL, false, 'admin:api');

    // Also after a restart, when nothing but the contact itself remembers the first message.
    expect(await new SignedInContacts(store, null).refusal(signedInAs(contactId))).toBeNull();
    expect((await appLinks())?.map(link => link.bonded === true)).toEqual([false]);
  });

  it('gives an archived contact no new identity', async () => {
    const { store, contactId, signIns, appLinks } = await setUp();
    await store.archiveContact(contactId);

    expect(await signIns.refusal(signedInAs(contactId))).toBeNull();
    expect(await appLinks() ?? []).toEqual([]);
  });
});

describe('the mark that joins the app with other channels', () => {
  it('is not set for a second sign-in of the same contact', async () => {
    const { contactId, signIns, appLinks } = await setUp();
    const second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await signIns.refusal(signedInAs(contactId));

    expect(await signIns.refusal(signedInAs(contactId, { principalId: second }))).toBeNull();
    expect((await appLinks())?.map(link => [link.userId, link.bonded === true])).toEqual([
      [PRINCIPAL, true], [second, false],
    ]);
  });

  it('is not set again for an app the operator has taken off the contact', async () => {
    const { store, contactId, signIns, appLinks } = await setUp();
    await signIns.refusal(signedInAs(contactId));
    await store.unlinkChannelIdentity(contactId, 'companion-ui', PRINCIPAL, 'admin:api');

    expect(await signIns.refusal(signedInAs(contactId))).toBeNull();
    expect((await appLinks())?.map(link => link.bonded === true)).toEqual([false]);
  });

  it('is not set when the sign-in proves another Discord account than the contact has, and the operator is told', async () => {
    const notify = vi.fn(async (_notice: NotifyNtfyParams) => undefined);
    const { contactId, signIns, appLinks } = await setUp(notify);
    const human = signedInAs(contactId, { discordUserId: '100000000000000009' });

    expect(await signIns.refusal(human)).toBeNull();
    expect(await signIns.refusal(human)).toBeNull();
    expect((await appLinks())?.map(link => link.bonded === true)).toEqual([false]);
    expect(notify).toHaveBeenCalledOnce();
    expect(notify.mock.calls[0]?.[0].message).toContain(contactId);
  });

  it('is set when the contact has no Discord account to compare with', async () => {
    const { store, signIns } = await setUp();
    const { id } = await store.upsert({ displayName: 'Kim' });

    expect(await signIns.refusal(signedInAs(id))).toBeNull();
    expect((await store.getById(id))?.channels).toEqual([
      expect.objectContaining({ channel: 'companion-ui', bonded: true }),
    ]);
  });
});

describe('a sign-in bound to the wrong contact', () => {
  it('is refused when the contact does not exist, with one notice to the operator', async () => {
    const notify = vi.fn(async (_notice: NotifyNtfyParams) => undefined);
    const { signIns } = await setUp(notify);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await signIns.refusal(signedInAs('nobody'))).toMatchObject({
        status: 404, type: 'identity_claim_contact_not_found',
      });
    }
    expect(notify).toHaveBeenCalledOnce();
    expect(notify.mock.calls[0]?.[0]).toMatchObject({
      title: 'App sign-in without a contact',
      message: expect.stringContaining(PRINCIPAL),
    });
  });

  it('is refused when its app identity belongs to somebody else, and moves nothing', async () => {
    const notify = vi.fn(async (_notice: NotifyNtfyParams) => undefined);
    const { store, contactId, signIns, appLinks } = await setUp(notify);
    const other = await store.upsert({ displayName: 'Kim' });
    await store.linkChannelIdentity(other.id, 'companion-ui', PRINCIPAL, { privacyLevel: 'private' });

    expect(await signIns.refusal(signedInAs(contactId))).toMatchObject({
      status: 409, type: 'identity_claim_conflict',
    });
    expect(await signIns.refusal(signedInAs(contactId))).toMatchObject({ status: 409 });
    expect((await store.getByChannelIdentity('companion-ui', PRINCIPAL))?.id).toBe(other.id);
    expect(await appLinks() ?? []).toEqual([]);
    expect(notify).toHaveBeenCalledOnce();
  });

  it('is refused when its contact was merged into another one, which has the app identity now', async () => {
    const notify = vi.fn(async (_notice: NotifyNtfyParams) => undefined);
    const { store, contactId, signIns } = await setUp(notify);
    const { id: kept } = await store.upsert({ displayName: 'Robin R.' });
    await signIns.refusal(signedInAs(contactId));
    await store.mergeContacts(contactId, kept);

    expect(await signIns.refusal(signedInAs(contactId))).toMatchObject({
      status: 409, type: 'identity_claim_conflict',
    });
    expect((await store.getByChannelIdentity('companion-ui', PRINCIPAL))?.id).toBe(kept);
    expect(notify).toHaveBeenCalledOnce();
  });

  it('is reported again when the notice could not be sent', async () => {
    const notify = vi.fn(async (_notice: NotifyNtfyParams): Promise<unknown> => undefined);
    notify.mockRejectedValueOnce(new Error('the notification service is away'));
    const { signIns } = await setUp(notify);

    await signIns.refusal(signedInAs('nobody'));
    await vi.waitFor(async () => {
      await signIns.refusal(signedInAs('nobody'));
      expect(notify).toHaveBeenCalledTimes(2);
    });
    await signIns.refusal(signedInAs('nobody'));
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('cannot be checked without a contact store', async () => {
    const none: ContactStorePort | null = null;
    expect(await new SignedInContacts(none, null).refusal(signedInAs('nobody'))).toMatchObject({
      status: 503, type: 'identity_claim_unavailable',
    });
  });
});
