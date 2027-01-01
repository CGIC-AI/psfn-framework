import type { SpeechSource } from '../lib/embodiment/mouth.js';
import {
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Hand, Heart } from 'lucide-react';
import type { TurnState } from '../lib/embodiment/director.js';
import type { ArrivedMovement } from '../lib/embodiment/movements.js';
import type { StageFraming, StageScene } from '../lib/embodiment/scene.js';
import { touchesWith, type TouchAnswer } from '../lib/avatar-interactions.js';
import { resolveSpriteEntryId } from '../lib/sprites/catalog.js';
import type { SpriteManifest } from '../lib/sprites/manifest.js';
import type { TouchReaction } from '../lib/sprites/taxonomy.js';
import type {
  EmotionSnapshotStreamEntry,
  ToolActivityStreamEntry,
} from '../lib/stream/hub-stream.js';
import { TouchGestures, type Spot } from '../lib/touch-gestures.js';
import type { TouchInteractionInput, TouchRegion } from '../lib/touch-interactions.js';
import type { FeltTouch } from '../lib/touch-reactions.js';
import type { SpriteState } from './types.js';
import { CssFace, SpriteFrame } from './companion-sprite.js';
import { CompanionStage } from './companion-stage.js';
import type { OwnAvatar } from './use-companion-avatar.js';
import { useSpriteInputs } from './use-sprite-inputs.js';
import type { CompanionDisplayMode } from './use-companion-display.js';
import '../styles/avatar-presentation.css';
import '../styles/touch-cursors.css';

const AVATAR_DISPLAY_WIDTH = 280;
const REACTION_HOLD_MS = 900;

/** What the page says about a touch. A glance speaks for itself. */
const REACTION_COPY: Readonly<Partial<Record<TouchAnswer, string>>> = {
  headpat: 'Headpat ♥',
  petting: 'Gentle petting ✦',
  hug: 'Hug ♡',
  kiss: 'Kiss ♥',
  hold: 'Holding you ♡',
  poke: 'Poke ✦',
};

/** The sprite has fewer pictures than there are touches. */
const TOUCH_SPRITES: Readonly<Partial<Record<TouchAnswer, TouchReaction>>> = {
  headpat: 'headpat-happy', petting: 'headpat-happy', hug: 'hug-squeeze', hold: 'hug-squeeze', kiss: 'kiss-blush', poke: 'kiss-blush',
};

/** Where it has a name of its own. */
const PLACE_COPY: Readonly<Partial<Record<TouchAnswer, Readonly<Partial<Record<TouchRegion, string>>>>>> = {
  hold: { hand: 'Holding hands ♡' },
  poke: { nose: 'Boop ✦', shoulder: 'Tap tap ✦', back: 'Tap tap ✦', chest: 'Hey! ✦', butt: 'Hey! ✦' },
  petting: { back: 'Back rub ✦', belly: 'Belly rub ✦', chin: 'Chin scratches ✦', foot: 'Tickling ✦' },
};
const copyFor = ({ kind, region }: FeltTouch): string | undefined =>
  (region && (PLACE_COPY[kind]?.[region] ?? (kind === 'kiss' && region !== 'lips' ? `Kiss on the ${region} ♥` : undefined))) ?? REACTION_COPY[kind];

