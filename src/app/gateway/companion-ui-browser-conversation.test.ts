import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LiveShardDirectory } from '../../faculties/shards/directory.js';
import { companionUiThreadChannelId } from '../../shared/contracts/browser-session-attachment.js';
import type { CompanionScreen } from '../../shared/contracts/companion-screen.js';
import type { SubstrateMessage } from '../../shared/contracts/runtime.js';
import type { CompanionId } from '../../shared/routing/companion-id.js';
import {
  COMPANION_ONE,
  COMPANION_TWO,
  eventually,
  PERSON_ONE,
  PERSON_TWO,
  startCompanionUiSurface,
  type CompanionUiSurface,
  type SurfaceFrame,
  type SurfacePerson,
  type SurfaceSocket,
} from './__tests__/companion-ui-surface.js';

const interact = 'conversation.interact';

describe('A signed-in browser and its conversation', () => {
  let surface: CompanionUiSurface;

  beforeEach(async () => {
    surface = await startCompanionUiSurface();
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'owner');
    // A rostered account: admitted by configuration, without binding and grant rows.
    surface.authority.grant(PERSON_ONE, COMPANION_TWO, 'owner', {
      bindingId: `roster-binding-${COMPANION_TWO}`,
      grantId: `roster-grant-${COMPANION_TWO}`,
    });
    surface.authority.grant(PERSON_TWO, COMPANION_ONE, 'member');
  });

  afterEach(async () => { await surface.close(); });

  /** A fresh sign-in on its own device, talking to one companion. */
  async function open(person: SurfacePerson, companionId: CompanionId = COMPANION_ONE): Promise<SurfaceSocket> {
    const socket = await surface.openBrowser(companionId, surface.authority.signIn(person));
    await socket.configure('reply.deltas.v1', 'thread.history.v1');
    return socket;
  }

  async function transcript(
    socket: SurfaceSocket,
  ): Promise<Array<{ role: string; content: string; createdAt: number; pending?: true }>> {
    const frame = await socket.request('companion.read', 'conversation.history');
    expect(frame).toMatchObject({ ok: true });
    return frame.result as Array<{ role: string; content: string; createdAt: number; pending?: true }>;
  }

  /** What was said, once no reply is outstanding any more. */
  async function history(socket: SurfaceSocket): Promise<string[]> {
    const messages = await eventually(async () => {
      const read = await transcript(socket);
      expect(read.filter(message => message.pending)).toEqual([]);
      return read;
    });
    return messages.map(message => message.content);
  }

  function events(socket: SurfaceSocket): SurfaceFrame[] {
    return socket.frames.filter(frame => frame.type === 'event');
  }

  async function toolActivity(id: string, companionId: CompanionId, channelId?: string): Promise<void> {
    await surface.eventBus.emit('companion.tool.activity', {
      payload: { id, tool: 'web.search', phase: 'started', timestamp: new Date().toISOString() },
      companionId,
      ...(channelId ? { channelId } : {}),
      timestamp: Date.now(),
    });
  }

  it('reaches the companion on the person\'s own private thread', async () => {
    const browser = await open(PERSON_ONE);
    await browser.say('hello');
    await expect(browser.request('companion.interact', 'conversation.touch', {
      kind: 'headpat', region: 'head', count: 1, durationMs: 400,
    })).resolves.toMatchObject({ ok: true });

    const turns = surface.agent(COMPANION_ONE).turns;
    expect(turns).toHaveLength(2);
    for (const turn of turns) {
      expect(turn).toMatchObject({
        channelId: companionUiThreadChannelId(COMPANION_ONE, PERSON_ONE.principalId),
        channelType: 'companion-ui',
        authorId: PERSON_ONE.principalId,
        isDirectMessage: true,
        routing: { channelPrivacy: 'private', canonicalContactId: PERSON_ONE.contactId },
      });
    }
  });

  it('accepts a large mixed attachment turn on a real socket and keeps the original question on reload', async () => {
    const browser = await open(PERSON_ONE);
    const data = Buffer.from('Quarterly total 431\n' + 'p'.repeat(1_200_000)).toString('base64');
    const image = { name: 'view.png', mimeType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' };
    const agent = surface.agent(COMPANION_ONE);
    agent.respond = async () => 'The total is 431.';
    const result = await browser.request('companion.interact', interact, {
      content: 'Check this total', attachments: [image, { name: 'report.txt', mimeType: 'text/plain', data }],
    });
    expect(result.ok).toBe(true);
    expect(agent.turns[0]?.content).toContain('Quarterly total 431');
    expect(agent.turns[0]?.attachments).toMatchObject([{ dataBase64: image.data }, { name: 'report.txt' }]);
    expect(await history(await open(PERSON_ONE))).toEqual(['Check this total', 'The total is 431.']);
    await browser.say('Again');
    expect(agent.turns[1]?.attachments).toBeUndefined();
  });

  it('is still there after a reload, on another device and after a new sign-in', async () => {
    const before = await open(PERSON_ONE);
    await before.say('remember the lighthouse');
    await before.close();

    const after = await open(PERSON_ONE);
    await expect(history(after)).resolves.toEqual(['remember the lighthouse', 'Reply to: remember the lighthouse']);
    await after.say('and the harbour');
    expect(new Set(surface.agent(COMPANION_ONE).turns.map(turn => turn.channelId)).size).toBe(1);
    await expect(history(after)).resolves.toHaveLength(4);
  });

  it('finishes a reply whose browser went away, so the reload finds it', async () => {
    let finish: () => void = () => undefined;
    surface.agent(COMPANION_ONE).respond = async ({ stream }) => {
      await stream('Once upon');
      await new Promise<void>(resolve => { finish = resolve; });
      return 'Once upon a time.';
    };
    const before = await open(PERSON_ONE);
    const turn = before.send('companion.interact', interact, { content: 'tell me a story' });
    await eventually(() => expect(before.deltas(turn)).toBe('Once upon'));
    before.socket.terminate();
    await before.closed;

    // The new socket is told that a reply is still being written, and to which message.
    const after = await open(PERSON_ONE);
    const [message, ...others] = await transcript(after);
    expect(others).toEqual([]);
    expect(message).toEqual({
      role: 'user', content: 'tell me a story', createdAt: expect.any(Number), pending: true,
    });

    finish();
    await expect(history(after)).resolves.toEqual(['tell me a story', 'Once upon a time.']);
    // It is the same message, so the browser can put the reply under it.
    expect((await transcript(after))[0]).toEqual({
      role: 'user', content: 'tell me a story', createdAt: message!.createdAt,
    });
  });

  it('keeps a message pending until its turn is on record', async () => {
    let record: () => void = () => undefined;
    surface.agent(COMPANION_ONE).beforeRecord = async () => {
      await new Promise<void>(resolve => { record = resolve; });
    };
    const before = await open(PERSON_ONE);
    await before.say('hello');
    await before.close();

    // The reply is out but not on record yet: an empty history would say the message never arrived.
    const after = await open(PERSON_ONE);
    await expect(transcript(after)).resolves.toMatchObject([{ content: 'hello', pending: true }]);
    record();
    await expect(history(after)).resolves.toEqual(['hello', 'Reply to: hello']);
  });

  it('lists what is waiting in line, and drops what was never answered', async () => {
    const answers = new Map<string, (answer: string | Error) => void>();
    surface.agent(COMPANION_ONE).respond = async ({ message }) => {
      const answer = await new Promise<string | Error>(resolve => { answers.set(message.content, resolve); });
      if (answer instanceof Error) throw answer;
      return answer;
    };
    const before = await open(PERSON_ONE);
    before.send('companion.interact', interact, { content: 'first' });
    await eventually(() => expect(answers.has('first')).toBe(true));
    before.send('companion.interact', interact, { content: 'second' });
    const reader = await open(PERSON_ONE);
    await eventually(async () => {
      expect(await transcript(reader)).toMatchObject([
        { role: 'user', content: 'first', pending: true },
        { role: 'user', content: 'second', pending: true },
      ]);
    });
    await expect(transcript(await open(PERSON_TWO))).resolves.toEqual([]);

    answers.get('first')!(new Error('the model failed'));
    await eventually(() => expect(answers.has('second')).toBe(true));
    await expect(transcript(reader)).resolves.toMatchObject([{ content: 'second', pending: true }]);
    answers.get('second')!('Answered');
    await expect(history(reader)).resolves.toEqual(['second', 'Answered']);
  });

  it.each([
    ['two people at one companion', [PERSON_ONE, COMPANION_ONE], [PERSON_TWO, COMPANION_ONE]],
    ['one person\'s two companions', [PERSON_ONE, COMPANION_ONE], [PERSON_ONE, COMPANION_TWO]],
  ] as const)('keeps %s apart', async (_pair, one, other) => {
    const first = await open(...one);
    const second = await open(...other);
    await first.say('first hello');
    await second.say('second hello');

    const agents = [...new Set([one[1], other[1]])].map(companionId => surface.agent(companionId));
    const releases = new Map<string, () => void>();
    const aborted: string[] = [];
    for (const agent of agents) {
      agent.respond = async ({ message, signal, stream }) => {
        await stream(`to ${message.content}`);
        await new Promise<void>(resolve => {
          releases.set(message.content, resolve);
          signal.addEventListener('abort', () => { aborted.push(message.content); resolve(); }, { once: true });
        });
        return `Reply to: ${message.content}`;
      };
    }
    const interrupt = (socket: SurfaceSocket) => (
      socket.request('companion.interact', 'conversation.interrupt', { interactionId: 'turn-1' })
    );
    // Both browsers happen to number their requests the same way.
    first.send('companion.interact', interact, { content: 'first secret' }, 'turn-1');
    await eventually(() => expect(first.deltas('turn-1')).toBe('to first secret'));
    await expect(interrupt(second)).resolves.toMatchObject({ ok: true, result: { interrupted: false } });
    second.send('companion.interact', interact, { content: 'second secret' }, 'turn-1');
    await eventually(() => expect(second.deltas('turn-1')).toBe('to second secret'));
    await eventually(() => expect(releases.size).toBe(2));

    await expect(interrupt(first)).resolves.toMatchObject({ ok: true, result: { interrupted: true } });
    await expect(first.result('turn-1')).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(aborted).toEqual(['first secret']);

    releases.get('second secret')!();
    await expect(second.result('turn-1')).resolves.toMatchObject({
      ok: true, result: { content: 'Reply to: second secret' },
    });
    await expect(history(first)).resolves.toEqual([
      'first hello', 'Reply to: first hello', 'first secret', 'to first secret —',
    ]);
    await expect(history(second)).resolves.toEqual([
      'second hello', 'Reply to: second hello', 'second secret', 'Reply to: second secret',
    ]);
    expect(JSON.stringify(second.frames)).not.toContain('first');
    expect(JSON.stringify(first.frames)).not.toContain('second');

    const threads = Map.groupBy(agents.flatMap(agent => agent.turns), turn => turn.channelId);
    expect([...threads.values()].map(turns => turns.map(turn => turn.content))).toEqual([
      ['first hello', 'first secret'], ['second hello', 'second secret'],
    ]);
  });

  it('answers each of one person\'s two open tabs with its own reply', async () => {
    const agent = surface.agent(COMPANION_ONE);
    let release: () => void = () => undefined;
    agent.respond = async ({ message, stream }) => {
      await new Promise<void>(resolve => { release = resolve; });
      await stream(`streamed for ${message.content}`);
      return `Reply to: ${message.content}`;
    };
    let waiting = 0;
    agent.eventBus.on('channel.queue.telemetry', ({ phase }) => { if (phase === 'contended') waiting += 1; });
    const left = await open(PERSON_ONE);
    const right = await open(PERSON_ONE);

    // One thread answers one message at a time, so the second tab has to wait.
    left.send('companion.interact', interact, { content: 'left' }, 'turn-1');
    await eventually(() => expect(agent.turns).toHaveLength(1));
    right.send('companion.interact', interact, { content: 'right' }, 'turn-1');
    await eventually(() => expect(waiting).toBe(1));

    release();
    await expect(left.result('turn-1')).resolves.toMatchObject({ ok: true, result: { content: 'Reply to: left' } });
    expect(right.deltas('turn-1')).toBe('');
    await eventually(() => expect(agent.turns).toHaveLength(2));
    release();
    await expect(right.result('turn-1')).resolves.toMatchObject({ ok: true, result: { content: 'Reply to: right' } });
    expect(left.deltas('turn-1')).toBe('streamed for left');
    expect(right.deltas('turn-1')).toBe('streamed for right');
  });

  it('is not the operator\'s conversation', async () => {
    const browser = await open(PERSON_ONE);
    await browser.say('from my browser');
    const owner = await surface.openKey(COMPANION_ONE);
    await owner.configure('thread.history.v1');
    await owner.say('from the key');

    expect(new Set(surface.agent(COMPANION_ONE).turns.map(turn => turn.channelId)).size).toBe(2);
    await expect(history(browser)).resolves.toEqual(['from my browser', 'Reply to: from my browser']);
    await expect(history(owner)).resolves.toEqual(['from the key', 'Reply to: from the key']);
  });

  it('cannot read history it did not ask for', async () => {
    const browser = await surface.openBrowser(COMPANION_ONE, surface.authority.signIn(PERSON_ONE));
    await expect(browser.configure('reply.deltas.v1')).resolves.toMatchObject({
      eventCapabilities: ['approvals.v2', 'reply.deltas.v1'],
    });
    await expect(browser.request('companion.read', 'conversation.history')).resolves.toMatchObject({
      ok: false, error: { code: 'denied' },
    });
  });

  it('shows only what the companion does in this person\'s conversation', async () => {
    const mine = await open(PERSON_ONE);
    const theirs = await open(PERSON_TWO);
    const elsewhere = await open(PERSON_ONE, COMPANION_TWO);
    const myThread = companionUiThreadChannelId(COMPANION_ONE, PERSON_ONE.principalId);

    await toolActivity('somewhere-else', COMPANION_ONE, 'discord:1:2');
    await toolActivity('nowhere', COMPANION_ONE);
    await toolActivity('mine', COMPANION_ONE, myThread);
    await toolActivity('theirs', COMPANION_ONE, companionUiThreadChannelId(COMPANION_ONE, PERSON_TWO.principalId));

    await expect(eventually(() => {
      expect(events(mine)).toHaveLength(1);
      expect(events(theirs)).toHaveLength(1);
      return [events(mine)[0], events(theirs)[0]];
    })).resolves.toMatchObject([
      { event: { type: 'tool.activity', data: { id: 'mine' } } },
      { event: { type: 'tool.activity', data: { id: 'theirs' } } },
    ]);
    expect(events(elsewhere)).toEqual([]);

    // The operator's key still sees everything the companion does.
    const owner = await surface.openKey(COMPANION_ONE);
    await owner.configure();
    await toolActivity('for-the-operator', COMPANION_ONE, 'discord:1:2');
    await eventually(() => expect(events(owner)).toHaveLength(1));
  });

  it('shows her one body to everyone who may see her, but no emotion reading from elsewhere', async () => {
    const see = async (person: SurfacePerson, companionId: CompanionId, ...optional: string[]) => {
      const socket = await surface.openBrowser(companionId, surface.authority.signIn(person));
      return { socket, ready: await socket.configure(...optional) };
    };
    const mine = await see(PERSON_ONE, COMPANION_ONE, 'embodiment.v1');
    const theirs = await see(PERSON_TWO, COMPANION_ONE, 'embodiment.v1');
    const cannotDraw = await see(PERSON_ONE, COMPANION_ONE);
    const elsewhere = await see(PERSON_ONE, COMPANION_TWO, 'embodiment.v1');
    expect(mine.ready.eventCapabilities).toEqual(['approvals.v2', 'embodiment.v1']);
    expect(cannotDraw.ready.eventCapabilities).toEqual(['approvals.v2']);

    await surface.eventBus.emit('companion.emotion.snapshot', {
      payload: {
        trigger: 'post_turn',
        vad: { valence: -0.6, arousal: 0.2, dominance: -0.1 },
        mood: { valence: -0.2, arousal: 0.1, dominance: 0 },
        discrete: [{ label: 'sadness', score: 0.7 }],
        confidence: 0.8,
        timestamp: new Date().toISOString(),
      },
      companionId: COMPANION_ONE,
      channelId: 'discord:1:2',
      timestamp: Date.now(),
    });
    await surface.eventBus.emit('companion.embodiment.action', {
      payload: {
        id: '8c1f0a52-6d3b-4e0e-9a55-2f7d1c9b4e10',
        provenance: 'automatic',
        expression: 'sadness',
        intensity: 0.7,
        holdMs: 12_000,
        timestamp: new Date().toISOString(),
      },
      companionId: COMPANION_ONE,
      timestamp: Date.now(),
    });
    // The last event, for every screen: whatever came before it has arrived.
    for (const [person, companionId] of [
      [PERSON_ONE, COMPANION_ONE], [PERSON_TWO, COMPANION_ONE], [PERSON_ONE, COMPANION_TWO],
    ] as const) {
      await toolActivity('last', companionId, companionUiThreadChannelId(companionId, person.principalId));
    }

    const kinds = async ({ socket }: { socket: SurfaceSocket }): Promise<unknown[]> => await eventually(() => {
      const seen = events(socket).map(frame => (frame.event as { type: string }).type);
      expect(seen.at(-1)).toBe('tool.activity');
      return seen;
    });
    await expect(kinds(mine)).resolves.toEqual(['embodiment.action', 'tool.activity']);
    await expect(kinds(theirs)).resolves.toEqual(['embodiment.action', 'tool.activity']);
    await expect(kinds(cannotDraw)).resolves.toEqual(['tool.activity']);
    await expect(kinds(elsewhere)).resolves.toEqual(['tool.activity']);
  });

  it('starts and stops showing her body on an open connection', async () => {
    const feels = async (id: string, expression: 'joy' | 'relief'): Promise<void> => {
      await surface.eventBus.emit('companion.embodiment.action', {
        payload: {
          id, provenance: 'automatic', expression, intensity: 0.7, pose: 'mood', holdMs: 12_000, timestamp: new Date().toISOString(),
        },
        companionId: COMPANION_ONE,
        timestamp: Date.now(),
      });
    };
    const page = await open(PERSON_ONE);
    expect(surface.relay.embodimentScreens(COMPANION_ONE)).toBe(0);
    await feels('8c1f0a52-6d3b-4e0e-9a55-2f7d1c9b4e10', 'joy');
    // This gateway has no voice, so it does not promise to speak.
    await expect(page.configure('reply.deltas.v1', 'thread.history.v1', 'embodiment.v1', 'speech.v1')).resolves.toMatchObject({
      eventCapabilities: ['approvals.v2', 'reply.deltas.v1', 'thread.history.v1', 'embodiment.v1'],
    });
    expect(surface.relay.embodimentScreens(COMPANION_ONE)).toBe(1);
    // How she looks now arrives by itself; what her body did has passed.
    await eventually(() => expect(events(page)).toEqual([{
      schemaVersion: 1, type: 'event', event: { type: 'embodiment.action', data: {
        id: '8c1f0a52-6d3b-4e0e-9a55-2f7d1c9b4e10', provenance: 'automatic', expression: 'joy', intensity: 0.7,
        holdMs: 500, timestamp: expect.any(String),
      } },
    }]));

    await expect(page.configure('reply.deltas.v1', 'thread.history.v1')).resolves.toMatchObject({
      eventCapabilities: ['approvals.v2', 'reply.deltas.v1', 'thread.history.v1'],
    });
    expect(surface.relay.embodimentScreens(COMPANION_ONE)).toBe(0);
    await feels('0d9f3f0e-2f0b-4c55-8a3a-5c4f6f1f0a11', 'relief');
    // The conversation went on all the while.
    await page.say('still here');
    await expect(history(page)).resolves.toEqual(['still here', 'Reply to: still here']);
    expect(events(page)).toHaveLength(1);
  });

  it('takes a new description of the screen without a new subscription', async () => {
    const act = async (id: string, provenance: 'automatic' | 'chosen'): Promise<void> => {
      await surface.eventBus.emit('companion.embodiment.action', {
        payload: { id, provenance, expression: 'joy', intensity: 0.7, holdMs: 12_000, timestamp: new Date().toISOString() },
        companionId: COMPANION_ONE,
        timestamp: Date.now(),
      });
    };
    const shown = () => events(page).map(frame => (frame.event as { data: { id: string } }).data.id);
    const [feeling, movement, later] = [
      '8c1f0a52-6d3b-4e0e-9a55-2f7d1c9b4e10', '0d9f3f0e-2f0b-4c55-8a3a-5c4f6f1f0a11', '5b0c3c52-3d7f-4c8e-8f0a-6f1c2f0b7a12',
    ];
    const phone: CompanionScreen = { form: 'phone', shot: 'half', backdrop: 'apartment', light: 'day', figure: 'own', drawn: 'moving' };
    const page = await open(PERSON_ONE);
    await act(feeling, 'automatic');
    await act(movement, 'chosen');

    const ready = await page.describe(phone, 'embodiment.v1');
    // Only a gateway that takes a description says so.
    expect(ready.capabilities).toContain('avatar');
    await eventually(() => expect(shown()).toEqual([feeling, movement]));

    for (const screen of [{ ...phone, shot: 'full' }, { ...phone, light: 'night' }, undefined, phone]) {
      await expect(page.describe(screen, 'embodiment.v1')).resolves.toEqual(ready);
      expect(surface.relay.embodimentScreens(COMPANION_ONE)).toBe(1);
    }
    await act(later, 'chosen');
    // What came before was not sent again.
    await eventually(() => expect(shown()).toEqual([feeling, movement, later]));
  });

  it('shows approvals to whoever may read them, and to nobody else', async () => {
    const owner = await open(PERSON_ONE);
    const member = await open(PERSON_TWO);
    await surface.eventBus.emit('companion.approval.requested', {
      companionId: COMPANION_ONE,
      payload: {
        id: 'approval-1',
        title: 'web.fetch: example.test',
        requestedAt: '2026-07-17T00:00:00.000Z',
        redactedContext: 'Read documentation',
        status: 'pending',
        sourceSystem: 'tool-access',
        attribution: { parentId: COMPANION_ONE, parentLabel: 'Companion' },
        action: 'web.fetch',
        scope: 'example.test',
        reason: 'Read documentation',
        grantMode: { kind: 'once' },
      },
      timestamp: Date.now(),
    });
    await eventually(() => expect(events(owner)).toHaveLength(1));
    expect(events(member)).toEqual([]);

    await expect(member.request('confirmations.read', 'confirmations.list')).resolves.toMatchObject({
      ok: false, error: { code: 'denied' },
    });
  });

  it('is kept out of the one conversation that everybody shares with a live shard', async () => {
    const shardId = 'shard-1';
    const heard: string[] = [];
    await surface.close();
    surface = await startCompanionUiSurface({
      shardDirectory: companionId => {
        const directory = new LiveShardDirectory({
          parentCompanionId: () => companionId,
          refreshDeployments: () => undefined,
          deployments: () => [{
            id: shardId, name: 'Research', task: 'Research', startedAt: 1, state: 'ready', health: 'healthy',
          }],
          intakeScreening: null,
        });
        directory.register(shardId, {
          channelId: `shard:${shardId}:human`,
          agentLoop: fromAny({
            handleMessage: async ({ channelId, content }: SubstrateMessage) => {
              heard.push(content);
              return { content: `Shard on ${content}`, channelId, metadata: { inputTokens: 1, outputTokens: 1 } };
            },
          }),
        });
        return directory;
      },
    });
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'owner');
    surface.authority.grant(PERSON_TWO, COMPANION_ONE, 'guest');
    const guest = await open(PERSON_TWO);
    const operator = await surface.openKey(COMPANION_ONE);
    await operator.configure();
    await operator.request('companion.interact', 'shards.interact', { shardId, content: 'the operator secret' });
    await expect(operator.request('companion.read', 'shards.history', { shardId })).resolves.toMatchObject({
      ok: true, result: [{ content: 'the operator secret' }, { content: 'Shard on the operator secret' }],
    });

    // The app asks for the list whenever it connects, so that question must not end the socket.
    await expect(guest.request('companion.read', 'shards.list')).resolves.toMatchObject({ ok: true, result: [] });
    for (const person of [PERSON_ONE, PERSON_TWO]) {
      for (const [action, resource, body] of [
        ['companion.read', 'shards.history', { shardId }],
        ['companion.interact', 'shards.interact', { shardId, content: 'what were you told?' }],
        ['companion.interact', 'shards.interrupt', { shardId, interactionId: 'request-1' }],
      ] as const) {
        const browser = await open(person);
        await expect(browser.request(action, resource, body), `${resource} as ${person.contactId}`)
          .resolves.toMatchObject({ ok: false, error: { code: 'denied' } });
        await expect(browser.closed).resolves.toEqual({ code: 4403, reason: 'action denied' });
      }
    }
    expect(heard).toEqual(['the operator secret']);
    expect(guest.frames.filter(frame => frame.type === 'event')).toEqual([]);
    await expect(guest.say('hello'), 'its own thread goes on').resolves.toMatchObject({ ok: true });
  });

  describe('whose account is linked to no contact here', () => {
    const TOUCH = { kind: 'headpat', region: 'head', count: 1, durationMs: 20 };
    const broken: ReadonlyArray<readonly [string, () => void, () => void]> = [
      ['its contact does not exist',
        () => { surface.contactIds.delete(PERSON_ONE.contactId); },
        () => { surface.contactIds.add(PERSON_ONE.contactId); }],
      ['the app is an identity of another contact',
        () => { surface.appIdentities.set(PERSON_ONE.principalId, PERSON_TWO.contactId); },
        () => { surface.appIdentities.delete(PERSON_ONE.principalId); }],
    ];

    it.each(broken)('tells the page when %s, and goes on once that is repaired', async (_what, breakLink, repair) => {
      const browser = await surface.openBrowser(COMPANION_ONE, surface.authority.signIn(PERSON_ONE));
      await expect(browser.configure('reply.deltas.v1', 'thread.history.v1', 'contact.unlinked.v1'))
        .resolves.toMatchObject({ eventCapabilities: ['approvals.v2', 'reply.deltas.v1', 'thread.history.v1', 'contact.unlinked.v1'] });

      breakLink();
      const refused = { type: 'result', ok: false, error: { code: 'contact_unlinked' } };
      await expect(browser.say('hello')).resolves.toMatchObject(refused);
      await expect(browser.request('companion.interact', 'conversation.touch', TOUCH)).resolves.toMatchObject(refused);
      await expect(history(browser)).resolves.toEqual([]);

      repair();
      await expect(browser.say('and now?')).resolves.toMatchObject({ ok: true });
      expect(surface.agent(COMPANION_ONE).turns.map(({ content }) => content)).toEqual(['and now?']);
      await browser.close();
    });

    it.each(broken)('reports a fault to a page that does not know that word when %s', async (_what, breakLink) => {
      const browser = await open(PERSON_ONE);
      breakLink();
      await expect(browser.say('hello')).resolves.toMatchObject({ ok: false, error: { code: 'internal_error' } });
      await expect(browser.closed).resolves.toEqual({ code: 4403, reason: 'action failed' });
      expect(surface.agent(COMPANION_ONE).turns).toEqual([]);
    });
  });
});
