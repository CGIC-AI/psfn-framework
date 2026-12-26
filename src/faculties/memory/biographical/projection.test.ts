import { describe, expect, it } from 'vitest';

import { InMemoryBiographicalProfileStore } from './in-memory-store.js';
import type { BiographicalClaimWriteInput } from './store-port.js';
import {
  projectBiographicalContext,
  destinationFromScope,
  destinationConstraint,
  renderSelfNicknameSection,
  type BiographicalSourceRevalidator,
  type SourceRevalidationOutcome,
  type TurnBiographicalContext,
} from './projection.js';
import { recordCompanionPublicationChoice } from './publication.js';
import { ingestSelfNicknameEvidence } from './ingest.js';
import {
  BIOGRAPHICAL_SOURCE_LIFECYCLE_REASONS,
  type BiographicalSourceLifecycleReason,
} from './rebuild-contracts.js';
import {
  createDmConversationScope,
  createGroupConversationScope,
  type ConversationScope,
} from '../../../core/session/conversation-scope.js';
import type { ContextEnvelope } from '../../../system/trust/context-envelope.js';
import type {
  BiographicalClaimSource,
  BiographicalSubjectRef,
} from './types.js';

const SHA = 'a'.repeat(64);
const NOW = new Date('2026-08-10T12:00:00.000Z');
const COMPANION: BiographicalSubjectRef = { kind: 'companion', companionId: 'purrs', subjectVersion: 1 };

function envelope(channelPrivacy: ContextEnvelope['channelPrivacy']): ContextEnvelope {
  return { channelPrivacy, audienceScope: 'few', audienceKnowledge: 'all_known', broadcast: false };
}

function publicGroup(channelId = 'group:public'): ConversationScope {
  return createGroupConversationScope({ channelId, envelope: envelope('public') });
}
function inviteOnlyGroup(channelId = 'group:invite'): ConversationScope {
  return createGroupConversationScope({ channelId, envelope: envelope('invite_only') });
}
function privateGroup(channelId = 'group:private'): ConversationScope {
  return createGroupConversationScope({ channelId, envelope: envelope('private') });
}
function dmWithV(channelId = 'dm:with-v'): ConversationScope {
  return createDmConversationScope({
    channelId,
    contact: { contactId: 'v' },
    envelope: envelope('private'),
  });
}

function source(ref: string, overrides: Partial<BiographicalClaimSource> = {}): BiographicalClaimSource {
  return {
    ref,
    revision: '2026-08-10T10:00:00.000Z',
    evidenceDigest: SHA,
    sensitivityAtProjection: 'personal',
    subjectEvidenceDigest: SHA,
    consentFingerprint: SHA,
    sourceChannelId: 'dm:with-v',
    ...overrides,
  };
}

class MemoryRevalidator implements BiographicalSourceRevalidator {
  private readonly current = new Map<string, BiographicalClaimSource>();
  private readonly invalid = new Map<string, BiographicalSourceLifecycleReason>();
  seed(sources: readonly BiographicalClaimSource[]): void {
    for (const s of sources) this.current.set(s.ref, s);
  }
  drift(ref: string, patch: Partial<BiographicalClaimSource>): void {
    const existing = this.current.get(ref);
    if (existing) this.current.set(ref, { ...existing, ...patch });
  }
  invalidate(ref: string, reason: BiographicalSourceLifecycleReason): void {
    this.invalid.set(ref, reason);
  }
  async revalidate(
    sourceSets: readonly (readonly BiographicalClaimSource[])[],
  ): Promise<SourceRevalidationOutcome[]> {
    return sourceSets.map(sources => this.outcome(sources));
  }

  private outcome(sources: readonly BiographicalClaimSource[]): SourceRevalidationOutcome {
    const out: BiographicalClaimSource[] = [];
    for (const s of sources) {
      const reason = this.invalid.get(s.ref);
      if (reason !== undefined) return { status: 'invalid', reason, sourceRef: s.ref };
      const c = this.current.get(s.ref);
      if (!c) return { status: 'invalid', reason: 'missing', sourceRef: s.ref };
      out.push(c);
    }
    return { status: 'valid', currentSources: out };
  }
}

