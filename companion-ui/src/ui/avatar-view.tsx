import type { SpeechSource } from '../lib/embodiment/mouth.js';
import {
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { TurnState } from '../lib/embodiment/director.js';
import type { ArrivedMovement } from '../lib/embodiment/movements.js';
import type { StageFraming, StageScene } from '../lib/embodiment/scene.js';
import type { TouchAnswer } from '../lib/avatar-interactions.js';
import { resolveSpriteEntryId } from '../lib/sprites/catalog.js';
import type { SpriteManifest } from '../lib/sprites/manifest.js';
import type { TouchReaction } from '../lib/sprites/taxonomy.js';
import type {
  EmotionSnapshotStreamEntry,
  ToolActivityStreamEntry,
} from '../lib/stream/hub-stream.js';
import { TouchGestures } from '../lib/touch-gestures.js';
import type { TouchInteractionInput, TouchRegion } from '../lib/touch-interactions.js';
import type { SpriteState } from './types.js';
import { CssFace, SpriteFrame } from './companion-sprite.js';
import { CompanionStage } from './companion-stage.js';
import type { OwnAvatar } from './use-companion-avatar.js';
import { useSpriteInputs } from './use-sprite-inputs.js';
import type { CompanionDisplayMode } from './use-companion-display.js';
import '../styles/avatar-presentation.css';

const AVATAR_DISPLAY_WIDTH = 280;
const REACTION_HOLD_MS = 900;

/** What the page says about a touch. A glance or a twitching ear speaks for itself. */
const REACTION_COPY: Readonly<Partial<Record<TouchAnswer, string>>> = {
  headpat: 'Headpat ♥',
  petting: 'Gentle petting ✦',
  hug: 'Hug ♡',
  kiss: 'Kiss ♥',
  hold: 'Holding hands ♡',
  poke: 'Boop ✦',
};

/** The sprite has fewer pictures than there are touches. */
const TOUCH_SPRITES: Readonly<Partial<Record<TouchAnswer, TouchReaction>>> = {
  headpat: 'headpat-happy', petting: 'headpat-happy', hug: 'hug-squeeze', hold: 'hug-squeeze', kiss: 'kiss-blush', poke: 'kiss-blush',
};

interface LocalReaction {
  readonly key: number;
  readonly kind: TouchAnswer;
  /** The touch before goes on. */
  readonly again: boolean;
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
  readonly voice: SpeechSource | null;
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
  onTouching,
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
  /** Whether a finger is on her, so that a touch is not told before it is over. */
  onTouching?: ((touching: boolean) => void) | undefined;
  /** Words and controls that belong to every way of seeing her. */
  panel?: ReactNode;
  state: SpriteState;
}) {
  const reactionTimerRef = useRef<number | null>(null);
  const reactionSequenceRef = useRef(0);
  const tell = useRef({ now, onInteraction, onTouching, showReaction });
  tell.current = { now, onInteraction, onTouching, showReaction };
  const [gestures] = useState(() => new TouchGestures({
    now: () => tell.current.now(),
    answer: (answer, again) => { tell.current.showReaction(answer, again); },
    send: (interaction) => { tell.current.onInteraction(interaction); },
    touching: (touching) => { tell.current.onTouching?.(touching); },
  }));
  const [reaction, setReaction] = useState<LocalReaction | null>(null);
  // Her body is large. It is fetched when somebody opens this view, and then it stays.
  const [opened, setOpened] = useState(active);

  useEffect(() => { if (active) setOpened(true); }, [active]);
  useEffect(() => () => {
    gestures.dispose();
    if (reactionTimerRef.current !== null) window.clearTimeout(reactionTimerRef.current);
  }, [gestures]);
  // Another body, or none that anybody sees: the finger is no longer on her.
  const shownAvatar = body?.avatar;
  useEffect(() => () => { gestures.letGo(); }, [gestures, active, displayMode, shownAvatar]);

  const { base, toolDomain, toolPhase } = useSpriteInputs(emotion, toolActivity, active && displayMode === 'sprite');
  const [failedSheet, setFailedSheet] = useState<string | null>(null);
  const entryId = manifest
    ? resolveSpriteEntryId({ state, base, toolDomain, toolPhase, crop: 'avatar', touch: reaction ? TOUCH_SPRITES[reaction.kind] ?? null : null })
    : null;
  const sheetSrc = manifest && entryId
    ? manifest.sheets[manifest.entries[entryId]?.sheet ?? '']?.src : undefined;
  const hasSprite = Boolean(sheetSrc && sheetSrc !== failedSheet);

  function showReaction(kind: TouchAnswer, again = false) {
    if (!again) reactionSequenceRef.current += 1;
    setReaction({ key: reactionSequenceRef.current, kind, again });
    if (reactionTimerRef.current !== null) window.clearTimeout(reactionTimerRef.current);
    reactionTimerRef.current = window.setTimeout(() => {
      setReaction(null);
      reactionTimerRef.current = null;
    }, REACTION_HOLD_MS);
  }

  const regionProps = (region: TouchRegion) => ({
    onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
      // As on her 3D body: other buttons and a second finger are not a hand on her.
      if (!event.isPrimary || event.button !== 0) return;
      gestures.begin(region, event);
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    // An open menu would swallow the end of the touch.
    onContextMenu: (event: ReactMouseEvent) => { event.preventDefault(); },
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
              aria-label={`${label} cheek: tap, double tap or drag`}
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
            onRoomActive={body.onRoomActive} onTouch={(region, event) => gestures.begin(region, event)} onOtherAppearance={onChooseAppearance} />
        ) : (
          <div className="avatar-no-model">
            <span className="avatar-initial" aria-hidden>{label.trim().charAt(0).toUpperCase()}</span>
            <h1>{label}</h1>
            {looking ? <p>One moment…</p> : <>
              {onRetry && <p role="status">Avatar unavailable.</p>}
              {onRetry && <button type="button" onClick={onRetry}>Try again</button>}
              <button type="button" onClick={onChooseAppearance}>Choose an appearance</button>
            </>}
          </div>
        )}
        {reaction && REACTION_COPY[reaction.kind] && (
          <div
            key={reaction.key}
            className={`avatar-reaction reaction-${reaction.kind}`}
            data-reaction={reaction.kind}
            role="status"
          >
            {REACTION_COPY[reaction.kind]}
          </div>
        )}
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
