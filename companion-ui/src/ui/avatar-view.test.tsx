import { act, cleanup, fireEvent, render } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KeepStroke } from '../lib/embodiment/finger.js';
import { FIRST_SCENE } from '../lib/embodiment/scene.js';
import type { TouchRegion } from '../lib/touch-interactions.js';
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
    expect(container.querySelector('.avatar-no-model p')).toBeNull();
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
    expect(view.queryByText(/Tap or stroke/)).toBeNull();
    const head = view.getByRole('button', { name: /head: tap or drag/i });

    fireEvent.pointerDown(head, { isPrimary: true, pointerId: 1, clientX: 40, clientY: 40 });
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

    fireEvent.pointerDown(head, { isPrimary: true, pointerId: 2, clientX: 20, clientY: 20 });
    fireEvent.pointerUp(head, { pointerId: 2, clientX: 38, clientY: 20 });

    expect(view.onInteraction).toHaveBeenCalledWith({
      kind: 'petting', region: 'head', durationMs: 180,
    });
    expect(view.getByRole('status').dataset.reaction).toBe('petting');
  });

  it('classifies a body long press as a hug', () => {
    const view = renderAvatar(timeSource(3_000, 3_550));
    const body = view.getByRole('button', { name: /body: long press/i });

    fireEvent.pointerDown(body, { isPrimary: true, pointerId: 3, clientX: 50, clientY: 90 });
    fireEvent.pointerUp(body, { pointerId: 3, clientX: 50, clientY: 90 });

    expect(view.onInteraction).toHaveBeenCalledWith({
      kind: 'hug', region: 'body', durationMs: 550,
    });
    expect(view.getByRole('status').dataset.reaction).toBe('hug');
  });

  it('waits for a second cheek tap before emitting one kiss', () => {
    const view = renderAvatar(timeSource(4_000, 4_060, 4_300, 4_360));
    const cheek = view.getByRole('button', { name: /cheek: tap, double tap/i });

    fireEvent.pointerDown(cheek, { isPrimary: true, pointerId: 4, clientX: 46, clientY: 48 });
    fireEvent.pointerUp(cheek, { pointerId: 4, clientX: 46, clientY: 48 });
    expect(view.onInteraction).not.toHaveBeenCalled();

    fireEvent.pointerDown(cheek, { isPrimary: true, pointerId: 5, clientX: 46, clientY: 48 });
    fireEvent.pointerUp(cheek, { pointerId: 5, clientX: 46, clientY: 48 });

    expect(view.onInteraction).toHaveBeenCalledTimes(1);
    expect(view.onInteraction).toHaveBeenCalledWith({
      kind: 'kiss', region: 'cheek', durationMs: 60,
    });
    expect(view.getByRole('status').dataset.reaction).toBe('kiss');
  });

  it.each([
    ['the right button', { button: 2, isPrimary: true }],
    ['a second finger', { button: 0, isPrimary: false }],
  ])('does not take %s for a touch', (_name, init) => {
    vi.useFakeTimers();
    try {
      const onTouching = vi.fn();
      const onInteraction = vi.fn();
      const view = render(<AvatarView animated label="Companion" manifest={null} onInteraction={onInteraction} onTouching={onTouching} state="attentive" />);
      const head = view.getByRole('button', { name: /head: tap or drag/i });

      // The menu of the page may swallow the release, so none comes here.
      fireEvent.pointerDown(head, { pointerId: 1, clientX: 40, clientY: 40, ...init });
      act(() => { vi.advanceTimersByTime(2_000); });
      fireEvent.pointerMove(window, { pointerId: 1, clientX: 90, clientY: 40 });
      fireEvent.pointerUp(window, { pointerId: 1, clientX: 90, clientY: 40 });

      expect(onTouching).not.toHaveBeenCalled();
      expect(view.queryByRole('status')).toBeNull();
      expect(onInteraction).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('kisses instead of touching for as long as it is switched on, and shows where', () => {
    const view = renderAvatar(timeSource(1_000, 1_080, 5_000, 5_080));
    const kiss = view.getByRole('button', { name: 'Kiss instead of touch' });
    const head = view.getByRole('button', { name: /head/ });
    expect(kiss.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(kiss);
    expect(kiss.getAttribute('aria-pressed')).toBe('true');
    fireEvent.pointerDown(head, { pointerId: 1, isPrimary: true, button: 0, clientX: 40, clientY: 50 });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 40, clientY: 50 });
    expect(view.onInteraction).toHaveBeenLastCalledWith({ kind: 'kiss', region: 'head', durationMs: 80 });
    expect(view.getByRole('status').textContent).toBe('Kiss on the head ♥');
    expect(view.container.querySelector<HTMLElement>('.avatar-kiss-mark')!.style.left).toBe('40px');
    fireEvent.click(kiss);
    fireEvent.pointerDown(head, { pointerId: 1, isPrimary: true, button: 0, clientX: 40, clientY: 50 });
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 40, clientY: 50 });
    expect(view.onInteraction).toHaveBeenLastCalledWith({ kind: 'headpat', region: 'head', durationMs: 80 });
  });

  it('opens no menu over her, which would swallow the end of a touch', () => {
    const head = renderAvatar(timeSource(0)).getByRole('button', { name: /head: tap or drag/i });
    expect(fireEvent.contextMenu(head)).toBe(false);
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
    avatar: new File(['a model'], 'canopy.vrm'), scene: FIRST_SCENE, picture: null, turn: 'listening', voice: null,
    onScene: vi.fn(), onPicture: vi.fn(), onShown: vi.fn(), onFramed: vi.fn(),
    movements: [{ arrived: 0, action: {
      id: 'one', provenance: 'automatic', expression: 'curiosity', intensity: 1, holdMs: 1000, timestamp: '2026-01-01T00:00:00.000Z',
    } }],
  } as const;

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
      /** Touches a region and says whether the stroke is hers, so that it does not turn the view. */
      touch(region: TouchRegion) {
        let kept: KeepStroke = false;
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

  it('offers a kiss without a pointer', () => {
    const onInteraction = vi.fn();
    const { getByRole } = renderBody({ onInteraction });
    fireEvent.click(getByRole('button', { name: 'Kiss' }));
    expect(onInteraction).toHaveBeenCalledExactlyOnceWith({ kind: 'kiss', region: 'cheek', durationMs: 0 });
  });

  it('shows whether the mouse over her is a hand or lips, and nothing beside her', () => {
    const { container, getByRole } = renderBody();
    const stage = container.querySelector<HTMLElement>('.avatar-stage')!;
    const over = (region: TouchRegion | null) => { act(() => { body().onHover!(region); }); return stage.dataset.touchesWith; };
    expect([over('ear'), over('butt'), over(null)]).toEqual(['hand', 'hand', undefined]);
    over('ear');
    fireEvent.click(getByRole('button', { name: 'Kiss instead of touch' }));
    expect(stage.dataset.touchesWith).toBe('lips');
    expect(over('butt')).toBe('hand');
  });

  it('answers a tap on the head and a stroke over it, without turning the view', () => {
    const { touch, then, onInteraction, getByRole } = renderBody();
    expect(touch('head')).toBe(true);
    then('pointerup', 80);
    expect(onInteraction).toHaveBeenLastCalledWith({ kind: 'headpat', region: 'head', durationMs: 80 });
    expect(getByRole('status').dataset.reaction).toBe('headpat');
    expect(body().touch).toMatchObject({ kind: 'headpat' });
    touch('head');
    then('pointermove', 100, { clientX: 140 });
    then('pointerup', 100, { clientX: 150 });
    expect(onInteraction).toHaveBeenLastCalledWith({ kind: 'petting', region: 'head', durationMs: 200 });
    expect(onInteraction).toHaveBeenCalledTimes(2);
  });

  it('lets her feel a stroke while it goes on, and sends it once', () => {
    const { touch, then, onInteraction } = renderBody();
    touch('ear');
    then('pointermove', 100, { clientX: 140 });
    expect(body().touch).toMatchObject({ kind: 'petting', again: false });
    expect(onInteraction).not.toHaveBeenCalled();
    then('pointerup', 900, { clientX: 100 });
    expect(body().touch).toMatchObject({ kind: 'petting', again: true });
    expect(onInteraction).toHaveBeenCalledExactlyOnceWith({ kind: 'petting', region: 'ear', durationMs: 1_000 });
  });

  it('lets go when her body is exchanged under the finger', () => {
    const onTouching = vi.fn();
    const { touch, then, onInteraction, again } = renderBody({ onTouching });
    touch('head');
    expect(onTouching).toHaveBeenLastCalledWith(true);
    again({ body: { ...inputs, avatar: new File(['another'], 'other.vrm') } });
    expect(onTouching).toHaveBeenLastCalledWith(false);
    then('pointerup', 80);
    expect(onInteraction).not.toHaveBeenCalled();
  });

  it('takes a still hand on the body for a hug, and a moving one for a turn of the view', () => {
    const { touch, then, onInteraction } = renderBody();
    expect(touch('body')).toBe('once still');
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

  it('acts out what she does and feels', () => {
    const { getByRole } = renderBody();
    fireEvent.click(getByRole('button', { name: 'Hug' }));
    expect(body()).toMatchObject({ turn: 'listening', movements: inputs.movements, touch: { kind: 'hug' } });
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