interface Harness {
  store: InMemoryBiographicalProfileStore;
  revalidator: MemoryRevalidator;
}

function harness(): Harness {
  return { store: new InMemoryBiographicalProfileStore(() => NOW), revalidator: new MemoryRevalidator() };
}

describe('reviewed companion self roles and preferences', () => {
  async function selfClaim(h: Harness, overrides: Partial<BiographicalClaimWriteInput> = {}) {
    const claim = await h.store.writeClaim({
      subject: COMPANION,
      kind: 'stable-preference',
      value: { kind: 'stable-preference', schemaVersion: 1, domain: 'food', target: 'tea', polarity: 'likes' },
      basis: 'explicit', status: 'active', confidence: 1,
      sources: [source('memory:self-preference')], portabilityScope: 'universal',
      now: NOW, ...overrides,
    });
    h.revalidator.seed(claim.sources);
    return claim;
  }

  it('projects supported self kinds with atomic disclosure lineage at the turn time', async () => {
    const h = harness();
    const preference = await selfClaim(h);
    const role = await selfClaim(h, {
      kind: 'role',
      value: { kind: 'role', schemaVersion: 1, roleType: 'community', title: 'story keeper' },
      validFrom: '2026-08-01T00:00:00.000Z', validTo: '2026-09-01T00:00:00.000Z',
    });
    const result = await project(h, dmWithV());
    expect(result.promptSection).toContain('likes tea (food)');
    expect(result.promptSection).toContain('story keeper');
    expect(result.admittedClaimIds.sort()).toEqual([preference.id, role.id].sort());
    expect(result.disclosureSources.map(item => item.ref).sort())
      .toEqual([`biographical:${preference.id}`, `biographical:${role.id}`].sort());
  });

  it('allows an origin_only self claim inside its own origin room while blocking cross-room projection', async () => {
    const h = harness();
    const claim = await selfClaim(h, { portabilityScope: 'origin_only' });

    const inOrigin = await project(h, dmWithV('dm:with-v'));
    expect(inOrigin.admittedClaimIds).toEqual([claim.id]);
    expect(inOrigin.promptSection).toContain('likes tea (food)');
    expect(inOrigin.disclosureSources.map(item => item.ref)).toEqual([`biographical:${claim.id}`]);

    const otherRoom = await project(h, inviteOnlyGroup('group:other'));
    expect(otherRoom.admittedClaimIds).toEqual([]);
    expect(otherRoom.promptSection).toBe('');
    expect(otherRoom.withheld).toContainEqual(expect.objectContaining({
      claimId: claim.id,
      reason: 'portability-origin-only',
    }));
  });

  it('counts the person\'s own channels as the room an origin_only claim came from', async () => {
    const h = harness();
    const claimFrom = (target: string, sourceChannelIds: readonly string[]) => selfClaim(h, {
      value: { kind: 'stable-preference', schemaVersion: 1, domain: 'food', target, polarity: 'likes' },
      sources: sourceChannelIds.map((sourceChannelId, index) => source(`memory:${target}-${index}`, { sourceChannelId })),
      portabilityScope: 'origin_only',
    });
    const fromBoth = await claimFrom('tea', ['messages:session:today', 'app']);
    await claimFrom('soup', ['messages']);
    await claimFrom('bread', ['messages:session:today', 'group:other']);
    const ownConversation = [
      { channelId: 'app', sessionIds: ['app'] },
      { channelId: 'messages', sessionIds: ['messages:session:today'] },
    ];

    expect((await project(h, dmWithV('app'), { ownConversation })).admittedClaimIds).toEqual([fromBoth.id]);
    expect((await project(h, dmWithV('app'))).admittedClaimIds).toEqual([]);
  });

  it('gives a companion DM only claims whose sources all lie outside human DMs, or that were published (2dkv1)', async () => {
    const COMPANION_DM = 'companion-dm:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const h = harness();
    const claimFrom = (target: string, sourceChannelIds: readonly (string | undefined)[]) => selfClaim(h, {
      value: { kind: 'stable-preference', schemaVersion: 1, domain: 'food', target, polarity: 'likes' },
      sources: sourceChannelIds.map((sourceChannelId, index) => source(`memory:${target}-${index}`, { sourceChannelId })),
    });
    await claimFrom('tea', ['discord:dm:owner']);
    await claimFrom('soup', [undefined]);
    await claimFrom('bread', [COMPANION_DM, 'discord:dm:owner']);
    const own = await claimFrom('plums', [COMPANION_DM]);
    const published = await claimFrom('figs', ['discord:dm:owner']);
    await publish(h, published.id);

    const result = await project(h, dmWithV(COMPANION_DM));
    expect([...result.admittedClaimIds].sort()).toEqual([own.id, published.id].sort());
    expect(result.promptSection).not.toMatch(/tea|soup|bread/u);
    expect((await project(h, dmWithV('discord:dm:other'))).admittedClaimIds).toHaveLength(5);
    // A worker the chat spawned answers into it from a channel of its own.
    const worker = await project(h, { ...inviteOnlyGroup('shard:worker'), audienceChannelId: COMPANION_DM });
    expect([...worker.admittedClaimIds].sort()).toEqual([own.id, published.id].sort());
    expect((await project(h, inviteOnlyGroup('shard:worker'))).admittedClaimIds).toHaveLength(5);
  });

  it.each(['origin-cross-room', 'future', 'expired', 'drift', 'intimate', 'foreign'] as const)(
    'keeps %s self evidence closed', async reason => {
      const h = harness();
      const claim = await selfClaim(h, {
        ...(reason === 'origin-cross-room' || reason === 'intimate' ? { portabilityScope: 'origin_only' } : {}),
        ...(reason === 'future' ? { validFrom: '2027-01-01T00:00:00.000Z' } : {}),
        ...(reason === 'expired' ? { validTo: '2026-08-01T00:00:00.000Z' } : {}),
        ...(reason === 'intimate' ? { sources: [source('memory:intimate', { sensitivityAtProjection: 'intimate' })] } : {}),
        ...(reason === 'foreign' ? { subject: { kind: 'contact', contactId: 'other', subjectVersion: 1 }, portabilityScope: 'subject_present' } : {}),
      });
      if (reason === 'drift') h.revalidator.drift(claim.sources[0]!.ref, { evidenceDigest: 'b'.repeat(64) });
      const targetScope = reason === 'origin-cross-room' ? dmWithV('dm:other') : dmWithV();
      const result = await project(h, targetScope);
      expect(result.promptSection).toBe('');
      expect(result.admittedClaimIds).toEqual([]);
      expect(result.disclosureSources).toEqual([]);
    },
  );
});

