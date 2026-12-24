import { describe, expect, it } from 'vitest';
import {
  companionUiThreadChannelId,
  isBrowserSessionAttachmentSnapshot,
  type BrowserSessionAttachmentSnapshot,
} from './browser-session-attachment.js';
import { isHubDeviceAttachmentSnapshot } from './hub-device-ingress.js';

const COMPANION = '11111111-1111-4111-8111-111111111111';
const OTHER_COMPANION = '22222222-2222-4222-8222-222222222222';
const PERSON = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_PERSON = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SESSION = '66666666-6666-4666-8666-666666666666';

function attachment(): BrowserSessionAttachmentSnapshot {
  return {
    deviceActor: {
      kind: 'browser_session',
      sessionRecordId: SESSION,
      connectionId: '77777777-7777-4777-8777-777777777777',
    },
    actor: {
      kind: 'human',
      principalId: PERSON,
      companionId: COMPANION,
      providerSubject: { provider: 'discord', subjectId: '100000000000000001' },
      contact: { bindingId: `roster-binding-${COMPANION}`, contactId: 'contact-person', bindingVersion: 1 },
      operator: { grantId: `roster-grant-${COMPANION}`, role: 'member', grantVersion: 1 },
      session: { recordId: SESSION, authorityGeneration: 1, globalAuthEpoch: 1 },
    },
    channel: { source: 'server', companionId: COMPANION, id: companionUiThreadChannelId(COMPANION, PERSON) },
  };
}

describe('Companion UI thread channel', () => {
  it('is one fixed address per person and companion', () => {
    // A changed derivation silently abandons every existing conversation, so
    // the value itself is pinned, not only its properties.
    expect(companionUiThreadChannelId(COMPANION, PERSON))
      .toBe('companion-ui-thread:c1602a32b3db4482b72e2c6880507bc7549c88b715214f0ff4f0b51a16e78782');
    expect(new Set([
      companionUiThreadChannelId(COMPANION, PERSON),
      companionUiThreadChannelId(COMPANION, OTHER_PERSON),
      companionUiThreadChannelId(OTHER_COMPANION, PERSON),
      companionUiThreadChannelId(PERSON, COMPANION),
    ]).size).toBe(4);
  });

  it('refuses ids that are not canonical, so one person cannot get two threads', () => {
    expect(() => companionUiThreadChannelId(COMPANION, PERSON.toUpperCase())).toThrow(/canonical/u);
    expect(() => companionUiThreadChannelId('companion', PERSON)).toThrow(/canonical/u);
    expect(() => companionUiThreadChannelId(COMPANION, '')).toThrow(/canonical/u);
  });
});

describe('browser session attachment', () => {
  it('accepts a signed-in person on their own thread', () => {
    expect(isBrowserSessionAttachmentSnapshot(attachment())).toBe(true);
  });

  it('never passes for a Hub device, and a Hub device never passes for it', () => {
    const browser = attachment();
    expect(isHubDeviceAttachmentSnapshot(browser)).toBe(false);
    expect(isHubDeviceAttachmentSnapshot({
      ...browser,
      attachmentId: '88888888-8888-4888-8888-888888888888',
      disposition: 'created',
      channel: { ...browser.channel, id: `hub-device:${'a'.repeat(64)}` },
    })).toBe(false);
    expect(isBrowserSessionAttachmentSnapshot({
      ...browser,
      deviceActor: { ...browser.deviceActor, kind: 'hub_device' },
    })).toBe(false);
    expect(isBrowserSessionAttachmentSnapshot({
      ...browser,
      channel: { ...browser.channel, id: `hub-device:${'a'.repeat(64)}` },
    })).toBe(false);
  });

  it('refuses a thread that belongs to another person or companion', () => {
    const browser = attachment();
    for (const id of [
      companionUiThreadChannelId(COMPANION, OTHER_PERSON),
      companionUiThreadChannelId(OTHER_COMPANION, PERSON),
      `companion-ui-thread:${'0'.repeat(64)}`,
      `api:${PERSON}`,
    ]) {
      expect(isBrowserSessionAttachmentSnapshot({ ...browser, channel: { ...browser.channel, id } })).toBe(false);
    }
    expect(isBrowserSessionAttachmentSnapshot({
      ...browser,
      actor: { ...browser.actor, companionId: OTHER_COMPANION },
    })).toBe(false);
  });

  it('refuses a guest, a second session, unknown keys and missing facts', () => {
    const browser = attachment();
    const { contact: _contact, ...withoutContact } = browser.actor;
    for (const forged of [
      { ...browser, actor: { kind: 'guest', companionId: COMPANION } },
      { ...browser, deviceActor: { ...browser.deviceActor, sessionRecordId: OTHER_PERSON } },
      { ...browser, deviceActor: { ...browser.deviceActor, connectionId: '' } },
      { ...browser, deviceActor: { ...browser.deviceActor, deviceId: 'office' } },
      { ...browser, disposition: 'created' },
      { ...browser, channel: { ...browser.channel, source: 'browser' } },
      { ...browser, channel: { ...browser.channel, companionId: OTHER_COMPANION } },
      { ...browser, channel: { ...browser.channel, label: 'Office' } },
      { ...browser, actor: withoutContact },
      { ...browser, actor: { ...browser.actor, contact: { ...browser.actor.contact, contactId: '' } } },
      { ...browser, actor: { ...browser.actor, operator: { ...browser.actor.operator, role: 'superuser' } } },
      null,
    ]) {
      expect(isBrowserSessionAttachmentSnapshot(forged)).toBe(false);
    }
  });
});
