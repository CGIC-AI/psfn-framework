import { describe, expect, it } from 'vitest';
import { createDmConversationScope, createGroupConversationScope } from '../../../core/session/conversation-scope.js';
import type { PurrMemory, RetrievalAccessScope } from '../types.js';
import { evaluateRetrievalAccessDecision } from './access.js';

const PRIMARY_CONTACT_ID = 'contact-primary';
const PRIMARY_DM_ID = 'discord:dm:primary';
const COMPANION_SELF_ACCESS_SCOPES = [
  'companion_self_creation',
  'companion_self_reflection',
] satisfies readonly RetrievalAccessScope[];
const NON_SELF_ACCESS_CASES = [
  { label: 'channel participant', accessScope: 'channel_participant' },
  { label: 'ambiguous caller', accessScope: undefined },
] satisfies readonly Array<{
  label: string;
  accessScope: RetrievalAccessScope | undefined;
}>;

function memory(
  overrides: Partial<Pick<
    PurrMemory,
    | 'sensitivity'
    | 'contactId'
    | 'consentFlags'
    | 'tags'
    | 'provenance'
    | 'scopeRef'
    | 'scopeTags'
  >> = {},
): Pick<
  PurrMemory,
  | 'sensitivity'
  | 'contactId'
  | 'consentFlags'
  | 'tags'
  | 'provenance'
  | 'scopeRef'
  | 'scopeTags'
> {
  return {
    sensitivity: 'personal',
    tags: [],
    ...overrides,
  };
}

function primaryDmOptions() {
  return {
    trustLevel: 'primary' as const,
    channelPrivacy: 'private' as const,
    broadcast: false,
    canonicalContactId: PRIMARY_CONTACT_ID,
    roomVisibility: {
      currentChannelId: PRIMARY_DM_ID,
      conversationScope: createDmConversationScope({ channelId: PRIMARY_DM_ID, contact: { contactId: PRIMARY_CONTACT_ID } }),
      canonicalContactRoomIds: new Set([PRIMARY_DM_ID]),
    },
  };
}