async function seed(h: Harness, nickname: string, ref: string) {
  const sources = [source(ref)];
  h.revalidator.seed(sources);
  return ingestSelfNicknameEvidence({
    store: h.store,
    // A self nickname the companion reviewed is her own baseline identity.
    portabilityScope: 'universal',
    evidence: {
      companionSubject: COMPANION,
      nickname,
      sources,
      confidence: 0.9,
      now: NOW,
    },
  });
}

async function publish(h: Harness, claimId: string, reason = 'publish') {
  return recordCompanionPublicationChoice({ store: h.store, choice: { claimId, reason, now: NOW } });
}

async function project(h: Harness, scope: ConversationScope, turn?: Partial<TurnBiographicalContext>) {
  return projectBiographicalContext(
    { store: h.store, revalidator: h.revalidator, rebuildQueueMaxPending: 8 },
    { companionSubject: COMPANION, conversationScope: scope, now: NOW, ...turn },
  );
}

describe('destinationFromScope / destinationConstraint — destination policy shapes', () => {
  it('maps each scope kind to its outward destination and constraint', () => {
    expect(destinationFromScope(publicGroup('group:public'))).toEqual({ kind: 'public_room', channelId: 'group:public' });
    expect(destinationFromScope(inviteOnlyGroup('group:invite'))).toEqual({ kind: 'invite_only_room', channelId: 'group:invite' });
    expect(destinationFromScope(privateGroup('group:private'))).toEqual({ kind: 'invite_only_room', channelId: 'group:private' });
    expect(destinationFromScope(dmWithV('dm:with-v'))).toEqual({ kind: 'contact_dm', contactId: 'v' });

    expect(destinationConstraint({ kind: 'public_room', channelId: 'group:public' }))
      .toEqual({ kind: 'public_room', channelIds: ['group:public'] });
    expect(destinationConstraint({ kind: 'contact_dm', contactId: 'v' }))
      .toEqual({ kind: 'contact_dm', contactIds: ['v'] });
    expect(destinationConstraint({ kind: 'companion_self' })).toBeNull();
  });
});

