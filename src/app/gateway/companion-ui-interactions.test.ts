import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  COMPANION_ONE,
  eventually,
  PERSON_ONE,
  PERSON_TWO,
  startCompanionUiSurface,
  type CompanionUiSurface,
} from './__tests__/companion-ui-surface.js';

// psfn-framework-13otc: a request id is chosen by the browser, so it may only
// ever name a turn of the socket that sent it.
describe('Companion UI interactions belong to one socket', () => {
  let surface: CompanionUiSurface;

  beforeEach(async () => {
    surface = await startCompanionUiSurface();
    surface.authority.grant(PERSON_ONE, COMPANION_ONE, 'owner');
    surface.authority.grant(PERSON_TWO, COMPANION_ONE, 'member');
  });

  afterEach(async () => { await surface.close(); });

  /** Turns wait until the test lets them finish or the agent is told to stop them. */
  function holdTurns() {
    const releases: Array<() => void> = [];
    const aborted: string[] = [];
    surface.agent(COMPANION_ONE).respond = async ({ message, signal }) => {
      await new Promise<void>(resolve => {
        releases.push(resolve);
        signal.addEventListener('abort', () => { aborted.push(message.content); resolve(); }, { once: true });
      });
      return `Reply to: ${message.content}`;
    };
    return { aborted, release: () => { for (const release of releases) release(); } };
  }

  it('never lets one person interrupt another person\'s turn by naming its request id', async () => {
    const held = holdTurns();
    const first = await surface.openBrowser(COMPANION_ONE, surface.authority.signIn(PERSON_ONE));
    const second = await surface.openBrowser(COMPANION_ONE, surface.authority.signIn(PERSON_TWO));
    await first.configure();
    await second.configure();

    first.send('companion.interact', 'conversation.interact', { content: 'a private question' }, 'turn-1');
    await eventually(() => expect(surface.agent(COMPANION_ONE).turns).toHaveLength(1));

    await expect(second.request('companion.interact', 'conversation.interrupt', { interactionId: 'turn-1' }))
      .resolves.toMatchObject({ ok: true, result: { interrupted: false, interactionId: 'turn-1' } });
    expect(held.aborted).toEqual([]);

    held.release();
    await expect(first.result('turn-1')).resolves.toMatchObject({
      ok: true, result: { content: 'Reply to: a private question' },
    });
  });

  it('keeps equal request ids on two sockets apart and still lets the owner stop its own turn', async () => {
    const held = holdTurns();
    const first = await surface.openBrowser(COMPANION_ONE, surface.authority.signIn(PERSON_ONE));
    const second = await surface.openBrowser(COMPANION_ONE, surface.authority.signIn(PERSON_TWO));
    await first.configure();
    await second.configure();

    first.send('companion.interact', 'conversation.interact', { content: 'first person' }, 'same-id');
    await eventually(() => expect(surface.agent(COMPANION_ONE).turns).toHaveLength(1));
    second.send('companion.interact', 'conversation.interact', { content: 'second person' }, 'same-id');
    await eventually(() => expect(surface.agent(COMPANION_ONE).turns).toHaveLength(2));

    await expect(first.request('companion.interact', 'conversation.interrupt', { interactionId: 'same-id' }))
      .resolves.toMatchObject({ ok: true, result: { interrupted: true, interactionId: 'same-id' } });
    await expect(first.result('same-id')).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(held.aborted).toEqual(['first person']);

    held.release();
    await expect(second.result('same-id')).resolves.toMatchObject({
      ok: true, result: { content: 'Reply to: second person' },
    });
    // A stopped turn is over: naming it again finds nothing.
    await expect(first.request('companion.interact', 'conversation.interrupt', { interactionId: 'same-id' }))
      .resolves.toMatchObject({ ok: true, result: { interrupted: false, interactionId: 'same-id' } });
  });

  // psfn-framework-glipp
  it('lets a key owner stop a streaming typed reply and go on in the same socket', async () => {
    const agent = surface.agent(COMPANION_ONE);
    let late: () => Promise<void> = async () => undefined;
    let stopped = false;
    agent.respond = async ({ signal, stream }) => {
      late = () => stream(' must not arrive');
      await stream('A long story');
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      stopped = true;
      return '';
    };
    const owner = await surface.openKey(COMPANION_ONE);
    await owner.configure('reply.deltas.v1');

    const turn = owner.send('companion.interact', 'conversation.interact', { content: 'tell me a story' });
    await eventually(() => expect(owner.deltas(turn)).toBe('A long story'));
    await expect(owner.request('companion.interact', 'conversation.interrupt', { interactionId: turn }))
      .resolves.toMatchObject({ ok: true, result: { interrupted: true, interactionId: turn } });
    await expect(owner.result(turn)).resolves.toMatchObject({ ok: false, error: { code: 'cancelled' } });
    expect(stopped).toBe(true);

    await late();
    agent.respond = async () => 'Of course.';
    await expect(owner.say('something shorter')).resolves.toMatchObject({ ok: true, result: { content: 'Of course.' } });
    expect(owner.deltas(turn)).toBe('A long story');
  });
});
