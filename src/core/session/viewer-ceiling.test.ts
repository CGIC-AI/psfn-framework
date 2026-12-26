import { describe, expect, it } from 'vitest';
import { runWithRequestContext } from '../../primitives/llm/request-context.js';
import type { OwnConversation } from '../../shared/contracts/own-conversation.js';
import { resolveConversationScopeFromMetadata } from './conversation-scope.js';
import {
  capChannelPrivacyToCeiling,
  capConversationScopeToCeiling,
  captureAutomatonCeilingFromRequest,
  captureViewerCeilingFromRequest,
  capTrustLevelToCeiling,
  hasAdmittedViewerContext,
  type ViewerCeiling,
} from './viewer-ceiling.js';

const PUBLIC_ROOM: ViewerCeiling = { trustLevel: 'public', channelPrivacy: 'public', sourceChannelId: 'api:lobby' };
const TRUSTED_GROUP: ViewerCeiling = { trustLevel: 'trusted', channelPrivacy: 'invite_only', sourceChannelId: 'api:group' };

describe('viewer ceiling (psfn-framework-mzytp)', () => {
  it('never lets a worker exceed the spawning viewer', () => {
    expect(capTrustLevelToCeiling('primary', PUBLIC_ROOM)).toBe('public');
    expect(capTrustLevelToCeiling('regular', TRUSTED_GROUP)).toBe('regular');
    expect(capTrustLevelToCeiling('primary', TRUSTED_GROUP)).toBe('trusted');
    expect(capChannelPrivacyToCeiling('private', PUBLIC_ROOM)).toBe('public');
    expect(capChannelPrivacyToCeiling('private', TRUSTED_GROUP)).toBe('invite_only');
    expect(capChannelPrivacyToCeiling('public', TRUSTED_GROUP)).toBe('public');
  });

  it('captures the admitted viewer and refuses when it is missing', async () => {
    await runWithRequestContext({
      channelId: 'api:lobby', viewerTrustLevel: 'public', viewerChannelPrivacy: 'public',
    }, async () => {
      expect(hasAdmittedViewerContext()).toBe(true);
      expect(captureViewerCeilingFromRequest('Test spawn')).toEqual(PUBLIC_ROOM);
    });
    await runWithRequestContext({ channelId: 'api:lobby', viewerTrustLevel: 'public' }, async () => {
      expect(hasAdmittedViewerContext()).toBe(false);
      expect(() => captureViewerCeilingFromRequest('Test spawn')).toThrow(/Test spawn refused/);
    });
    expect(() => captureViewerCeilingFromRequest('Test spawn')).toThrow(/no admitted viewer context/);
  });

  it('keeps the conversation the work goes back to, also for the worker of a worker (2dkv1)', async () => {
    const scope = resolveConversationScopeFromMetadata({ channelId: 'subagent:outer', isDirectMessage: undefined });
    const outer = capConversationScopeToCeiling(scope, TRUSTED_GROUP);
    expect(outer).toMatchObject({ channelId: 'subagent:outer', audienceChannelId: 'api:group' });

    await runWithRequestContext({
      channelId: outer.channelId, audienceChannelId: outer.audienceChannelId,
      viewerTrustLevel: 'trusted', viewerChannelPrivacy: 'invite_only',
    }, async () => {
      expect(captureViewerCeilingFromRequest('Test spawn')).toEqual(TRUSTED_GROUP);
    });
  });

  it('hands the person\'s own channels to an automaton that answers their conversation, and to nobody else', async () => {
    const ownConversation: OwnConversation = [
      { channelId: 'telegram:robin', sessionIds: ['telegram:robin'] },
      { channelId: 'signal:robin', sessionIds: ['signal:robin'] },
    ];
    const ceiling: ViewerCeiling = { trustLevel: 'trusted', channelPrivacy: 'private', sourceChannelId: 'telegram:robin' };
    const viewer = { viewerTrustLevel: 'trusted', viewerChannelPrivacy: 'private', ownConversation } as const;

    await runWithRequestContext({ channelId: 'telegram:robin', ...viewer }, async () => {
      expect(captureAutomatonCeilingFromRequest()).toEqual({ ...ceiling, ownConversation });
      expect(captureViewerCeilingFromRequest('Shard spawn')).toEqual(ceiling);
    });
    await runWithRequestContext({ channelId: 'subagent:outer', audienceChannelId: 'telegram:robin', ...viewer }, async () => {
      expect(captureAutomatonCeilingFromRequest()).toEqual({ ...ceiling, ownConversation });
    });
    await runWithRequestContext({ channelId: 'telegram:robin', audienceChannelId: 'telegram:sam', ...viewer }, async () => {
      expect(captureAutomatonCeilingFromRequest()).toEqual({ ...ceiling, sourceChannelId: 'telegram:sam' });
    });
  });
});