describe('projectBiographicalContext — public group (partner absent)', () => {
  it('projects only the exact nicknames the companion chose to publish', async () => {
    const h = harness();
    const a = await seed(h, 'Sunbeam loaf', 'memory:m-1');
    const b = await seed(h, 'Sunny', 'memory:m-2');
    await publish(h, a.claim.id);

    const result = await project(h, publicGroup());

    expect(result.admittedClaimIds).toEqual([a.claim.id]);
    expect(result.promptSection).toContain('Sunbeam loaf');
    expect(result.promptSection).not.toContain('Sunny');
    // The un-chosen nickname is withheld for the exact reason.
    expect(result.withheld).toContainEqual({
      claimId: b.claim.id,
      reason: 'no-publication-choice',
      detail: 'the companion has not recorded an exact publication choice lowering this nickname to public',
    });
  });

  it('approval of one nickname never authorizes another', async () => {
    const h = harness();
    const a = await seed(h, 'Sunbeam loaf', 'memory:m-1');
    const b = await seed(h, 'Sunny', 'memory:m-2');
    await publish(h, a.claim.id);

    const result = await project(h, publicGroup());
    expect(result.admittedClaimIds).toEqual([a.claim.id]);
    // The other claim remained personal despite the sibling grant.
    const refreshedB = await h.store.getClaim(b.claim.id);
    expect(refreshedB?.effectiveSensitivity).toBe('personal');
  });

  it('never lets raw private source references cross into the prompt', async () => {
    const h = harness();
    const a = await seed(h, 'Sunbeam loaf', 'memory:secret-dm-1');
    await publish(h, a.claim.id);

    const result = await project(h, publicGroup());
    expect(result.promptSection).not.toContain('memory:secret-dm-1');
    expect(result.promptSection).not.toContain('dm:with-v');
  });

  it('renders multiple approved nicknames in deterministic order with no canonical selection', async () => {
    const h = harness();
    const loaf = await seed(h, 'Sunbeam loaf', 'memory:m-1');
    const sunny = await seed(h, 'Sunny', 'memory:m-2');
    const moon = await seed(h, 'Little moon', 'memory:m-3');
    await publish(h, loaf.claim.id);
    await publish(h, sunny.claim.id);
    await publish(h, moon.claim.id);

    const result = await project(h, publicGroup());
    // All three approved nicknames render; none is selected as canonical.
    expect(result.admittedClaimIds).toHaveLength(3);
    const section = renderSelfNicknameSection(
      (await h.store.listClaims({ subject: COMPANION, kind: 'nickname', status: 'active' }))
        .filter(c => result.admittedClaimIds.includes(c.id)),
    );
    const loafPos = section.indexOf('Sunbeam loaf');
    const moonPos = section.indexOf('Little moon');
    const sunnyPos = section.indexOf('Sunny');
    // Deterministic ascending normalized order: little moon < sunbeam loaf < sunny.
    expect(moonPos).toBeLessThan(loafPos);
    expect(loafPos).toBeLessThan(sunnyPos);
  });

  it('admits nothing when the companion has chosen no public nicknames', async () => {
    const h = harness();
    await seed(h, 'Sunbeam loaf', 'memory:m-1');
    const result = await project(h, publicGroup());
    expect(result.admittedClaimIds).toEqual([]);
    expect(result.promptSection).toBe('');
    expect(result.disclosureSources).toEqual([]);
  });
});