describe('evaluateRetrievalAccessDecision participant-aware DM access', () => {
  it.each([
    ['voice', 'voice:retired-session'],
    ['telegram', 'telegram:retired-session'],
    ['satellite', 'satellite:retired-session'],
  ])('allows the primary partner to recall their memory from an unlisted %s channel', (_kind, channelId) => {
    const decision = evaluateRetrievalAccessDecision(
      memory({
        contactId: PRIMARY_CONTACT_ID,
        provenance: { channelId },
      }),
      primaryDmOptions(),
    );

    expect(decision).toEqual({ allowed: true });
  });

  it('allows a true unbound non-intimate self-memory in the primary partner DM', () => {
    const decision = evaluateRetrievalAccessDecision(
      memory(),
      primaryDmOptions(),
    );

    expect(decision).toEqual({ allowed: true });
  });

  it('blocks an unbound intimate group-room memory in the primary partner DM', () => {
    const decision = evaluateRetrievalAccessDecision(
      memory({
        sensitivity: 'intimate',
        provenance: { channelId: 'discord:guild:shared-room' },
        scopeRef: { kind: 'conversation', id: 'discord:guild:shared-room' },
      }),
      primaryDmOptions(),
    );

    expect(decision).toEqual({
      allowed: false,
      rejectionKind: 'room_visibility',
      withheldReason: 'room_visibility.blocked',
    });
  });

  it('fails closed on conflicting room provenance before the primary DM exemption', () => {
    const decision = evaluateRetrievalAccessDecision(
      memory({
        contactId: PRIMARY_CONTACT_ID,
        provenance: { channelId: 'discord:guild:source-room' },
        scopeRef: { kind: 'conversation', id: 'discord:guild:conflicting-room' },
      }),
      primaryDmOptions(),
    );

    expect(decision).toEqual({
      allowed: false,
      rejectionKind: 'room_visibility',
      withheldReason: 'room_visibility.blocked',
    });
  });

  it('never exposes a DM-origin memory in a group room', () => {
    const decision = evaluateRetrievalAccessDecision(
      memory({
        contactId: PRIMARY_CONTACT_ID,
        provenance: { channelId: PRIMARY_DM_ID },
      }),
      {
        trustLevel: 'primary',
        channelPrivacy: 'invite_only',
        broadcast: false,
        canonicalContactId: PRIMARY_CONTACT_ID,
        roomVisibility: {
          currentChannelId: 'discord:guild:shared-room',
          conversationScope: createGroupConversationScope({ channelId: 'discord:guild:shared-room' }),
        },
      },
    );

    expect(decision).toEqual({
      allowed: false,
      rejectionKind: 'room_visibility',
      withheldReason: 'room_visibility.blocked',
    });
  });

  it('keeps another contact\'s intimate memory out of the primary partner\'s DM', () => {
    const decision = evaluateRetrievalAccessDecision(
      memory({
        sensitivity: 'intimate',
        contactId: 'contact-other',
        provenance: { channelId: PRIMARY_DM_ID },
      }),
      primaryDmOptions(),
    );

    expect(decision).toEqual({
      allowed: false,
      rejectionKind: 'contact_scope',
      withheldReason: 'contact_scope.high_intimacy',
    });
  });

  it('does not use subject ownership to leak another contact\'s private DM', () => {
    const decision = evaluateRetrievalAccessDecision(
      memory({
        contactId: PRIMARY_CONTACT_ID,
        provenance: {
          channelId: 'discord:dm:other',
          sourceContactId: 'contact-other',
          subjectContactId: PRIMARY_CONTACT_ID,
        },
      }),
      primaryDmOptions(),
    );

    expect(decision).toEqual({
      allowed: false,
      rejectionKind: 'room_visibility',
      withheldReason: 'room_visibility.blocked',
    });
  });

  it.each(['intimate', 'confidential'] as const)(
    'allows the primary partner in a private DM to access %s companion_self self-experiences (d5e0p.28)',
    (sensitivity) => {
      const selfExperience = memory({
        sensitivity,
        tags: ['self_directed', 'self_experience'],
        provenance: { actor: 'companion', subjectScope: 'companion_internal' },
      });

      expect(evaluateRetrievalAccessDecision(selfExperience, primaryDmOptions())).toEqual({
        allowed: true,
      });

      // Non-primary DM viewer stays strictly blocked.
      expect(evaluateRetrievalAccessDecision(selfExperience, {
        trustLevel: 'trusted',
        channelPrivacy: 'private',
        broadcast: false,
        canonicalContactId: 'contact-friend',
        roomVisibility: {
          currentChannelId: 'discord:dm:friend',
          conversationScope: createDmConversationScope({
            channelId: 'discord:dm:friend',
            contact: { contactId: 'contact-friend' },
          }),
          canonicalContactRoomIds: new Set(['discord:dm:friend']),
        },
      }).allowed).toBe(false);

      // Group room viewer (even primary) stays strictly blocked.
      expect(evaluateRetrievalAccessDecision(selfExperience, {
        trustLevel: 'primary',
        channelPrivacy: 'invite_only',
        broadcast: false,
        canonicalContactId: PRIMARY_CONTACT_ID,
        roomVisibility: {
          currentChannelId: 'discord:guild:shared-room',
          conversationScope: createGroupConversationScope({
            channelId: 'discord:guild:shared-room',
          }),
        },
      }).allowed).toBe(false);
    },
  );

  it.each([
    { madeIn: 'today\'s session of their other own channel', roomId: 'messages:session:today', allowed: true },
    { madeIn: 'a session of it the owner has reset', roomId: 'messages:session:earlier', allowed: false },
    { madeIn: 'a room', roomId: 'discord:guild:shared-room', allowed: false },
  ])('lets a person recall in one own channel what was learned in $madeIn: $allowed', ({ roomId, allowed }) => {
    const roomVisibility = {
      currentChannelId: 'app',
      conversationScope: createDmConversationScope({ channelId: 'app', contact: { contactId: 'contact-friend' } }),
      canonicalContactRoomIds: new Set(['app', 'messages']),
    };
    const learned = memory({ contactId: 'contact-friend', provenance: { channelId: roomId } });
    const options = {
      audienceChannelId: 'app',
      trustLevel: 'trusted' as const,
      channelPrivacy: 'private' as const,
      broadcast: false,
      canonicalContactId: 'contact-friend',
    };

    expect(evaluateRetrievalAccessDecision(learned, { ...options, roomVisibility }).allowed).toBe(false);
    expect(evaluateRetrievalAccessDecision(learned, {
      ...options,
      roomVisibility: {
        ...roomVisibility,
        ownConversation: [
          { channelId: 'app', sessionIds: ['app'] },
          { channelId: 'messages', sessionIds: ['messages:session:today'] },
        ],
      },
    }).allowed).toBe(allowed);
  });

  it('blocks a third-party co-subject memory with missing room provenance in a group room', () => {
    const decision = evaluateRetrievalAccessDecision(
      memory({
        sensitivity: 'personal',
        contactId: 'contact-other',
      }),
      {
        trustLevel: 'trusted',
        channelPrivacy: 'invite_only',
        broadcast: false,
        canonicalContactId: PRIMARY_CONTACT_ID,
        roomVisibility: {
          currentChannelId: 'discord:guild:shared-room',
          conversationScope: createGroupConversationScope({
            channelId: 'discord:guild:shared-room',
          }),
        },
      },
    );

    expect(decision).toEqual({
      allowed: false,
      rejectionKind: 'room_visibility',
      withheldReason: 'room_visibility.blocked',
    });
  });
});

