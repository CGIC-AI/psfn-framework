import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventBus } from '../../../shared/event-bus.js';
import type { CompanionEventEnvelope } from '../../../shared/contracts/companion-relay.js';
import { parseEmbodimentAction, type EmbodimentActionPayload } from '../../../shared/contracts/embodiment-action.js';
import { companionEventKindsForScopes } from '../../../shared/contracts/companion-relay.js';
import { contentOf } from '../../../shared/utils/contained-file.js';
import { EmbodimentMemory } from './embodiment-memory.js';
import {
  CompanionEventRelay,
  openArtifactPreview,
  parseCompanionRelayPublishParams,
  type CompanionEventSubscriber,
} from './relay.js';

describe('companionEventKindsForScopes', () => {
  it('denies by default and maps scopes to kinds', () => {
    expect(companionEventKindsForScopes([])).toEqual([]);
    expect(companionEventKindsForScopes(['location', 'presence'])).toEqual([]);
    expect(companionEventKindsForScopes(['approvals'])).toEqual([
      'approval.requested',
      'approval.resolved',
    ]);
    expect(companionEventKindsForScopes(['artifacts', 'tool_activity'])).toEqual([
      'artifact.created',
      'tool.activity',
    ]);
    // 7ang.1: the emotion scope is deny-by-default and maps to emotion.snapshot.
    expect(companionEventKindsForScopes(['emotion'])).toEqual(['emotion.snapshot']);
    expect(companionEventKindsForScopes(['approvals', 'artifacts', 'tool_activity']))
      .not.toContain('emotion.snapshot');
  });

  it('adds embodiment.action to the emotion scope only for a client that negotiated it', () => {
    expect(companionEventKindsForScopes(['emotion'], { embodiment: true }))
      .toEqual(['emotion.snapshot', 'embodiment.action']);
    expect(companionEventKindsForScopes(['emotion'], { embodiment: false })).toEqual(['emotion.snapshot']);
    expect(companionEventKindsForScopes(['approvals', 'tool_activity'], { embodiment: true }))
      .not.toContain('embodiment.action');
  });
});

