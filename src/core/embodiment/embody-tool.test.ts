import { validateToolArguments } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AvatarMotion } from '../../shared/contracts/avatar-manifest.js';
import type { EmbodimentActionPayload } from '../../shared/contracts/embodiment-action.js';
import { EventBus } from '../../shared/event-bus.js';
import { embodyEntry } from '../../test-support/embody-entry.js';
import { bodyMovementLine } from '../session/body-movement.js';
import { CompanionBody } from './body.js';
import { createEmbodyTool } from './embody-tool.js';

const LONGEST_NAME = 'a-motion-with-the-longest-name-that-her-avatar-is-allowed-to-hav';

const motion = (id: string, loop = false): AvatarMotion => ({
  id, kind: 'gesture', gesture: 'celebrate', loop, sha256: 'a'.repeat(64), bytes: 1,
});

describe('embody tool', () => {
  let shown: EmbodimentActionPayload[];
  let motions: AvatarMotion[];
  let screens: ReturnType<typeof vi.fn<() => Promise<number>>>;
  let tool: ReturnType<typeof createEmbodyTool>;

  beforeEach(() => {
    vi.useFakeTimers();
    const bus = new EventBus();
    shown = [];
    bus.on('agent.embodiment.action', (action) => { shown.push(action); });
    motions = [motion('stretch'), motion('slow-dance', true), motion('gesture-celebrate')];
    screens = vi.fn(async () => 1);
    tool = createEmbodyTool({ body: new CompanionBody(bus), motions: { list: () => motions }, screens });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function embody(params: Record<string, unknown>): Promise<{ text: string; details: Record<string, unknown> }> {
    const result = await tool.execute('call-1', params);
    const [content] = result.content;
    if (content?.type !== 'text') throw new Error('embody answers with text');
    return { text: content.text, details: result.details };
  }

  /** What later turns, her memory and her nightly review read of an answer. */
  const remembered = (text: string): string | null =>
    bodyMovementLine(embodyEntry({ id: 1, channelId: 'room', timestamp: 1 }, text));

  it('moves her body and tells her what it shows', async () => {
    const { text, details } = await embody({
      expression: 'amusement', intensity: 0.8, gesture: 'laugh', gaze: 'partner', pose: 'mood',
      ears: 'back', tail: 'wag', hold_seconds: 4.5,
    });

    expect(shown).toEqual([expect.objectContaining({
      provenance: 'chosen',
      expression: 'amusement',
      intensity: 0.8,
      gesture: 'laugh',
      gaze: 'partner',
      pose: 'mood',
      ears: 'back',
      tail: 'wag',
      holdMs: 4_500,
    })]);
    expect(text).toBe('You show amusement at 0.8, its posture once, gesture laugh, gaze partner, ears back, tail wag, '
      + 'for 4.5 seconds. One screen that shows you was connected at that moment.');
    expect(details).not.toHaveProperty('isError', true);
    // Her memory reads the same sentence later, without the "You".
    expect(remembered(text)).toMatch(/^\[body movement\] amusement at 0\.8, its posture once, gesture laugh, /);
  });

  it('lowers her eyelids and lets her blush', async () => {
    const { text } = await embody({ eyes: 'half', blush: 'deep', hold_seconds: 5 });
    expect(shown).toEqual([expect.objectContaining({ eyes: 'half', blush: 'deep' })]);
    expect(text).toContain('eyes half, blush deep, for 5 seconds');
  });

  it('tells her how long a hold goes on that she adds something to', async () => {
    await embody({ expression: 'joy', hold_seconds: 600 });
    expect(shown[0]).toMatchObject({ holdMs: 30_000, keepMs: 600_000 });

    await vi.advanceTimersByTimeAsync(10_700);
    expect((await embody({ gesture: 'wave' })).text).toContain('You show joy at 0.7, gesture wave, for 589.3 seconds.');
  });

  it('does not say of the posture of a mood that she holds it', async () => {
    expect((await embody({ expression: 'joy', pose: 'mood', hold_seconds: 600 })).text)
      .toContain('You show joy at 0.7, its posture once, for 600 seconds.');
    expect((await embody({ gaze: 'up' })).text).toContain('You show joy at 0.7, gaze up, for 600 seconds.');
  });

  it('changes what is behind her, which is no movement of hers', async () => {
    const alone = await embody({ backdrop: 'studio', light: 'night' });
    expect(shown[0]).toMatchObject({ backdrop: 'studio', light: 'night' });
    expect(alone.text).toContain('You show a new picture behind you: backdrop studio, light night. One screen');

    const both = await embody({ gesture: 'wave', light: 'day' });
    expect(both.text)
      .toContain('You show neutral at 0, gesture wave, for 6 seconds, and a new picture behind you: light day. One screen');

    const during = await embody({ light: 'evening' });
    expect(during.text).toContain('You show neutral at 0, for 6 seconds, and a new picture behind you: light evening.');
  });

  it('lets go of everything she holds', async () => {
    await embody({ expression: 'pride', tail: 'up', hold_seconds: 3_600 });
    const { text } = await embody({ hold_seconds: 0 });

    expect(shown.map(({ provenance }) => provenance)).toEqual(['chosen', 'automatic']);
    expect(text).toBe('You show neutral at 0, as you feel it, and hold nothing any more. '
      + 'One screen that shows you was connected at that moment.');
    // Without it a later turn would still believe the hold.
    expect(remembered(text)).toMatch(/^\[body movement\] neutral at 0, as you feel it, and hold nothing any more\./);

    const again = await embody({ hold_seconds: 0 });
    expect(shown).toHaveLength(2);
    expect(again.text).toBe('You hold nothing: your body follows what you feel.');
    expect(again.details).not.toHaveProperty('isError', true);
    expect(remembered(again.text)).toBeNull();
  });

  describe('her motions by name', () => {
    it('plays one that is in her avatar at that moment', async () => {
      const { text } = await embody({ motion: 'stretch' });
      expect(shown[0]).toMatchObject({ motion: 'stretch' });
      expect(text).toContain('You show neutral at 0, motion stretch, for 6 seconds.');

      motions = [motion('bow')];
      expect((await embody({ motion: 'stretch' })).details).toMatchObject({ isError: true });
      await embody({ motion: 'bow' });
      expect(shown[1]).toMatchObject({ motion: 'bow' });
    });

    it('holds only one that goes on by itself through what she adds', async () => {
      await embody({ motion: 'slow-dance', hold_seconds: 60 });
      await embody({ gesture: 'wave' });
      expect(shown[1]).toMatchObject({ motion: 'slow-dance', gesture: 'wave' });

      await embody({ motion: 'stretch' });
      await embody({ gesture: 'nod' });
      expect(shown[3]).not.toHaveProperty('motion');
    });

    it('refuses an unknown one and names those she has to call by their name', async () => {
      const { text, details } = await embody({ gesture: 'wave', motion: 'moonwalk' });

      expect(details).toMatchObject({ isError: true, errorClass: 'invalid_input' });
      expect(text).toBe('You have no motion with that name. Yours are stretch, slow-dance.');
      expect(shown).toEqual([]);

      motions = [];
      expect((await embody({ motion: 'stretch' })).text)
        .toBe('You have no motion with that name. There is none you could call by a name right now.');
    });
  });

  // She may be in a room or with somebody else, so the answer says nothing more about the screens of other people.
  it.each<[string, number, string]>([
    // The device she speaks from may show her all the same: not every one follows her tool.
    ['no screen', 0, 'No screen that follows embody was connected at that moment, so nobody could see it.'],
    ['one screen', 1, 'One screen that shows you was connected at that moment.'],
    ['several screens', 2, '2 screens that show you were connected at that moment.'],
  ])('says honestly that there was %s', async (_case, connected, sentence) => {
    screens.mockResolvedValue(connected);

    const { text, details } = await embody({ gesture: 'wave' });

    expect(shown).toHaveLength(1);
    expect(text).toBe(`You show neutral at 0, gesture wave, for 6 seconds. ${sentence}`);
    // She moved either way: this is an answer, not a failure.
    expect(details).not.toHaveProperty('isError', true);
  });

  it('says honestly when the gateway does not answer', async () => {
    screens.mockRejectedValue(new Error('gateway socket closed: /run/example.sock'));

    const { text, details } = await embody({ gesture: 'wave' });

    expect(shown).toHaveLength(1);
    expect(text).toMatch(/Whether a screen was connected at that moment could not be checked\.$/);
    expect(details).not.toHaveProperty('isError', true);
    expect(text).not.toContain('example.sock');
  });

  it('answers so briefly that later turns still know the movement', async () => {
    const everything = {
      expression: 'disappointment', intensity: 0.99, gesture: 'head_shake', gaze: 'partner', pose: 'listening',
      ears: 'twitch', tail: 'swish', eyes: 'closed', blush: 'light', backdrop: 'apartment', light: 'evening', hold_seconds: 3_599.9,
    };
    for (const connected of [0, 1, 12]) {
      screens.mockResolvedValueOnce(connected);
      expect(remembered((await embody(everything)).text)).toContain('disappointment at 0.99, gesture head_shake');
    }
    screens.mockRejectedValueOnce(new Error('gateway socket closed'));
    expect(remembered((await embody(everything)).text)).toContain('disappointment at 0.99, gesture head_shake');

    motions = [motion(LONGEST_NAME)];
    const long = await embody({ ...everything, motion: LONGEST_NAME });
    expect(shown.at(-1)).toMatchObject({ motion: LONGEST_NAME });
    expect(remembered(long.text)).toContain('tail swish, eyes closed, blush light, a motion, for 3599.9 seconds');
  });

  it('says that a mood posture is taken once and only her face keeps the expression', () => {
    expect(tool.parameters).toHaveProperty('properties.pose.description',
      'How you hold your whole body. mood is the posture of your expression, taken once; your face keeps the expression.');
  });

  it('refuses an empty call', async () => {
    const { text, details } = await embody({});

    expect(details).toMatchObject({ isError: true, errorClass: 'invalid_input' });
    expect(text).toContain(
      'expression, intensity, gesture, gaze, pose, ears, tail, eyes, blush, motion, backdrop, light, hold_seconds',
    );
    expect(shown).toEqual([]);
    expect(screens).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown expression', { expression: 'smug' }],
    ['an unknown gesture', { gesture: 'moonwalk' }],
    ['an unknown gaze', { gaze: 'camera' }],
    ['an unknown pose', { pose: 'sitting' }],
    ['unknown ears', { ears: 'round' }],
    ['an unknown tail', { tail: 'none' }],
    ['unknown eyes', { eyes: 'open' }],
    ['an unknown blush', { blush: 'green' }],
    ['a backdrop that only a person can pick', { backdrop: 'picture' }],
    ['an unknown light', { light: 'dawn' }],
    ['more than full intensity', { expression: 'joy', intensity: 1.5 }],
    ['a hold of more than an hour', { gesture: 'nod', hold_seconds: 3_601 }],
    ['a hold that ended before it began', { gesture: 'nod', hold_seconds: -1 }],
  ])('refuses %s, before and inside the call', async (_case, params) => {
    const schemaCheck = (): unknown => validateToolArguments(tool, {
      type: 'toolCall', id: 'call-1', name: 'embody', arguments: params,
    });
    expect(schemaCheck).toThrow();

    const { details } = await embody(params);
    expect(details).toMatchObject({ isError: true, errorClass: 'invalid_input' });
    expect(shown).toEqual([]);
  });

  it.each([
    ['a hold too short to see', { gesture: 'nod', hold_seconds: 0.1 }, 'from 0.5 to 3600'],
    ['letting go and doing something in one call', { gesture: 'nod', hold_seconds: 0 }, 'on its own'],
  ])('refuses %s and says how it goes', async (_case, params, hint) => {
    await embody({ expression: 'pride', hold_seconds: 60 });
    const { text, details } = await embody(params);

    expect(details).toMatchObject({ isError: true, errorClass: 'invalid_input' });
    expect(text).toContain(hint);
    expect(shown).toHaveLength(1);
  });

  it('does not take a sentence along', () => {
    expect(() => validateToolArguments(tool, {
      type: 'toolCall', id: 'call-1', name: 'embody', arguments: { gesture: 'wave', reason: 'because I missed her' },
    })).toThrow();
  });

  it('stops a loop and tells her when she can move again', async () => {
    let last = await embody({ gesture: 'nod' });
    for (let call = 0; call < 40; call += 1) last = await embody({ gesture: 'nod' });

    expect(shown).toHaveLength(6);
    expect(screens).toHaveBeenCalledTimes(6);
    expect(last.details).toMatchObject({
      isError: true, errorClass: 'rate_limited', retryHint: 'retry_after_delay',
    });
    expect(last.text).toContain('30 seconds');

    await vi.advanceTimersByTimeAsync(30_000);
    expect((await embody({ gesture: 'nod' })).details).not.toHaveProperty('isError', true);
  });
});