describe('projectBiographicalContext — atomicity of prompt text and lineage', () => {
  it('every rendered nickname contributes sensitivity, destination, source, and grant refs', async () => {
    const h = harness();
    const a = await seed(h, 'Sunbeam loaf', 'memory:m-1');
    const grant = await publish(h, a.claim.id);

    const result = await project(h, publicGroup('group:public'));
    expect(result.disclosureSources).toHaveLength(1);
    const [contribution] = result.disclosureSources;
    expect(contribution.ref).toBe(`biographical:${a.claim.id}`);
    expect(contribution.sensitivity).toBe('public');
    expect(contribution.permittedDestinations).toEqual([
      { kind: 'public_room', channelIds: ['group:public'] },
    ]);
    expect(contribution.provenanceRefs).toContain(`biographical-claim:${a.claim.id}`);
    expect(contribution.provenanceRefs).toContain(`biographical-grant:${grant.id}`);
    expect(contribution.provenanceRefs).toContain('memory:m-1');
    expect(contribution.classified).toBe(true);
  });

  it('admittedClaimIds and disclosureSources are 1:1 (no prompt without lineage)', async () => {
    const h = harness();
    const a = await seed(h, 'Sunbeam loaf', 'memory:m-1');
    const b = await seed(h, 'Sunny', 'memory:m-2');
    await publish(h, a.claim.id);
    await publish(h, b.claim.id);

    const result = await project(h, publicGroup());
    expect(result.admittedClaimIds.length).toBe(result.disclosureSources.length);
    expect(result.disclosureSources.every(c => c.sensitivity === 'public')).toBe(true);
  });
});

