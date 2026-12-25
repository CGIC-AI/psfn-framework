import { describe, expect, it } from 'vitest';
import { contactChannelName } from './contact-channel-name';

describe('the name of a contact\'s channel', () => {
  it('is readable for the app, and unchanged for every other one', () => {
    expect(contactChannelName('companion-ui')).toBe('Companion app');
    for (const channel of ['discord', 'api:hermes', 'telegram']) expect(contactChannelName(channel)).toBe(channel);
  });
});
