import { describe, expect, it } from 'vitest';
import type { ActiveConcern } from '../../shared/contracts/intention-contracts.js';
import { runWithRequestContext } from '../../primitives/llm/request-context.js';
import { filterConcernsForViewer, resolveConcernViewerFromRequest } from './concern-visibility.js';

function concern(id: string, overrides: Partial<ActiveConcern> = {}): ActiveConcern {
  return {
    id,
    text: `thread ${id}`,
    priority: 'medium',
    source: 'agent',
    status: 'active',
    createdAt: '2026-09-25T00:00:00.000Z',
    expiresAt: '2026-09-26T00:00:00.000Z',
    salience: 0.5,
    sensitivity: 'personal',
    owner: 'companion',
    evidenceRefs: [],
    resolutionEvidenceRefs: [],
    ...overrides,
  } as ActiveConcern;
}

const PRIVATE_ROOM = { channelPrivacy: 'private' as const, broadcast: false };

describe('filterConcernsForViewer (xz8m1)', () => {
  const threads = [
    concern('other-conversation-thread', { contactId: 'contact-jordan-friend' }),
    concern('companion-wide-personal'),
    concern('companion-wide-public', { sensitivity: 'public' }),
    concern('confidential', { sensitivity: 'confidential' }),
    concern('redacted-evidence', { sensitivity: 'public', evidenceRefs: [{ kind: 'message', ref: 'm1', redacted: true }] }),
  ];

  it('renders only public, companion-wide threads for a public stranger in a fresh room', () => {
    const visible = filterConcernsForViewer(threads, { trustLevel: 'public', channelDisclosure: PRIVATE_ROOM });
    expect(visible.map(item => item.id)).toEqual(['companion-wide-public']);
  });

  it("keeps another contact's thread out even when its sensitivity would be allowed", () => {
    const visible = filterConcernsForViewer(threads, {
      trustLevel: 'trusted',
      channelDisclosure: PRIVATE_ROOM,
      canonicalContactKey: 'contact-someone-else',
    });
    expect(visible.map(item => item.id)).toEqual(['companion-wide-personal', 'companion-wide-public']);
  });

  it("shows the current contact's own personal thread to that contact", () => {
    const visible = filterConcernsForViewer(threads, {
      trustLevel: 'trusted',
      channelDisclosure: PRIVATE_ROOM,
      canonicalContactKey: 'contact-jordan-friend',
    });
    expect(visible.map(item => item.id)).toContain('other-conversation-thread');
    expect(visible.map(item => item.id)).not.toContain('confidential');
  });

  it('lets a primary viewer in a private room see every non-redacted thread', () => {
    const visible = filterConcernsForViewer(threads, { trustLevel: 'primary', channelDisclosure: PRIVATE_ROOM });
    expect(visible.map(item => item.id)).toEqual([
      'other-conversation-thread',
      'companion-wide-personal',
      'companion-wide-public',
      'confidential',
    ]);
  });

  it('gives a companion DM only threads formed in an exchange with that sibling (2dkv1)', () => {
    const sibling = { contactId: 'contact-sibling' };
    const exchange = { source: 'appraisal', originIcpRootInitiationId: '00000000-0000-4000-8000-000000000001' } as const;
    const visible = filterConcernsForViewer([
      ...threads,
      concern('formed-with-sibling', { ...sibling, ...exchange }),
      // The concerns tool files a thread under any contact, from any
      // conversation, and lets the caller name the source.
      concern('filed-under-sibling', { ...sibling, source: 'agent' }),
      concern('filed-as-appraisal', { ...sibling, source: 'appraisal' }),
      // Filed elsewhere; the exchange formed a similar thread, which was merged into it.
      concern('filed-then-discussed', { ...sibling, ...exchange, source: 'agent' }),
      // The review snapshot of a candidate quotes related memories.
      concern('under-review', {
        ...sibling,
        source: 'appraisal',
        status: 'candidate',
        candidateReviewSnapshot: { relatedMemoryContext: ['said in a human DM'] },
      }),
      concern('formed-with-human', { ...exchange, contactId: 'contact-jordan-friend' }),
      concern('formed-with-nobody', { ...exchange }),
      // Closed from another conversation, with a note written there.
      concern('closed-elsewhere', { ...sibling, ...exchange, resolutionOutcome: 'settled over dinner' }),
    ], {
      channelId: 'companion-dm:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      trustLevel: 'primary',
      channelDisclosure: PRIVATE_ROOM,
      canonicalContactKey: 'contact-sibling',
    });
    expect(visible.map(item => item.id)).toEqual(['formed-with-sibling']);
  });

  it('gives a worker spawned from a companion DM no companion-wide thread (2dkv1)', async () => {
    const visibleToWorkerOf = (audienceChannelId: string) => runWithRequestContext({
      channelId: 'subagent:worker', audienceChannelId, viewerTrustLevel: 'regular', viewerChannelPrivacy: 'invite_only',
    }, async () => filterConcernsForViewer(threads, resolveConcernViewerFromRequest()).map(item => item.id));

    expect(await visibleToWorkerOf('api:owner')).toEqual(['companion-wide-personal', 'companion-wide-public']);
    expect(await visibleToWorkerOf(
      'companion-dm:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    )).toEqual([]);
  });

  it('withholds personal threads on a broadcast surface even for primary trust', () => {
    const visible = filterConcernsForViewer(threads, {
      trustLevel: 'primary',
      channelDisclosure: { channelPrivacy: 'public', broadcast: true },
    });
    expect(visible.map(item => item.id)).toEqual(['companion-wide-public']);
  });
});