describe('evaluateRetrievalAccessDecision companion self access', () => {
  const disclosureRestrictedMemories = [
    memory({
      sensitivity: 'confidential',
      contactId: 'contact-other',
      consentFlags: { allowRecall: false },
      provenance: { channelId: 'discord:dm:other', sourceContactId: 'contact-other' },
      scopeRef: { kind: 'conversation', id: 'discord:dm:other' },
    }),
    memory({
      sensitivity: 'intimate',
      contactId: 'contact-other',
      tags: ['consent_required'],
      provenance: { channelId: 'discord:dm:other', sourceContactId: 'contact-other' },
      scopeRef: { kind: 'conversation', id: 'discord:dm:other' },
    }),
    memory({
      sensitivity: 'confidential',
      contactId: 'contact-other',
      tags: ['do_not_disclose'],
      provenance: { channelId: 'discord:dm:other', sourceContactId: 'contact-other' },
      scopeRef: { kind: 'conversation', id: 'discord:dm:other' },
    }),
  ];

  it.each(COMPANION_SELF_ACCESS_SCOPES)(
    'bypasses every audience-disclosure gate for %s',
    (accessScope) => {
      for (const restrictedMemory of disclosureRestrictedMemories) {
        expect(evaluateRetrievalAccessDecision(restrictedMemory, {
          accessScope,
          trustLevel: 'regular',
          channelPrivacy: 'public',
          broadcast: true,
          canonicalContactId: PRIMARY_CONTACT_ID,
          roomVisibility: {
            currentChannelId: 'internal:self-directed',
            conversationScope: createGroupConversationScope({ channelId: 'internal:self-directed' }),
          },
        })).toEqual({ allowed: true });
      }
    },
  );

  it.each(NON_SELF_ACCESS_CASES)(
    'keeps the same memories denied for a $label',
    ({ accessScope }) => {
      for (const restrictedMemory of disclosureRestrictedMemories) {
        expect(evaluateRetrievalAccessDecision(restrictedMemory, {
          accessScope,
          trustLevel: 'regular',
          channelPrivacy: 'public',
          broadcast: true,
          canonicalContactId: PRIMARY_CONTACT_ID,
          roomVisibility: {
            currentChannelId: 'internal:self-directed',
            conversationScope: createGroupConversationScope({ channelId: 'internal:self-directed' }),
          },
        }).allowed).toBe(false);
      }
    },
  );
});

describe('evaluateRetrievalAccessDecision in a companion DM', () => {
  const COMPANION_DM = 'companion-dm:lyra:vesper';
  const SIBLING_ID = 'contact-sibling';
  const siblingAccess = {
    audienceChannelId: COMPANION_DM,
    trustLevel: 'primary' as const,
    channelPrivacy: 'private' as const,
    broadcast: false,
    canonicalContactId: SIBLING_ID,
  };
  const siblingMemory = (overrides: Parameters<typeof memory>[0]) => memory({
    contactId: SIBLING_ID, ...overrides,
  });

  it.each([
    ['another room', { provenance: { channelId: PRIMARY_DM_ID } }],
    ['another room, named by its scope', { scopeRef: { kind: 'conversation' as const, id: PRIMARY_DM_ID } }],
    ['another session, for a memory tool write', { provenance: { sessionId: PRIMARY_DM_ID } }],
    ['no known room', {}],
    ['a room its own evidence disputes', {
      provenance: { channelId: COMPANION_DM },
      scopeRef: { kind: 'conversation' as const, id: PRIMARY_DM_ID },
    }],
  ])('withholds even a public memory about the sibling from %s', (_name, source) => {
    expect(evaluateRetrievalAccessDecision(
      siblingMemory({ sensitivity: 'public', ...source }),
      siblingAccess,
    )).toEqual({
      allowed: false,
      rejectionKind: 'room_visibility',
      withheldReason: 'room_visibility.blocked',
    });
  });

  it.each([
    ['the conversation', { provenance: { channelId: COMPANION_DM } }],
    ['a memory tool write after a session reset', {
      provenance: { sessionId: `${COMPANION_DM}:session:20260810T120000-abcd1234` },
    }],
  ])('keeps what %s formed, up to the sibling\'s trust', (_name, source) => {
    expect(evaluateRetrievalAccessDecision(siblingMemory(source), siblingAccess)).toEqual({ allowed: true });
    expect(evaluateRetrievalAccessDecision(
      siblingMemory({ ...source, sensitivity: 'intimate' }),
      { ...siblingAccess, trustLevel: 'trusted' },
    ).allowed).toBe(false);
  });
});
