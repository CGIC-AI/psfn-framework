import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { TurnState } from '../lib/embodiment/director.js';
import type { ArrivedMovement } from '../lib/embodiment/movements.js';
import type { StageFraming, StageScene } from '../lib/embodiment/scene.js';
import {
  AVATAR_REGION_GESTURES,
  LONG_PRESS_MS,
  MOVE_GESTURE_PX,
  classifyAvatarGesture,
  mapAvatarInteraction,
} from '../lib/avatar-interactions.js';
import { resolveSpriteEntryId } from '../lib/sprites/catalog.js';
import type { SpriteManifest } from '../lib/sprites/manifest.js';
import type {
  EmotionSnapshotStreamEntry,
  ToolActivityStreamEntry,
} from '../lib/stream/hub-stream.js';
import type {
  TouchInteractionInput,
  TouchRegion,
  TouchStimulusKind,
} from '../lib/touch-interactions.js';
import type { SpriteState } from './types.js';
import { CssFace, SpriteFrame } from './companion-sprite.js';
import { CompanionStage } from './companion-stage.js';
import type { OwnAvatar } from './use-companion-avatar.js';
import { useSpriteInputs } from './use-sprite-inputs.js';
import type { CompanionDisplayMode } from './use-companion-display.js';
import '../styles/avatar-presentation.css';

const AVATAR_DISPLAY_WIDTH = 280;
const REACTION_HOLD_MS = 900;

const REACTION_COPY: Readonly<Record<TouchStimulusKind, string>> = {
  headpat: 'Headpat ♥',
  petting: 'Gentle petting ✦',
  hug: 'Hug ♡',
  kiss: 'Kiss ♥',
};

type Pointer = Pick<PointerEvent, 'pointerId' | 'clientX' | 'clientY'>;

interface PointerStart {
  readonly pointerId: number;
  readonly region: TouchRegion;
  readonly atMs: number;
  readonly x: number;
  readonly y: number;
}

interface LocalReaction {
  readonly key: number;
  readonly kind: TouchStimulusKind;
}

/** What her 3D body needs to know about the conversation. */
export interface BodyInputs {
  /** Her own avatar, or a file from this device. */
  readonly avatar: OwnAvatar | File | null;
  readonly scene: StageScene;
  /** The person's own picture for behind her; undefined while it is looked for. */
  readonly picture: Blob | null | undefined;
  readonly turn: TurnState;
  readonly movements: readonly ArrivedMovement[];
  readonly voice: AnalyserNode | null;
  readonly onScene: (change: Partial<StageScene>) => void;
  /** A file to put behind her; fails when it is no picture. */
  readonly onPicture: (file: File) => Promise<void>;
  /** Told whenever she comes into sight here or leaves it. */
  readonly onRoomActive?: ((active: boolean) => void) | undefined;
  readonly onShown: (shown: boolean) => void;
  /** Told how the picture shows her, whenever that changes. */
  readonly onFramed: (framing: StageFraming) => void;
}

