import { act, cleanup, fireEvent, render } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EmbodimentAction } from '../lib/embodiment/actions.js';
import { buildSpriteManifest } from '../lib/sprites/manifest.js';
import { AvatarView } from './avatar-view.js';
import type { CompanionStage } from './companion-stage.js';

const stage = vi.hoisted(() => ({ props: null as unknown }));
vi.mock('./companion-stage.js', () => ({
  CompanionStage: (props: unknown) => { stage.props = props; return <canvas data-testid="body" />; },
}));
const body = () => stage.props as ComponentProps<typeof CompanionStage>;

afterEach(cleanup);

function timeSource(...times: number[]) {
  let index = 0;
  return () => times[index++] ?? times.at(-1) ?? 0;
}

function renderAvatar(now: () => number, onInteraction = vi.fn()) {
  return {
    onInteraction,
    ...render(
      <AvatarView
        animated
        label="Companion"
        manifest={null}
        now={now}
        onInteraction={onInteraction}
        state="attentive"
      />,
    ),
  };
}

describe('avatar view interactions', () => {
  it('keeps the panel for a companion with no avatar and offers appearance selection', () => {
    const onChooseAppearance = vi.fn();
    const { getByRole, getByText, queryByLabelText, container } = render(
      <AvatarView animated label="Canopy" displayMode="none" manifest={null} panel={<p>Her words</p>}
        onChooseAppearance={onChooseAppearance} onInteraction={vi.fn()} state="attentive" />,
    );
    expect(container.querySelector('.avatar-character')).toBeNull();
    expect(queryByLabelText(/head: tap/)).toBeNull();
    expect(getByText('Her words')).toBeTruthy();
    fireEvent.click(getByRole('button', { name: 'Choose an appearance' }));
    expect(onChooseAppearance).toHaveBeenCalledOnce();
  });

  it('waits for an answer about her own avatar before it offers another, and asks again after a failure', () => {
    const onRetry = vi.fn();
    const props = { animated: true, label: 'Canopy', displayMode: 'none', manifest: null, onInteraction: vi.fn(), state: 'attentive' } as const;
    const { getByRole, getByText, queryByRole, rerender } = render(<AvatarView {...props} looking />);
    expect(getByText('One moment…')).toBeTruthy();
    expect(queryByRole('button')).toBeNull();
    rerender(<AvatarView {...props} onRetry={onRetry} />);
    fireEvent.click(getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('turns a head tap into one immediate headpat reaction', () => {
    const view = renderAvatar(timeSource(1_000, 1_080));
    const head = view.getByRole('button', { name: /head: tap or drag/i });

    fireEvent.pointerDown(head, { pointerId: 1, clientX: 40, clientY: 40 });
    fireEvent.pointerUp(head, { pointerId: 1, clientX: 40, clientY: 40 });

    expect(view.onInteraction).toHaveBeenCalledTimes(1);
    expect(view.onInteraction).toHaveBeenCalledWith({
      kind: 'headpat', region: 'head', durationMs: 80,
    });
    expect(view.getByRole('status').dataset.reaction).toBe('headpat');
  });

  it('classifies a head drag as petting with a distinct local reaction', () => {
    const view = renderAvatar(timeSource(2_000, 2_180));
    const head = view.getByRole('button', { name: /head: tap or drag/i });

    fireEvent.pointerDown(head, { pointerId: 2, clientX: 20, clientY: 20 });
    fireEvent.pointerUp(head, { pointerId: 2, clientX: 38, clientY: 20 });

    expect(view.onInteraction).toHaveBeenCalledWith({
      kind: 'petting', region: 'head', durationMs: 180,
    });
    expect(view.getByRole('status').dataset.reaction).toBe('petting');
  });

  it('classifies a body long press as a hug', () => {
    const view = renderAvatar(timeSource(3_000, 3_550));
    const body = view.getByRole('button', { name: /body: long press/i });

    fireEvent.pointerDown(body, { pointerId: 3, clientX: 50, clientY: 90 });
    fireEvent.pointerUp(body, { pointerId: 3, clientX: 50, clientY: 90 });

    expect(view.onInteraction).toHaveBeenCalledWith({
      kind: 'hug', region: 'body', durationMs: 550,
    });
    expect(view.getByRole('status').dataset.reaction).toBe('hug');
  });

  it('waits for a second cheek tap before emitting one kiss', () => {
    const view = renderAvatar(timeSource(4_000, 4_060, 4_300, 4_360));
    const cheek = view.getByRole('button', { name: /cheek: double tap/i });

    fireEvent.pointerDown(cheek, { pointerId: 4, clientX: 46, clientY: 48 });
    fireEvent.pointerUp(cheek, { pointerId: 4, clientX: 46, clientY: 48 });
    expect(view.onInteraction).not.toHaveBeenCalled();

    fireEvent.pointerDown(cheek, { pointerId: 5, clientX: 46, clientY: 48 });
    fireEvent.pointerUp(cheek, { pointerId: 5, clientX: 46, clientY: 48 });

    expect(view.onInteraction).toHaveBeenCalledTimes(1);
    expect(view.onInteraction).toHaveBeenCalledWith({
      kind: 'kiss', region: 'cheek', durationMs: 60,
    });
    expect(view.getByRole('status').dataset.reaction).toBe('kiss');
  });

  it('uses the full-body avatar expression entry when sprite sheets are available', () => {
    const { container } = render(
      <AvatarView
        animated={false}
        label="Companion"
        manifest={buildSpriteManifest()}
        onInteraction={vi.fn()}
        state="attentive"
      />,
    );

    expect(container.querySelector<HTMLElement>('.avatar-character')?.dataset.spriteEntry)
      .toBe('expr.neutral.avatar');
    expect(container.querySelector<HTMLElement>('.sprite-image')?.style.backgroundImage)
      .toContain('expr-avatar.png');
  });
});

describe('touching her 3D body', () => {
  const inputs = {
    avatar: new File(['a model'], 'canopy.vrm'), quality: 'auto', turn: 'listening', action: null, voice: null, acts: true,
  } as const;
  const mood = (id: string): EmbodimentAction =>
    ({ id, provenance: 'automatic', expression: 'curiosity', intensity: 1, holdMs: 1000, timestamp: '2026-01-01T00:00:00.000Z' });

  function renderBody(fields: Partial<ComponentProps<typeof AvatarView>> = {}) {
    const clock = { now: 10_000 };
    const onInteraction = vi.fn();
    const props = {
      animated: true, body: inputs, displayMode: 'model', label: 'Canopy', manifest: null, now: () => clock.now,
      onInteraction, state: 'attentive', ...fields,
    } as const;
    const view = render(<AvatarView {...props} />);
    const pointer = (type: string, init: { pointerId?: number; clientX?: number } = {}) =>
      new PointerEvent(type, { pointerId: 1, clientX: 100, clientY: 100, bubbles: true, ...init });
    return {
      ...view, clock, onInteraction,
      again: (next: Partial<ComponentProps<typeof AvatarView>>) => { view.rerender(<AvatarView {...props} {...next} />); },
      /** Touches a region; true when the stroke is hers and does not turn the view. */
      touch(region: 'head' | 'cheek' | 'body') {
        let kept = false;
        const down = pointer('pointerdown');
        // The page hears the same event after the canvas did.
        act(() => { kept = body().onTouch(region, down); window.dispatchEvent(down); });
        return kept;
      },
      then(type: string, ms: number, init?: { pointerId?: number; clientX?: number }) {
        clock.now += ms;
        act(() => { window.dispatchEvent(pointer(type, init)); });
      },
    };
  }

  it('answers a tap on the head and a stroke over it, without turning the view', () => {
    const { touch, then, onInteraction, getByRole } = renderBody();
    expect(touch('head')).toBe(true);
    then('pointerup', 80);
    expect(onInteraction).toHaveBeenLastCalledWith({ kind: 'headpat', region: 'head', durationMs: 80 });
    expect(getByRole('status').dataset.reaction).toBe('headpat');
    expect(body().action).toMatchObject({ provenance: 'automatic', expression: 'joy', gaze: 'partner' });
    touch('head');
    then('pointermove', 100, { clientX: 140 });
    then('pointerup', 100, { clientX: 150 });
    expect(onInteraction).toHaveBeenLastCalledWith({ kind: 'petting', region: 'head', durationMs: 200 });
    expect(onInteraction).toHaveBeenCalledTimes(2);
  });

  it('takes a still hand on the body for a hug, and a moving one for a turn of the view', () => {
    const { touch, then, onInteraction } = renderBody();
    expect(touch('body')).toBe(false);
    then('pointermove', 300, { clientX: 130 });
    then('pointerup', 400, { clientX: 101 });
    expect(onInteraction).not.toHaveBeenCalled();
    touch('body');
    then('pointermove', 300, { clientX: 104 });
    then('pointerup', 300, { clientX: 104 });
    expect(onInteraction).toHaveBeenCalledExactlyOnceWith({ kind: 'hug', region: 'body', durationMs: 600 });
  });

  it.each([
    ['a second finger zooms', 'pointerdown', { pointerId: 2 }],
    ['the system takes the touch away', 'pointercancel', {}],
  ])('forgets a touch when %s', (_name, type, init) => {
    const { touch, then, onInteraction } = renderBody();
    touch('body');
    then(type, 200, init);
    then('pointerup', 600);
    expect(onInteraction).not.toHaveBeenCalled();
    touch('head');
    then('pointerup', 50);
    expect(onInteraction).toHaveBeenCalledOnce();
  });

  it('acts out whatever came last, her mood or a touch', () => {
    const { getByRole, again } = renderBody({ body: { ...inputs, action: mood('first') } });
    expect(body().action?.id).toBe('first');
    fireEvent.click(getByRole('button', { name: 'Hug' }));
    expect(body().action).toMatchObject({ expression: 'love' });
    again({ body: { ...inputs, action: mood('second') } });
    expect(body().action?.id).toBe('second');
    again({ body: inputs });
    expect(body().action).toBeNull();
  });

  it('only waits here while she acts on another device', () => {
    renderBody({ body: { ...inputs, action: mood('first'), acts: false } });
    expect(body()).toMatchObject({ turn: 'idle', action: null });
  });

  it('is fetched when somebody first looks, and then stays', () => {
    const { queryByTestId, getByTestId, again } = renderBody({ active: false });
    expect(queryByTestId('body')).toBeNull();
    again({ active: true });
    const canvas = getByTestId('body');
    again({ active: false });
    expect(getByTestId('body')).toBe(canvas);
    expect(body().active).toBe(false);
  });
});