describe('projectBiographicalContext — source revalidation fails closed', () => {
  it('withholds on source-drift and invalidates only the matching publication grant', async () => {
    const h = harness();
    const a = await seed(h, 'Sunbeam loaf', 'memory:m-1');
    const b = await seed(h, 'Sunny', 'memory:m-2');
    await publish(h, a.claim.id);
    await publish(h, b.claim.id);

    // Drift only the source backing nickname A.
    h.revalidator.drift('memory:m-1', { revision: '2026-08-10T11:00:00.000Z' });

    const result = await project(h, publicGroup());
    expect(result.admittedClaimIds).toEqual([b.claim.id]);
    expect(result.withheld).toContainEqual({
      claimId: a.claim.id,
      reason: 'source-drift',
      detail: 'source-set digest drifted and exact grants no longer apply',
      rebuildReason: 'source-set-drift',
      rebuildStatus: 'queued',
    });
    expect(result.promptSection).toContain('Sunny');
    expect(result.promptSection).not.toContain('Sunbeam loaf');
  });

  it('withholds on a missing source and queues rebuild', async () => {
    const h = harness();
    const a = await seed(h, 'Sunbeam loaf', 'memory:m-1');
    await publish(h, a.claim.id);
    h.revalidator.invalidate('memory:m-1', 'deleted');

    const result = await project(h, publicGroup());
    expect(result.admittedClaimIds).toEqual([]);
    expect(result.withheld).toContainEqual({
      claimId: a.claim.id,
      reason: 'source-invalid',
      detail: 'a source lifecycle check failed closed',
      sourceLifecycleReason: 'deleted',
      sourceRef: 'memory:m-1',
      rebuildReason: 'deleted',
      rebuildStatus: 'queued',
    });
    expect(await h.store.listRebuilds({ status: 'pending', limit: 8 })).toMatchObject([
      { claimId: a.claim.id, reason: 'deleted', sourceRef: 'memory:m-1', status: 'pending' },
    ]);
  });

  it.each(BIOGRAPHICAL_SOURCE_LIFECYCLE_REASONS.filter(reason =>
    reason !== 'sensitivity-increased'
    && reason !== 'sensitivity-decreased'
    && reason !== 'contact-archived'
    && reason !== 'contact-merged'
  ))('fails closed and queues the structured %s reason', async reason => {
    const h = harness();
    const a = await seed(h, 'Sunbeam loaf', 'memory:m-1');
    h.revalidator.invalidate('memory:m-1', reason);

    const result = await project(h, dmWithV());

    expect(result.admittedClaimIds).toEqual([]);
    expect(result.withheld[0]).toMatchObject({
      claimId: a.claim.id,
      reason: 'source-invalid',
      sourceLifecycleReason: reason,
      rebuildReason: reason,
      rebuildStatus: 'queued',
    });
    expect(await h.store.listRebuilds({ status: 'pending', limit: 8 })).toMatchObject([
      { claimId: a.claim.id, reason, status: 'pending' },
    ]);
  });

  it('tightens immediately when current source sensitivity increases', async () => {
    const h = harness();
    const a = await seed(h, 'Sunbeam loaf', 'memory:m-1');
    h.revalidator.drift('memory:m-1', { sensitivityAtProjection: 'confidential' });

    const result = await project(h, dmWithV());

    expect(result.admittedClaimIds).toEqual([]);
    expect(result.withheld).toContainEqual({
      claimId: a.claim.id,
      reason: 'source-drift',
      detail: 'source sensitivity increased and tightened access immediately',
      sourceLifecycleReason: 'sensitivity-increased',
      rebuildReason: 'sensitivity-increased',
      rebuildStatus: 'queued',
    });
  });

  it('does not auto-widen when current source sensitivity decreases', async () => {
    const h = harness();
    const originalSource = source('memory:m-1', { sensitivityAtProjection: 'confidential' });
    const claim = await h.store.writeClaim({
      subject: COMPANION,
      kind: 'nickname',
      value: { kind: 'nickname', nickname: 'Sunbeam loaf', scope: 'self' },
      basis: 'observed',
      status: 'active',
      confidence: 0.9,
      sources: [originalSource],
      now: NOW,
    });
    h.revalidator.seed([originalSource]);
    h.revalidator.drift('memory:m-1', { sensitivityAtProjection: 'public' });

    const result = await project(h, dmWithV());

    expect(result.admittedClaimIds).toEqual([]);
    expect(result.withheld).toContainEqual({
      claimId: claim.id,
      reason: 'source-drift',
      detail: 'source sensitivity decreased but access remains restricted pending audited rebuild',
      sourceLifecycleReason: 'sensitivity-decreased',
      rebuildReason: 'sensitivity-decreased',
      rebuildStatus: 'queued',
    });
  });
});