describe('CompanionEventRelay', () => {
  let tempDir: string;
  let eventBus: EventBus;
  let relay: CompanionEventRelay;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'companion-relay-'));
    eventBus = new EventBus();
    relay = new CompanionEventRelay({
      eventBus,
      defaultCompanionId: 'test-companion',
      approvalBindingOf: (id) => ({
        companionId: 'test-companion',
        ...(id === 'conf-shard' || id === 'conf-mismatch' ? { shardId: 'shard-1' } : {}),
      }),
      previewRoots: [tempDir],
    });
  });

  afterEach(() => {
    relay.stop();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function collect(kinds: Parameters<CompanionEventRelay['subscribe']>[0]['allowedKinds']): CompanionEventEnvelope[] {
    const received: CompanionEventEnvelope[] = [];
    relay.subscribe({
      companionId: 'test-companion',
      allowedKinds: kinds,
      onEvent: (e) => received.push(e),
    });
    return received;
  }

  const openedContent = async (artifactId: string): Promise<Buffer> => {
    const opened = await openArtifactPreview(relay.getPreviewSource(artifactId)!);
    try {
      const pieces: Buffer[] = [];
      for await (const piece of contentOf(opened)) pieces.push(piece);
      return Buffer.concat(pieces);
    } finally {
      await opened.handle.close();
    }
  };

  it('fans out bus events only to subscribers scoped for the kind', async () => {
    const approvalsOnly = collect(['approval.requested', 'approval.resolved']);
    const toolsOnly = collect(['tool.activity']);

    await eventBus.emit('companion.approval.requested', {
      companionId: 'test-companion',
      payload: {
        id: 'conf-1',
        title: 'write file: /workspace/todo.txt',
        requestedAt: new Date(1).toISOString(),
        redactedContext: 'Updating the shared todo list',
        status: 'pending',
      },
      timestamp: Date.now(),
    });
    await eventBus.emit('companion.tool.activity', {
      payload: {
        id: 'call-1',
        tool: 'shell',
        phase: 'started',
        timestamp: new Date(2).toISOString(),
      },
      channelId: 'chan-1',
      timestamp: Date.now(),
    });

    expect(approvalsOnly).toHaveLength(1);
    expect(approvalsOnly[0].kind).toBe('approval.requested');
    expect(approvalsOnly[0].emittedAt).toBeTruthy();
    expect(toolsOnly).toHaveLength(1);
    expect(toolsOnly[0].kind).toBe('tool.activity');
    expect(toolsOnly[0].channelId).toBe('chan-1');
  });

  describe('what a screen learns about her body when it connects', () => {
    const MINUTE = 60_000;
    const FEELING = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const FIRST = '3f2504e0-4f89-41d3-9a0c-0305e82c3302';
    const SECOND = '3f2504e0-4f89-41d3-9a0c-0305e82c3303';
    const THIRD = '3f2504e0-4f89-41d3-9a0c-0305e82c3304';

    const action = (fields: Partial<EmbodimentActionPayload>): EmbodimentActionPayload => ({
      id: FIRST, provenance: 'chosen', expression: 'joy', intensity: 0.7, holdMs: 6_000,
      timestamp: '2026-01-02T03:04:05.000Z', ...fields,
    });
    const feeling = (fields: Partial<EmbodimentActionPayload> = {}): EmbodimentActionPayload =>
      action({ id: FEELING, provenance: 'automatic', expression: 'sadness', intensity: 0.6, holdMs: 12_000, ...fields });
    const act = (payload: EmbodimentActionPayload) =>
      eventBus.emit('companion.embodiment.action', { payload, timestamp: Date.now() });
    /** A choice of hers whose time is over, shown with the face she has now. */
    const over = (id: string) => action({ id, expression: 'sadness', intensity: 0.6, holdMs: 500 });

    /** Everything a screen gets that connects at this moment. */
    async function connect(): Promise<EmbodimentActionPayload[]> {
      const received = collect(['embodiment.action']);
      // Whoever subscribed answers its client first.
      expect(received).toEqual([]);
      await Promise.resolve();
      const actions = received.map(({ payload }) => payload as EmbodimentActionPayload);
      for (const one of actions) expect(one).toEqual(parseEmbodimentAction(one));
      return actions;
    }

    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('is told how she looks, but not a posture that has passed', async () => {
      expect(await connect()).toEqual([]);
      await act(feeling({ gaze: 'down', pose: 'mood' }));
      expect(await connect()).toEqual([feeling({ gaze: 'down', holdMs: 500 })]);
    });

    it('concerns only a screen of hers that is still there and asked for her body', async () => {
      await act(feeling());
      const other = collect(['emotion.snapshot']);
      const left: CompanionEventEnvelope[] = [];
      relay.subscribe({ companionId: 'test-companion', allowedKinds: ['embodiment.action'], onEvent: e => left.push(e) })();
      const stranger: CompanionEventEnvelope[] = [];
      relay.subscribe({ companionId: 'other-companion', allowedKinds: ['embodiment.action'], onEvent: e => stranger.push(e) });
      await Promise.resolve();
      expect([other, left, stranger]).toEqual([[], [], []]);
    });

    it('gets a hold with the time that is left, and nothing that happened once', async () => {
      await act(feeling());
      await act(action({
        gesture: 'wave', gaze: 'up', pose: 'mood', ears: 'twitch', tail: 'curl', motion: 'slow-dance',
        holdMs: 30_000, keepMs: 10 * MINUTE,
      }));
      const lasting = action({ gaze: 'up', tail: 'curl', motion: 'slow-dance' });

      await vi.advanceTimersByTimeAsync(4 * MINUTE);
      expect(await connect()).toEqual([
        feeling({ holdMs: 500 }), { ...lasting, holdMs: 30_000, keepMs: 6 * MINUTE },
      ]);
      await vi.advanceTimersByTimeAsync(5.5 * MINUTE);
      expect((await connect())[1]).toEqual({ ...lasting, holdMs: 30_000 });
      await vi.advanceTimersByTimeAsync(30_000 - 1);
      expect((await connect())[1]).toEqual({ ...lasting, holdMs: 500 });
      await vi.advanceTimersByTimeAsync(1);
      expect(await connect()).toEqual([feeling({ holdMs: 500 }), over(FIRST)]);
    });

    it('gets no more than the whole of a hold when the clock was set back in the meantime', async () => {
      const long = action({ holdMs: 30_000, keepMs: 60 * MINUTE });
      await act(long);
      await vi.advanceTimersByTimeAsync(30_000);
      vi.setSystemTime(Date.now() - 31_000);
      expect(await connect()).toEqual([long]);
    });

    it('gets the newest hold only, and none that she let go of', async () => {
      await act(action({ holdMs: 30_000, keepMs: MINUTE }));
      const newest = action({ id: SECOND, expression: 'pride', pose: 'thinking', ears: 'back', holdMs: 5_000 });
      await act(newest);
      expect(await connect()).toEqual([newest]);

      await act(feeling());
      expect(await connect()).toEqual([feeling({ holdMs: 500 })]);
    });

    // The screen was away when the short one came, and by itself it would go on with the long one.
    it('learns that a long hold was replaced by a short one, which is over as well', async () => {
      await act(feeling());
      await act(action({ holdMs: 30_000, keepMs: 10 * MINUTE }));
      await act(action({ id: SECOND, expression: 'pride', gesture: 'wave', holdMs: 5_000 }));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await connect()).toEqual([feeling({ holdMs: 500 }), over(SECOND)]);
    });

    it('gets her last backdrop and light, each under the id of its own decision', async () => {
      await act(action({ backdrop: 'studio', light: 'day', holdMs: 500 }));
      await vi.advanceTimersByTimeAsync(MINUTE);
      const unmoved = { expression: 'neutral', intensity: 0, holdMs: 500 } as const;
      // One decision is one action. She has not shown a feeling yet.
      expect(await connect()).toEqual([action({ backdrop: 'studio', light: 'day', ...unmoved })]);

      await act(action({ id: SECOND, light: 'night', holdMs: 500 }));
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(await connect()).toEqual([
        action({ backdrop: 'studio', ...unmoved }), action({ id: SECOND, light: 'night', ...unmoved }),
      ]);

      await act(feeling());
      expect(await connect()).toEqual([
        feeling({ holdMs: 500 }), { ...over(FIRST), backdrop: 'studio' }, { ...over(SECOND), light: 'night' },
      ]);
    });

    // A screen that was opened, or built her anew, after she had picked the light does not know that decision, only the
    // hold. It would take the light for a newer choice, and the hold for one that it has acted out already.
    it('hears from an older decision as well what she holds now, and for how long', async () => {
      await act(action({ backdrop: 'studio', light: 'day', holdMs: 500 }));
      await act(feeling());
      await act(action({ id: SECOND, light: 'night', holdMs: 500 }));
      await act(action({
        id: THIRD, backdrop: 'apartment', gesture: 'wave', pose: 'mood', ears: 'twitch', tail: 'wag', motion: 'slow-dance',
        holdMs: 30_000, keepMs: 10 * MINUTE,
      }));
      await vi.advanceTimersByTimeAsync(4 * MINUTE);
      const now = action({ id: THIRD, tail: 'wag', motion: 'slow-dance', holdMs: 30_000, keepMs: 6 * MINUTE });
      expect(await connect()).toEqual([
        feeling({ holdMs: 500 }),
        { ...now, id: SECOND, light: 'night' },
        // Two actions with one id would be a movement and its repeat.
        { ...now, backdrop: 'apartment' },
      ]);
    });
  });

  it('keeps its places for those who answer, however many have vanished without a word', () => {
    let there = true;
    const screen = (fields: Partial<CompanionEventSubscriber> = {}): CompanionEventSubscriber => ({
      companionId: 'test-companion', allowedKinds: ['tool.activity'], answers: () => there, onEvent: () => undefined, ...fields,
    });
    const first = screen();
    relay.subscribe(first);
    const open = () => relay.subscribe(screen());
    for (let count = 1; count < 32; count += 1) open();
    expect(open).toThrow('subscriber limit reached');
    there = false;
    expect(open).not.toThrow();

    // They are back, and there are more than 32. One of them wants to follow something else, and has its place already.
    there = true;
    const next = screen({ allowedKinds: ['embodiment.action'] });
    const leave = relay.subscribe(next, first);
    expect(relay.subscriberCount()).toBe(33);
    expect(relay.embodimentScreens('test-companion')).toBe(1);
    leave();
    // Without one it has to wait like everybody else.
    expect(() => relay.subscribe(first, next)).toThrow('subscriber limit reached');
  });

  it('keeps a failure to tell one screen about her body away from the process, and goes on with the next movement', async () => {
    const replays: (() => void)[] = [];
    vi.stubGlobal('queueMicrotask', (replay: () => void) => { replays.push(replay); });
    const recall = vi.spyOn(EmbodimentMemory.prototype, 'recall').mockImplementation(() => { throw new Error('boom'); });
    try {
      const wave: EmbodimentActionPayload = {
        id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', provenance: 'chosen', expression: 'joy', intensity: 0.7,
        gesture: 'wave', holdMs: 6_000, timestamp: '2026-01-02T03:04:05.000Z',
      };
      await eventBus.emit('companion.embodiment.action', { payload: wave, timestamp: Date.now() });
      const received = collect(['embodiment.action']);
      expect(replays).toHaveLength(1);
      expect(replays[0]).not.toThrow();
      expect(recall).toHaveBeenCalledOnce();

      await eventBus.emit('companion.embodiment.action', { payload: wave, timestamp: Date.now() });
      expect(received.map(({ payload }) => payload)).toEqual([wave]);
    } finally {
      recall.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('counts the screens that show her now, whoever sits before them', () => {
    const screen = (fields: Partial<Parameters<CompanionEventRelay['subscribe']>[0]>) => relay.subscribe({
      companionId: 'test-companion', allowedKinds: ['embodiment.action'], onEvent: () => undefined, ...fields,
    });
    screen({ companionId: 'other-companion' });
    screen({ allowedKinds: ['emotion.snapshot'] });
    expect(relay.embodimentScreens('test-companion')).toBe(0);

    const close = screen({ channelId: 'thread-of-anna' });
    screen({ channelId: 'thread-of-ben' });
    screen({ answers: () => true });
    screen({ answers: () => false });
    expect(relay.embodimentScreens('test-companion')).toBe(3);
    // A single companion is known to the relay and not to the one who asks.
    expect(relay.embodimentScreens()).toBe(3);
    close();
    expect(relay.embodimentScreens()).toBe(2);
  });

  it('fans emotion snapshots only to subscribers granted the emotion scope', async () => {
    // A satellite WITHOUT the emotion scope resolves to no emotion kinds.
    const withoutScope = collect(companionEventKindsForScopes(['tool_activity', 'presence']));
    // A satellite WITH the emotion scope resolves to emotion.snapshot.
    const withScope = collect(companionEventKindsForScopes(['emotion']));

    await eventBus.emit('companion.emotion.snapshot', {
      payload: {
        trigger: 'post_turn',
        vad: { valence: 0.12, arousal: -0.65, dominance: 0.5 },
        mood: { valence: 0.2, arousal: 0.11, dominance: -0.9 },
        discrete: [{ label: 'joy', score: 0.81 }],
        confidence: 0.88,
        acacAxes: [{ axis: 'agency', score: 0.7 }],
        timestamp: new Date(3).toISOString(),
      },
      channelId: 'chan-1',
      timestamp: Date.now(),
    });

    expect(withoutScope).toHaveLength(0);
    expect(withScope).toHaveLength(1);
    expect(withScope[0].kind).toBe('emotion.snapshot');
    expect(withScope[0].channelId).toBe('chan-1');
    expect(withScope[0].companionId).toBe('test-companion');
  });

  it('isolates a failing emotion subscriber and keeps delivering to healthy ones', async () => {
    // 7ang.2: a satellite whose delivery throws (disconnected/errored socket)
    // must not break relay for others or block the publisher.
    const healthy = collect(['emotion.snapshot']);
    let failingCalls = 0;
    relay.subscribe({
      companionId: 'test-companion',
      allowedKinds: ['emotion.snapshot'],
      onEvent: () => {
        failingCalls += 1;
        throw new Error('satellite socket exploded');
      },
    });
    expect(relay.subscriberCount()).toBe(2);

    // The throwing subscriber must not reject the publisher's emit.
    await expect(eventBus.emit('companion.emotion.snapshot', {
      payload: {
        trigger: 'post_turn',
        vad: { valence: 0.1, arousal: 0.2, dominance: -0.3 },
        mood: { valence: 0, arousal: 0, dominance: 0 },
        discrete: [{ label: 'joy', score: 0.8 }],
        confidence: 0.5,
        timestamp: new Date(4).toISOString(),
      },
      channelId: 'chan-2',
      timestamp: Date.now(),
    })).resolves.toBeUndefined();

    // The failing subscriber was invoked once, then dropped; the healthy one
    // still received the frame.
    expect(failingCalls).toBe(1);
    expect(healthy).toHaveLength(1);
    expect(healthy[0].kind).toBe('emotion.snapshot');
    expect(healthy[0].channelId).toBe('chan-2');
    expect(relay.subscriberCount()).toBe(1);
  });

  it('retains the parent owner and shard provenance through approval fan-out, scoped to the owner', async () => {
    const ownerReceived = collect(['approval.requested', 'approval.resolved']);
    const otherReceived: CompanionEventEnvelope[] = [];
    relay.subscribe({
      companionId: 'other-companion',
      allowedKinds: ['approval.requested', 'approval.resolved'],
      onEvent: (e) => otherReceived.push(e),
    });

    await eventBus.emit('companion.approval.requested', {
      companionId: 'test-companion',
      shardId: 'shard-1',
      payload: {
        id: 'conf-shard',
        title: 'write file: /workspace/todo.txt',
        requestedAt: new Date(1).toISOString(),
        redactedContext: 'Updating the shared todo list',
        status: 'pending',
        sourceSystem: 'shard',
        attribution: {
          parentId: 'test-companion',
          parentLabel: 'Parent',
          shardId: 'shard-1',
          shardLabel: 'Research Shard',
        },
        action: 'write file',
        scope: '/workspace/todo.txt',
        reason: 'Updating the shared todo list',
        grantMode: { kind: 'once' },
      },
      timestamp: Date.now(),
    });
    await eventBus.emit('companion.approval.resolved', {
      companionId: 'test-companion',
      shardId: 'shard-1',
      payload: {
        id: 'conf-shard',
        status: 'approved',
        resolvedAt: new Date(2).toISOString(),
        shardId: 'shard-1',
      },
      timestamp: Date.now(),
    });

    // The owner's subscriber gets both events; provenance survives the envelope.
    expect(ownerReceived).toHaveLength(2);
    const requested = ownerReceived.find((e) => e.kind === 'approval.requested');
    expect(requested).toMatchObject({
      companionId: 'test-companion',
      shardId: 'shard-1',
    });
    expect((requested?.payload as { attribution?: { shardId?: string } }).attribution?.shardId).toBe('shard-1');
    const resolved = ownerReceived.find((e) => e.kind === 'approval.resolved');
    expect(resolved).toMatchObject({
      companionId: 'test-companion',
      shardId: 'shard-1',
    });
    expect((resolved?.payload as { shardId?: string }).shardId).toBe('shard-1');
    // A different companion never sees another owner's approval events.
    expect(otherReceived).toHaveLength(0);
  });

  it('drops approval events whose payload attribution conflicts with routing metadata', async () => {
    const received = collect(['approval.requested', 'approval.resolved']);

    await eventBus.emit('companion.approval.requested', {
      companionId: 'test-companion',
      shardId: 'shard-1',
      payload: {
        id: 'conf-mismatch',
        title: 'write file: /workspace/todo.txt',
        requestedAt: new Date(1).toISOString(),
        redactedContext: 'Updating the shared todo list',
        status: 'pending',
        sourceSystem: 'tool-access',
        attribution: {
          parentId: 'other-companion',
          parentLabel: 'Other Parent',
          shardId: 'shard-1',
        },
        action: 'write file',
        scope: '/workspace/todo.txt',
        reason: 'Updating the shared todo list',
        grantMode: { kind: 'once' },
      },
      timestamp: Date.now(),
    });
    await eventBus.emit('companion.approval.resolved', {
      companionId: 'test-companion',
      shardId: 'shard-1',
      payload: {
        id: 'conf-mismatch',
        status: 'denied',
        resolvedAt: new Date(2).toISOString(),
        shardId: 'different-shard',
      },
      timestamp: Date.now(),
    });

    expect(received).toEqual([]);
  });

  it('drops a self-consistent shard event when the queued binding belongs to another parent', async () => {
    relay.stop();
    relay = new CompanionEventRelay({
      eventBus,
      defaultCompanionId: 'test-companion',
      approvalBindingOf: () => ({ companionId: 'other-companion', shardId: 'shard-1' }),
      previewRoots: [tempDir],
    });
    const received = collect(['approval.requested']);

    await eventBus.emit('companion.approval.requested', {
      companionId: 'test-companion',
      shardId: 'shard-1',
      payload: {
        id: 'conf-cross-parent',
        title: 'write file: redacted',
        requestedAt: new Date(1).toISOString(),
        redactedContext: 'Needs permission',
        status: 'pending',
        sourceSystem: 'shard',
        attribution: {
          parentId: 'test-companion',
          parentLabel: 'Parent',
          shardId: 'shard-1',
        },
        action: 'write file',
        scope: 'redacted',
        reason: 'Needs permission',
        grantMode: { kind: 'once' },
      },
      timestamp: Date.now(),
    });

    expect(received).toEqual([]);
  });

  it('registers artifact previews inside the preview roots and strips the sidecar from envelopes', async () => {
    const filePath = join(tempDir, 'img.png');
    writeFileSync(filePath, Buffer.alloc(100));
    const received = collect(['artifact.created']);

    await eventBus.emit('companion.artifact.created', {
      payload: {
        id: 'art-1',
        label: 'img.png',
        mediaType: 'image/png',
        provenance: 'image_generation',
        createdAt: new Date(3).toISOString(),
        previewable: true,
      },
      preview: {
        artifactId: 'art-1',
        localPath: filePath,
        mediaType: 'image/png',
        sizeBytes: 100,
      },
      timestamp: Date.now(),
    });

    expect(received).toHaveLength(1);
    expect(JSON.stringify(received[0])).not.toContain(filePath);
    expect(await openedContent('art-1')).toEqual(Buffer.alloc(100));
  });

  it('binds multi-companion previews to the authenticated companion Personal Workspace', async () => {
    relay.stop();
    const companionA = join(tempDir, 'comp-a', 'images');
    const companionB = join(tempDir, 'comp-b', 'images');
    mkdirSync(companionA, { recursive: true });
    mkdirSync(companionB, { recursive: true });
    const ownPath = join(companionA, 'own.png');
    const peerPath = join(companionB, 'peer.png');
    const peerSymlink = join(companionA, 'peer-link.png');
    writeFileSync(ownPath, Buffer.alloc(10));
    writeFileSync(peerPath, Buffer.alloc(10));
    symlinkSync(peerPath, peerSymlink);
    relay = new CompanionEventRelay({
      eventBus,
      previewRootByCompanionId: { 'comp-a': companionA, 'comp-b': companionB },
    });
    const payload = (id: string) => ({
      id,
      label: `${id}.png`,
      mediaType: 'image/png',
      provenance: 'image_generation',
      createdAt: new Date(3).toISOString(),
      previewable: true,
    });

    await eventBus.emit('companion.artifact.created', {
      payload: payload('peer-attempt'),
      preview: { artifactId: 'peer-attempt', localPath: peerPath, mediaType: 'image/png', sizeBytes: 10 },
      companionId: 'comp-a',
      timestamp: Date.now(),
    });
    await eventBus.emit('companion.artifact.created', {
      payload: payload('symlink-attempt'),
      preview: { artifactId: 'symlink-attempt', localPath: peerSymlink, mediaType: 'image/png', sizeBytes: 10 },
      companionId: 'comp-a',
      timestamp: Date.now(),
    });
    await eventBus.emit('companion.artifact.created', {
      payload: payload('own-preview'),
      preview: { artifactId: 'own-preview', localPath: ownPath, mediaType: 'image/png', sizeBytes: 10 },
      companionId: 'comp-a',
      timestamp: Date.now(),
    });

    expect(relay.getPreviewSource('peer-attempt')).toBeNull();
    expect(relay.getPreviewSource('symlink-attempt')).toBeNull();
    expect(await openedContent('own-preview')).toEqual(Buffer.alloc(10));

    // A path that is replaced later cannot lead the preview into a peer workspace.
    unlinkSync(ownPath);
    symlinkSync(peerPath, ownPath);
    await expect(openedContent('own-preview')).rejects.toThrow(/^artifact preview: ELOOP$/u);

    // Nor can a link in the place of the whole folder, before or after a picture is announced.
    rmSync(companionA, { recursive: true });
    symlinkSync(companionB, companionA, 'dir');
    writeFileSync(join(companionB, 'own.png'), Buffer.alloc(10));
    await expect(openedContent('own-preview')).rejects.toThrow('it is not the one that was announced');
    await eventBus.emit('companion.artifact.created', {
      payload: payload('folder-attempt'),
      preview: { artifactId: 'folder-attempt', localPath: join(companionA, 'peer.png'), mediaType: 'image/png', sizeBytes: 10 },
      companionId: 'comp-a',
      timestamp: Date.now(),
    });
    expect(relay.getPreviewSource('folder-attempt')).toBeNull();
  });

  describe('a picture that was announced', () => {
    let filePath: string;

    const announce = async (mediaType = 'image/png'): Promise<void> => {
      await eventBus.emit('companion.artifact.created', {
        payload: {
          id: 'art-1', label: 'img.png', mediaType, provenance: 'image_generation', createdAt: new Date(3).toISOString(), previewable: true,
        },
        preview: { artifactId: 'art-1', localPath: filePath, mediaType, sizeBytes: readFileSync(filePath).byteLength },
        timestamp: Date.now(),
      });
    };

    beforeEach(() => {
      filePath = join(tempDir, 'img.png');
      writeFileSync(filePath, 'announced');
    });

    it('opens whatever its size, because the relay keeps only its description', async () => {
      truncateSync(filePath, 9 * 1024 * 1024);
      await announce();
      expect((await openedContent('art-1')).byteLength).toBe(9 * 1024 * 1024);
      unlinkSync(filePath);
      await expect(openedContent('art-1')).rejects.toThrow(/^artifact preview: ENOENT$/u);
    });

    it('opens as long as it is that file, also after its volume was mounted again', async () => {
      await announce();
      // Sets the time of the last change to the inode, as giving it its owner once more does.
      chmodSync(filePath, 0o600);
      expect((await openedContent('art-1')).toString()).toBe('announced');

      // Another file with the same name and the same size.
      writeFileSync(join(tempDir, 'other.png'), 'different');
      renameSync(join(tempDir, 'other.png'), filePath);
      await expect(openedContent('art-1')).rejects.toThrow('artifact preview: it is not the one that was announced');
    });

    it.each(['image/svg+xml', 'text/html', 'application/pdf'])('is no picture for a browser as %s', async (mediaType) => {
      await announce(mediaType);
      expect(relay.getPreviewSource('art-1')).toBeNull();
    });
  });

  it('rejects preview registrations outside every preview root (fail closed)', async () => {
    await eventBus.emit('companion.artifact.created', {
      payload: {
        id: 'art-2',
        label: 'escape.png',
        mediaType: 'image/png',
        provenance: 'image_generation',
        createdAt: new Date(4).toISOString(),
        previewable: true,
      },
      preview: {
        artifactId: 'art-2',
        localPath: join(tempDir, '..', 'outside.png'),
        mediaType: 'image/png',
        sizeBytes: 10,
      },
      timestamp: Date.now(),
    });
    expect(relay.getPreviewSource('art-2')).toBeNull();
  });

  it('rejects a preview whose declared size does not match the opened file', async () => {
    const filePath = join(tempDir, 'mismatch.png');
    writeFileSync(filePath, Buffer.alloc(10));
    await eventBus.emit('companion.artifact.created', {
      payload: {
        id: 'art-size-mismatch',
        label: 'mismatch.png',
        mediaType: 'image/png',
        provenance: 'image_generation',
        createdAt: new Date(5).toISOString(),
        previewable: true,
      },
      preview: {
        artifactId: 'art-size-mismatch',
        localPath: filePath,
        mediaType: 'image/png',
        sizeBytes: 11,
      },
      timestamp: Date.now(),
    });
    expect(relay.getPreviewSource('art-size-mismatch')).toBeNull();
  });

  it('drops a subscriber whose handler throws instead of failing the publish', async () => {
    let healthyDeliveries = 0;
    relay.subscribe({
      companionId: 'test-companion',
      allowedKinds: ['tool.activity'],
      onEvent: () => {
        throw new Error('subscriber boom');
      },
    });
    relay.subscribe({
      companionId: 'test-companion',
      allowedKinds: ['tool.activity'],
      onEvent: () => {
        healthyDeliveries += 1;
      },
    });

    const emit = () => eventBus.emit('companion.tool.activity', {
      payload: { id: 'c', tool: 't', phase: 'started', timestamp: new Date(6).toISOString() },
      timestamp: Date.now(),
    });
    await emit();
    await emit();
    expect(healthyDeliveries).toBe(2);
    expect(relay.subscriberCount()).toBe(1);
  });
});

describe('parseCompanionRelayPublishParams', () => {
  it('rejects approval kinds and malformed frames outright', () => {
    expect(() => parseCompanionRelayPublishParams(null)).toThrow(/params/);
    expect(() => parseCompanionRelayPublishParams({ kind: 'approval.requested', payload: {} }))
      .toThrow(/kind/);
    expect(() => parseCompanionRelayPublishParams({ kind: 'tool.activity', payload: { id: 'x' } }))
      .toThrow();
    expect(() => parseCompanionRelayPublishParams({
      kind: 'tool.activity',
      payload: { id: 'x', tool: 't', phase: 'sideways', timestamp: new Date().toISOString() },
    })).toThrow(/phase/);
    expect(() => parseCompanionRelayPublishParams({
      kind: 'tool.activity',
      payload: {
        id: 'x',
        tool: 't',
        phase: 'skipped',
        outcome: 'made_up',
        timestamp: new Date().toISOString(),
      },
    })).toThrow(/outcome/);
  });

  it('preserves an explicit stable outcome for non-executed activity', () => {
    expect(parseCompanionRelayPublishParams({
      kind: 'tool.activity',
      payload: {
        id: 'call-skip',
        tool: 'shell',
        phase: 'skipped',
        outcome: 'duplicate_skip',
        timestamp: new Date(6).toISOString(),
      },
    }).payload).toMatchObject({
      phase: 'skipped',
      outcome: 'duplicate_skip',
    });
  });

  it('reconstructs payloads field-by-field, dropping smuggled extras', () => {
    const parsed = parseCompanionRelayPublishParams({
      kind: 'tool.activity',
      channelId: 'chan-9',
      payload: {
        id: 'call-9',
        tool: 'shell',
        phase: 'completed',
        timestamp: new Date(7).toISOString(),
        arguments: { command: 'cat /etc/shadow' },
        output: 'root:...',
      },
    });
    expect(parsed.kind).toBe('tool.activity');
    expect(Object.keys(parsed.payload).sort()).toEqual(['id', 'phase', 'timestamp', 'tool']);
    expect(JSON.stringify(parsed)).not.toContain('shadow');
  });

  it('parses an emotion snapshot frame and drops smuggled extras', () => {
    const parsed = parseCompanionRelayPublishParams({
      kind: 'emotion.snapshot',
      channelId: 'chan-e',
      payload: {
        trigger: 'post_turn',
        vad: { valence: 0.1, arousal: 0.2, dominance: -0.3 },
        mood: { valence: 0, arousal: 0, dominance: 0 },
        discrete: [{ label: 'joy', score: 0.8 }],
        confidence: 0.5,
        acacAxes: [{ axis: 'agency', score: 0.6 }],
        timestamp: new Date(9).toISOString(),
        // Hostile extras a compromised agent might attach.
        rationale: 'because the user disclosed a private secret',
        concerns: ['user is worried about a job interview'],
      },
    });
    expect(parsed.kind).toBe('emotion.snapshot');
    if (parsed.kind !== 'emotion.snapshot') throw new Error('unreachable');
    expect(Object.keys(parsed.payload).sort()).toEqual(
      ['acacAxes', 'confidence', 'discrete', 'mood', 'timestamp', 'trigger', 'vad'].sort(),
    );
    expect(JSON.stringify(parsed)).not.toContain('secret');
    expect(JSON.stringify(parsed)).not.toContain('rationale');
    expect(JSON.stringify(parsed)).not.toContain('job interview');
  });

  it('rejects malformed emotion snapshot frames', () => {
    const base = {
      kind: 'emotion.snapshot' as const,
      payload: {
        trigger: 'post_turn',
        vad: { valence: 0, arousal: 0, dominance: 0 },
        mood: { valence: 0, arousal: 0, dominance: 0 },
        discrete: [],
        confidence: 0.5,
        timestamp: new Date(9).toISOString(),
      },
    };
    expect(() => parseCompanionRelayPublishParams({
      ...base,
      payload: { ...base.payload, trigger: 'sideways' },
    })).toThrow(/trigger/);
    expect(() => parseCompanionRelayPublishParams({
      ...base,
      payload: { ...base.payload, vad: { valence: 2, arousal: 0, dominance: 0 } },
    })).toThrow(/range/);
    expect(() => parseCompanionRelayPublishParams({
      ...base,
      payload: { ...base.payload, confidence: 3 },
    })).toThrow(/range/);
    expect(() => parseCompanionRelayPublishParams({
      ...base,
      payload: { ...base.payload, acacAxes: [{ axis: 'made_up', score: 0.5 }] },
    })).toThrow(/axis/);
    expect(() => parseCompanionRelayPublishParams({
      ...base,
      payload: { ...base.payload, discrete: [{ label: 'joy', score: 2 }] },
    })).toThrow(/range/);
  });

  it('parses artifact frames with an optional preview sidecar', () => {
    const parsed = parseCompanionRelayPublishParams({
      kind: 'artifact.created',
      payload: {
        id: 'art-9',
        label: 'render.png',
        mediaType: 'image/png',
        provenance: 'image_generation',
        createdAt: new Date(8).toISOString(),
        previewable: true,
      },
      preview: {
        artifactId: 'art-9',
        localPath: '/companion-data/media/generated-images/render.png',
        mediaType: 'image/png',
        sizeBytes: 42,
      },
    });
    expect(parsed.kind).toBe('artifact.created');
    if (parsed.kind !== 'artifact.created') throw new Error('unreachable');
    expect(parsed.preview?.sizeBytes).toBe(42);
    expect(() => parseCompanionRelayPublishParams({
      kind: 'artifact.created',
      payload: {
        id: 'art-10',
        label: 'x',
        mediaType: 'image/png',
        provenance: 'p',
        createdAt: new Date(9).toISOString(),
        previewable: true,
      },
      preview: { artifactId: 'art-10', localPath: '/tmp/x', mediaType: 'image/png', sizeBytes: -5 },
    })).toThrow(/sizeBytes/);
  });
});
