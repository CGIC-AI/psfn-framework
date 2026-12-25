import { validateToolArguments } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EmbodimentActionPayload } from '../../shared/contracts/embodiment-action.js';
import { EventBus } from '../../shared/event-bus.js';
import { embodyEntry } from '../../test-support/embody-entry.js';
import { bodyMovementLine } from '../session/body-movement.js';
import { CompanionBody } from './body.js';
import { createEmbodyTool } from './embody-tool.js';

describe('embody tool', () => {
  let shown: EmbodimentActionPayload[];
  let hasScreen: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
  let tool: ReturnType<typeof createEmbodyTool>;

  beforeEach(() => {
    vi.useFakeTimers();
    const bus = new EventBus();
    shown = [];
    bus.on('agent.embodiment.action', (action) => { shown.push(action); });
    hasScreen = vi.fn(async () => true);
    tool = createEmbodyTool({ body: new CompanionBody(bus), hasScreen });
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

  it('moves her body and tells her what it shows', async () => {
    const { text, details } = await embody({
      expression: 'amusement', intensity: 0.8, gesture: 'laugh', gaze: 'partner', pose: 'mood', hold_seconds: 4.5,
    });

    expect(shown).toEqual([expect.objectContaining({
      provenance: 'chosen',
      expression: 'amusement',
      intensity: 0.8,
      gesture: 'laugh',
      gaze: 'partner',
      pose: 'mood',
      holdMs: 4_500,
    })]);
    expect(text).toContain('amusement at 0.8, gesture laugh, gaze partner, pose mood, for 4.5 seconds');
    expect(details).not.toHaveProperty('isError', true);
    // Her memory reads the same sentence later, without the "You".
    expect(bodyMovementLine(embodyEntry({ id: 1, channelId: 'room', timestamp: 1 }, text)))
      .toMatch(/^\[body movement\] amusement at 0\.8, gesture laugh, /);
  });

  it.each([
    ['a screen is connected', async () => true, 'A screen that can show it was connected at that moment.'],
    ['no screen is connected', async () => false,
      'No screen that can show it was connected at that moment, so nobody could see it.'],
    ['the gateway does not answer', async () => { throw new Error('gateway socket closed: /run/example.sock'); },
      'Whether a screen was connected at that moment could not be checked.'],
  ])('says honestly when %s', async (_case, answer, sentence) => {
    hasScreen.mockImplementation(answer);

    const { text, details } = await embody({ gesture: 'wave' });

    expect(shown).toHaveLength(1);
    expect(text.endsWith(sentence)).toBe(true);
    // She moved either way: this is an answer, not a failure.
    expect(details).not.toHaveProperty('isError', true);
    expect(text).not.toContain('example.sock');
  });

  it('refuses an empty call', async () => {
    const { text, details } = await embody({});

    expect(details).toMatchObject({ isError: true, errorClass: 'invalid_input' });
    expect(text).toContain('expression, intensity, gesture, gaze, pose, hold_seconds');
    expect(shown).toEqual([]);
    expect(hasScreen).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown expression', { expression: 'smug' }],
    ['an unknown gesture', { gesture: 'moonwalk' }],
    ['an unknown gaze', { gaze: 'camera' }],
    ['an unknown pose', { pose: 'sitting' }],
    ['more than full intensity', { expression: 'joy', intensity: 1.5 }],
    ['a hold beyond the contract', { gesture: 'nod', hold_seconds: 31 }],
    ['a hold too short to see', { gesture: 'nod', hold_seconds: 0.1 }],
  ])('refuses %s, before and inside the call', async (_case, params) => {
    const schemaCheck = (): unknown => validateToolArguments(tool, {
      type: 'toolCall', id: 'call-1', name: 'embody', arguments: params,
    });
    expect(schemaCheck).toThrow();

    const { details } = await embody(params);
    expect(details).toMatchObject({ isError: true, errorClass: 'invalid_input' });
    expect(shown).toEqual([]);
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
    expect(hasScreen).toHaveBeenCalledTimes(6);
    expect(last.details).toMatchObject({
      isError: true, errorClass: 'rate_limited', retryHint: 'retry_after_delay',
    });
    expect(last.text).toContain('30 seconds');

    await vi.advanceTimersByTimeAsync(30_000);
    expect((await embody({ gesture: 'nod' })).details).not.toHaveProperty('isError', true);
  });
});