describe('projectBiographicalContext — destination policy', () => {
  it('projects personal self-nicknames in the origin DM without a publication grant', async () => {
    const h = harness();
    const a = await seed(h, 'Sunbeam loaf', 'memory:m-1');
    const result = await project(h, dmWithV());
    expect(result.admittedClaimIds).toEqual([a.claim.id]);
    expect(result.disclosureSources[0]?.sensitivity).toBe('personal');
    expect(result.disclosureSources[0]?.permittedDestinations).toEqual([
      { kind: 'contact_dm', contactIds: ['v'] },
    ]);
  });

  it('projects personal self-nicknames in an invite-only group', async () => {
    const h = harness();
    const a = await seed(h, 'Sunbeam loaf', 'memory:m-1');
    const result = await project(h, inviteOnlyGroup());
    expect(result.admittedClaimIds).toEqual([a.claim.id]);
    expect(result.disclosureSources[0]?.permittedDestinations).toEqual([
      { kind: 'invite_only_room', channelIds: ['group:invite'] },
    ]);
  });

  it('projects safe public/personal claims into a private group while keeping intimate claims blocked', async () => {
    const h = harness();
    const a = await seed(h, 'Sunbeam loaf', 'memory:m-1');
    const intimateSources = [source('memory:intimate-private', {
      sourceChannelId: 'group:private',
      sensitivityAtProjection: 'intimate',
    })];
    h.revalidator.seed(intimateSources);
    const intimate = await h.store.writeClaim({
      subject: COMPANION,
      kind: 'stable-preference',
      value: {
        kind: 'stable-preference',
        schemaVersion: 1,
        domain: 'food',
        target: 'secret tea blend',
        polarity: 'likes',
      },
      basis: 'explicit',
      status: 'active',
      portabilityScope: 'origin_only',
      confidence: 0.9,
      sources: intimateSources,
      now: NOW,
    });
    const result = await project(h, privateGroup('group:private'));
    expect(destinationFromScope(privateGroup('group:private'))).toEqual({
      kind: 'invite_only_room',
      channelId: 'group:private',
    });
    expect(result.admittedClaimIds).toEqual([a.claim.id]);
    expect(result.admittedClaimIds).not.toContain(intimate.id);
    expect(result.disclosureSources[0]?.permittedDestinations).toEqual([
      { kind: 'invite_only_room', channelIds: ['group:private'] },
    ]);
  });

  it('honors the prompt token budget by omitting lowest-priority claims last', async () => {
    const h = harness();
    const loaf = await seed(h, 'Sunbeam loaf', 'memory:m-1');
    const sunny = await seed(h, 'Sunny', 'memory:m-2');
    await publish(h, loaf.claim.id);
    await publish(h, sunny.claim.id);

    // Deterministic estimator: framing counts once, then each nickname line.
    // A budget admitting the framing plus exactly one line trims the second.
    const estimateTokens = (): number => 10;
    const result = await project(h, publicGroup(), { tokenBudget: 25, estimateTokens });
    expect(result.admittedClaimIds).toHaveLength(1);
    // Highest-priority (first in deterministic order) survives.
    expect(result.admittedClaimIds).toEqual([loaf.claim.id]);
    expect(result.withheld.some(w => w.reason === 'token-budget-exhausted')).toBe(true);
  });
});

describe('projectBiographicalContext — fail-closed guards', () => {
  it('rejects a non-companion subject', async () => {
    const h = harness();
    await expect(
      projectBiographicalContext(
        { store: h.store, revalidator: h.revalidator, rebuildQueueMaxPending: 8 },
        {
          companionSubject: { kind: 'contact', contactId: 'v', subjectVersion: 1 },
          conversationScope: publicGroup(),
          now: NOW,
        },
      ),
    ).rejects.toThrow(/companion self subject/u);
  });

  it('does not select relational self-nicknames (out of scope for this tracer)', async () => {
    const h = harness();
    // Write a relational nickname directly (the ingest tracer only emits self).
    await h.store.writeClaim({
      subject: COMPANION,
      relatedSubject: { kind: 'contact', contactId: 'v', subjectVersion: 1 },
      kind: 'nickname',
      value: { kind: 'nickname', nickname: 'Kitten', scope: 'relational' },
      basis: 'observed',
      status: 'active',
      confidence: 0.9,
      sources: [source('memory:m-1')],
      now: NOW,
    });
    h.revalidator.seed([source('memory:m-1')]);
    const result = await project(h, publicGroup());
    expect(result.admittedClaimIds).toEqual([]);
  });
});