interface LocalReaction extends FeltTouch {
  readonly key: number;
  /** Where the finger was, from the corner of the picture. */
  readonly at: Spot | null;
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
    answer: (touch, at) => { tell.current.showReaction(touch, at); },
    send: (interaction) => { tell.current.onInteraction(interaction); },
    touching: (touching) => { tell.current.onTouching?.(touching); },
  }));
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [kissing, setKissing] = useState(false);
  const [hovered, setHovered] = useState<TouchRegion | null>(null);
  const [reaction, setReaction] = useState<LocalReaction | null>(null);
  // Her body is large. It is fetched when somebody opens this view, and then it stays.
  const [opened, setOpened] = useState(active);

  useEffect(() => { if (active) setOpened(true); }, [active]);
  useEffect(() => () => {
    gestures.dispose();
    if (reactionTimerRef.current !== null) window.clearTimeout(reactionTimerRef.current);
  }, [gestures]);
  useEffect(() => { gestures.kissing = kissing; }, [gestures, kissing]);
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

  function showReaction(touch: FeltTouch, at: Spot | null = null) {
    if (!touch.again) reactionSequenceRef.current += 1;
    const corner = stageRef.current?.getBoundingClientRect();
    setReaction({
      ...touch, key: reactionSequenceRef.current,
      at: at && corner ? { clientX: at.clientX - corner.left, clientY: at.clientY - corner.top } : null,
    });
    if (reactionTimerRef.current !== null) window.clearTimeout(reactionTimerRef.current);
    reactionTimerRef.current = window.setTimeout(() => {
      setReaction(null);
      reactionTimerRef.current = null;
    }, REACTION_HOLD_MS);
  }

  const regionProps = (region: TouchRegion) => ({
    'data-touches-with': touchesWith(region, kissing),
    onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
      // As on her 3D body: other buttons and a second finger are not a hand on her.
      if (!event.isPrimary || event.button !== 0) return;
      gestures.begin(region, event);
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    // An open menu would swallow the end of the touch.
    onContextMenu: (event: ReactMouseEvent) => { event.preventDefault(); },
  });
  const copy = reaction ? copyFor(reaction) : undefined;
  const avatar = displayMode === 'model' ? body?.avatar ?? null : null;

  return (
    <section className="avatar-view" aria-label={`${label} avatar`}>
      <div ref={stageRef} className={`avatar-stage ${animated && active ? 'animated' : 'static'} display-${displayMode} ${mouthOpen ? 'mouth-open' : ''}`}
        data-touches-with={avatar && hovered ? touchesWith(hovered, kissing) : undefined}>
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
            onRoomActive={body.onRoomActive} onTouch={(region, event) => gestures.begin(region, event)} onHover={setHovered} onOtherAppearance={onChooseAppearance} />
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
        {reaction && copy && (
          <div
            key={reaction.key}
            className={`avatar-reaction reaction-${reaction.kind}`}
            data-reaction={reaction.kind}
            role="status"
          >
            {copy}
          </div>
        )}
        {reaction?.kind === 'kiss' && reaction.at && (
          <span key={`kiss-${reaction.key}`} className="avatar-kiss-mark" aria-hidden
            style={{ left: reaction.at.clientX, top: reaction.at.clientY }}>♥</span>
        )}
        {(avatar || displayMode === 'sprite') && (
          <button type="button" className={`avatar-kiss-switch fades ${kissing ? 'active' : ''}`} aria-pressed={kissing}
            aria-label="Kiss instead of touch" onClick={() => { setKissing(!kissing); }}>
            {kissing ? <Heart fill="currentColor" aria-hidden /> : <Hand aria-hidden />}
            <span aria-hidden>{kissing ? 'Kiss' : 'Touch'}</span>
          </button>
        )}
        {avatar && (
          <div className="avatar-model-affection" role="group" aria-label="Companion gestures">
            <button type="button" onClick={() => { showReaction({ kind: 'headpat', region: 'head' }); onInteraction({ kind: 'headpat', region: 'head', durationMs: 0 }); }}>Headpat</button>
            <button type="button" onClick={() => { showReaction({ kind: 'hug', region: 'body' }); onInteraction({ kind: 'hug', region: 'body', durationMs: 0 }); }}>Hug</button>
            <button type="button" onClick={() => { showReaction({ kind: 'kiss', region: 'cheek' }); onInteraction({ kind: 'kiss', region: 'cheek', durationMs: 0 }); }}>Kiss</button>
          </div>
        )}
      </div>
      {panel}
    </section>
  );
}
