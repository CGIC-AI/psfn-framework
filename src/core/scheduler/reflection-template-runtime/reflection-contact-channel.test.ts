import { describe, expect, it } from 'vitest';
import { fromPartial } from '@total-typescript/shoehorn';
import type { Contact } from '../../contacts/types.js';
import { resolveReflectionContactChannelId } from './reflection-contact-channel.js';

function contactSeenOn(lastSeen: Record<string, string>): Contact {
  return fromPartial({
    conversationChannels: Object.entries(lastSeen).map(([channelId, seen]) => ({ channelId, lastSeen: seen })),
  });
}

describe('the channel a reflection about a contact looks at', () => {
  it('is the one the contact used last, whatever its id', () => {
    expect(resolveReflectionContactChannelId(contactSeenOn({
      '200000000000000002': '2026-01-01T10:00:00.000Z',
      'companion-ui-thread:robin': '2026-01-05T10:00:00.000Z',
    }), 'reflection')).toBe('companion-ui-thread:robin');
    expect(resolveReflectionContactChannelId(contactSeenOn({
      '200000000000000002': '2026-01-05T10:00:00.000Z',
      'companion-ui-thread:robin': '2026-01-01T10:00:00.000Z',
    }), 'reflection')).toBe('200000000000000002');
  });

  it('is the reflection\'s own when the contact was seen nowhere', () => {
    expect(resolveReflectionContactChannelId(null, 'reflection')).toBe('reflection');
    expect(resolveReflectionContactChannelId(contactSeenOn({}), 'reflection')).toBe('reflection');
  });
});