export function AvatarView({
  animated,
  active = true,
  body = null,
  displayMode = 'sprite',
  mouthOpen = false,
  toolActivity = null,
  onChooseAppearance = () => undefined,
  onRetry,
  emotion = null,
  label,
  looking = false,
  manifest,
  now = () => Date.now(),
  onInteraction,
  panel,
  state,
}: {
  animated: boolean;
  active?: boolean;
  body?: BodyInputs | null;
  displayMode?: CompanionDisplayMode;
  mouthOpen?: boolean;
  toolActivity?: ToolActivityStreamEntry | null;
  onChooseAppearance?: () => void;
  /** Set when her own avatar could not be fetched. */
  onRetry?: (() => void) | undefined;
  emotion?: EmotionSnapshotStreamEntry | null;
  label: string;
  /** It is not known yet whether she has an avatar of her own. */
  looking?: boolean;
  manifest: SpriteManifest | null;
  now?: () => number;
  onInteraction: (interaction: TouchInteractionInput) => void;
  /** Words and controls that belong to every way of seeing her. */
  panel?: ReactNode;
  state: SpriteState;
}) {
  const pointerStartRef = useRef<PointerStart | null>(null);
  const lastTapAtRef = useRef<Record<TouchRegion, number>>({
    head: Number.NEGATIVE_INFINITY,
    cheek: Number.NEGATIVE_INFINITY,
    body: Number.NEGATIVE_INFINITY,
  });
  const reactionTimerRef = useRef<number | null>(null);
  const reactionSequenceRef = useRef(0);
  const strokeRef = useRef<AbortController | null>(null);
  const [reaction, setReaction] = useState<LocalReaction | null>(null);
  // Her body is large. It is fetched when somebody opens this view, and then it stays.
  const [opened, setOpened] = useState(active);

  useEffect(() => { if (active) setOpened(true); }, [active]);
  useEffect(() => () => {
    strokeRef.current?.abort();
    if (reactionTimerRef.current !== null) window.clearTimeout(reactionTimerRef.current);
  }, []);

  const { base, toolDomain, toolPhase } = useSpriteInputs(emotion, toolActivity, active && displayMode === 'sprite');
  const [failedSheet, setFailedSheet] = useState<string | null>(null);
  const touch = reaction ? { headpat: 'headpat-happy', petting: 'headpat-happy', hug: 'hug-squeeze', kiss: 'kiss-blush' }[reaction.kind] : null;
  const entryId = manifest
    ? resolveSpriteEntryId({ state, base, toolDomain, toolPhase, crop: 'avatar',
      touch: touch === 'headpat-happy' || touch === 'hug-squeeze' || touch === 'kiss-blush' ? touch : null })
    : null;
  const sheetSrc = manifest && entryId
    ? manifest.sheets[manifest.entries[entryId]?.sheet ?? '']?.src : undefined;
  const hasSprite = Boolean(sheetSrc && sheetSrc !== failedSheet);

  function beginGesture(region: TouchRegion, pointer: Pointer) {
    if (pointerStartRef.current) return;
    pointerStartRef.current = {
      pointerId: pointer.pointerId,
      region,
      atMs: now(),
      x: pointer.clientX,
      y: pointer.clientY,
    };
  }

  function finishGesture(region: TouchRegion, pointer: Pointer) {
    const start = pointerStartRef.current;
    if (!start || start.pointerId !== pointer.pointerId || start.region !== region) return;
    pointerStartRef.current = null;

    const endedAt = now();
    const durationMs = Math.min(Math.max(endedAt - start.atMs, 0), 60_000);
    const deltaX = pointer.clientX - start.x;
    const deltaY = pointer.clientY - start.y;
    const distancePx = Math.hypot(deltaX, deltaY);
    const tapLike = distancePx < MOVE_GESTURE_PX && durationMs < LONG_PRESS_MS;
    const sinceLastTapMs = tapLike
      ? endedAt - lastTapAtRef.current[region]
      : Number.POSITIVE_INFINITY;
    const gesture = classifyAvatarGesture(
      { durationMs, deltaX, deltaY, sinceLastTapMs },
      AVATAR_REGION_GESTURES[region],
    );

    if (tapLike) {
      lastTapAtRef.current[region] = gesture === 'double-tap'
        ? Number.NEGATIVE_INFINITY
        : endedAt;
    }

    const interaction = mapAvatarInteraction(region, gesture, durationMs);
    if (!interaction) return;
    showReaction(interaction.kind);
    onInteraction(interaction);
  }

  function cancelGesture(pointer: Pick<Pointer, 'pointerId'>) {
    if (pointerStartRef.current?.pointerId === pointer.pointerId) {
      pointerStartRef.current = null;
    }
  }

  /**
   * A touch on her 3D body. A stroke over head or cheek belongs to her. On the body only a still hand
   * does: moving it turns the view, and a second finger zooms.
   */
  function touchBody(region: TouchRegion, down: PointerEvent): boolean {
    beginGesture(region, down);
    strokeRef.current?.abort();
    const stroke = strokeRef.current = new AbortController();
    const { signal } = stroke;
    const cancel = () => { stroke.abort(); cancelGesture(down); };
    const follow = (type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel', handle: (event: PointerEvent) => void) => {
      window.addEventListener(type, handle, { signal });
    };
    follow('pointerdown', (event) => { if (event.pointerId !== down.pointerId) cancel(); });
    follow('pointermove', ({ pointerId, clientX, clientY }) => {
      if (region === 'body' && pointerId === down.pointerId
        && Math.hypot(clientX - down.clientX, clientY - down.clientY) >= MOVE_GESTURE_PX) cancel();
    });
    follow('pointercancel', cancel);
    follow('pointerup', (event) => {
      if (event.pointerId !== down.pointerId) return;
      stroke.abort();
      finishGesture(region, event);
    });
    return region !== 'body';
  }

  function showReaction(kind: TouchStimulusKind) {
    reactionSequenceRef.current += 1;
    setReaction({ key: reactionSequenceRef.current, kind });
    if (reactionTimerRef.current !== null) window.clearTimeout(reactionTimerRef.current);
    reactionTimerRef.current = window.setTimeout(() => {
      setReaction(null);
      reactionTimerRef.current = null;
    }, REACTION_HOLD_MS);
  }

  const regionProps = (region: TouchRegion) => ({
    onPointerCancel: cancelGesture,
    onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
      beginGesture(region, event);
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    onPointerUp: (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
      finishGesture(region, event);
    },
  });
  const avatar = displayMode === 'model' ? body?.avatar ?? null : null;

  return (
    <section className="avatar-view" aria-label={`${label} avatar`}>
      <div className={`avatar-stage ${animated && active ? 'animated' : 'static'} display-${displayMode} ${mouthOpen ? 'mouth-open' : ''}`}>
        {displayMode === 'sprite' ? <div
          className={`avatar-character ${hasSprite ? 'sprite-art' : 'sprite-css'} ${reaction ? `reaction-${reaction.kind}` : ''}`}
          data-sprite-entry={entryId ?? undefined}
        >
          <span className="avatar-aura" aria-hidden />
          {hasSprite && manifest && entryId ? (
            <SpriteFrame
              animated={animated && active}
              displayWidth={AVATAR_DISPLAY_WIDTH}
              entryId={entryId}
              manifest={manifest}
              onUnavailable={() => setFailedSheet(sheetSrc ?? null)}
            />
          ) : (
            <span className="avatar-css-character" aria-hidden>
              <CssFace />
              <span className="avatar-css-neck" />
              <span className="avatar-css-body" />
              <span className="avatar-css-arm left" />
              <span className="avatar-css-arm right" />
            </span>
          )}
          <span className="avatar-hit-regions">
            <button
              type="button"
              className="avatar-hit-region head"
              aria-label={`${label} head: tap or drag`}
              {...regionProps('head')}
            />
            <button
              type="button"
              className="avatar-hit-region cheek"
              aria-label={`${label} cheek: double tap`}
              {...regionProps('cheek')}
            />
            <button
              type="button"
              className="avatar-hit-region body"
              aria-label={`${label} body: long press`}
              {...regionProps('body')}
            />
          </span>
        </div> : body && avatar ? opened && (
          <CompanionStage avatar={avatar} label={label} active={active} animated={animated} scene={body.scene} picture={body.picture}
            turn={body.turn} movements={body.movements}
            touch={reaction} voice={body.voice}
            onScene={body.onScene} onPicture={body.onPicture} onShown={body.onShown} onFramed={body.onFramed}
            onRoomActive={body.onRoomActive} onTouch={touchBody} onOtherAppearance={onChooseAppearance} />
        ) : (
          <div className="avatar-no-model">
            <span className="avatar-initial" aria-hidden>{label.trim().charAt(0).toUpperCase()}</span>
            <h1>{label}</h1>
            {looking ? <p>One moment…</p> : <>
              <p>{onRetry ? `The avatar of ${label} is not available right now.`
                : displayMode === 'model' ? 'Choose a model to bring this view to life.' : 'A voice can be all you need. An avatar is optional.'}</p>
              {onRetry && <button type="button" onClick={onRetry}>Try again</button>}
              <button type="button" onClick={onChooseAppearance}>Choose an appearance</button>
            </>}
          </div>
        )}
        {reaction && (
          <div
            key={reaction.key}
            className={`avatar-reaction reaction-${reaction.kind}`}
            data-reaction={reaction.kind}
            role="status"
          >
            {REACTION_COPY[reaction.kind]}
          </div>
        )}
        {displayMode === 'sprite' && <p className="avatar-gesture-hint">Tap or stroke the head · double-tap the cheek · hold the body for a hug</p>}
        {avatar && (
          <div className="avatar-model-affection" role="group" aria-label="Companion gestures">
            <button type="button" onClick={() => { showReaction('headpat'); onInteraction({ kind: 'headpat', region: 'head', durationMs: 0 }); }}>Headpat</button>
            <button type="button" onClick={() => { showReaction('hug'); onInteraction({ kind: 'hug', region: 'body', durationMs: 0 }); }}>Hug</button>
          </div>
        )}
      </div>
      {panel}
    </section>
  );
}
