<script lang="ts">
  import { untrack } from 'svelte';
  import { AvatarSource, showAvatar } from '$companion/embodiment/avatar-source.js';
  import type { TurnState } from '$companion/embodiment/director.js';
  import { AR_ICON, type QuickLookState } from '$companion/embodiment/quick-look.js';
  import '$companion/embodiment/room-photos.css';
  import type { LiveRoomState } from '$companion/embodiment/live-room.js';
  import type { PhotoPoseControls } from '$companion/embodiment/photo-poses.js';
  import { ROOM_MODES, roomHint, roomLabel, type RoomMode } from '$companion/embodiment/room-modes.js';
  import { fullScreen } from '$companion/full-screen.js';
  import { mapAvatarInteraction } from '$companion/avatar-interactions.js';
  import { touchReaction } from '$companion/touch-reactions.js';
  import type { PassthroughState } from '$companion/embodiment/passthrough.js';
  import type { BodyRegion, EmbodimentStage } from '$companion/embodiment/index.js';
  import { STAGE_SHOTS } from '$companion/embodiment/framing.js';
  import { AvatarModelError } from '$companion/embodiment/model-file.js';
  import { leftOf } from '$companion/embodiment/movements.js';
  import {
    BACKDROP_NAMES, describeScreen, FIGURE_PATH, FIRST_SCENE, followPicks, LIGHT_NAMES, LOOK_NAMES, SHOT_BUTTONS, STAGE_LIGHTS, STAGE_LOOKS,
    type FollowedPicks, type StageFraming,
  } from '$companion/embodiment/scene.js';
  import { openWithFleetSession } from '$companion/fleet-session.js';
  import { EMBODIMENT_BACKDROPS } from '../../../../src/shared/contracts/embodiment-action.js';
  import type { CompanionScreen } from '../../../../src/shared/contracts/companion-screen.js';
  import type { PresenceView } from './presence-session';

  interface Props {
    companionId: string;
    label: string;
    /** She fills the window, and the controls lie over her. */
    full: boolean;
    turn: TurnState;
    movements: PresenceView['movements'];
    picks: PresenceView['picks'];
    voice: AnalyserNode | (() => number) | null;
    /** Told whenever she comes into sight or leaves it. */
    onShown: (shown: boolean) => void;
    /** Told how she is shown here, whenever that changes. */
    onScreen: (screen: CompanionScreen) => void;
  }
  let { companionId, label, full, turn, movements, picks, voice, onShown, onScreen }: Props = $props();

  type Status = { phase: 'loading'; percent: number }
    | { phase: 'ready' | 'interrupted' | 'no_avatar' }
    | { phase: 'failed'; message: string };

  /** What she feels here in the live room. The Garden answers a touch on the screen alone, and tells nobody. */
  const feels = (region: BodyRegion): Parameters<typeof touchReaction>[0] =>
    ({ kind: mapAvatarInteraction(region, 'long-press') ?? 'glance', region });

  let frame = $state<HTMLDivElement | null>(null);
  let stage = $state.raw<EmbodimentStage | null>(null);
  let status = $state.raw<Status>({ phase: 'loading', percent: 0 });
  let attempt = $state(0);
  let ar = $state.raw<QuickLookState | null>(null);
  let poses = $state.raw<PhotoPoseControls | null>(null);
  let live = $state.raw<LiveRoomState | null>(null);
  let xr = $state.raw<PassthroughState | null>(null);
  let pageVisible = $state(document.visibilityState === 'visible');
  let scene = $state({ ...FIRST_SCENE });
  /** How the picture shows her, also after somebody has moved the camera or asked for less motion. */
  let framing = $state.raw<StageFraming>({ shot: FIRST_SCENE.shot, drawn: 'moving' });
  let followed: FollowedPicks = {};
  const { shot, backdrop, light, look } = $derived(scene);
  const ready = $derived(status.phase === 'ready');
  const inRoom = $derived(live?.phase === 'active');

  $effect(() => {
    const host = frame?.closest<HTMLElement>('.presence-room');
    if (inRoom && stage && host) return fullScreen.forCamera(host, stage.closeLiveRoom);
  });

  $effect(() => {
    void attempt;
    if (!frame) return;
    const life = new AbortController();
    void mount(frame, new AvatarSource(companionId, openWithFleetSession), life.signal);
    return () => { life.abort(); };
  });

  async function mount(target: HTMLDivElement, source: AvatarSource, signal: AbortSignal): Promise<void> {
    // A canvas that has given up its graphics context never draws again, so every stage gets a new one.
    const canvas = document.createElement('canvas');
    let shown = false;
    let interrupted = false;
    const report = (next: Status): void => { if (!signal.aborted) status = next; };
    const fail = (error: unknown): void => {
      report({
        phase: 'failed',
        message: error instanceof AvatarModelError ? error.message : `${label} could not be shown in 3D.`,
      });
    };
    live = null;
    ar = null;
    poses = null;
    xr = null;
    report({ phase: 'loading', percent: 0 });
    try {
      const manifest = await source.manifest(signal);
      if (signal.aborted) return;
      if (!manifest) {
        report({ phase: 'no_avatar' });
        return;
      }
      // Keeps three.js away from every page and every companion that does not need it.
      const { createEmbodimentStage } = await import('$companion/embodiment/index.js');
      if (signal.aborted) return;
      canvas.tabIndex = 0;
      canvas.setAttribute('role', 'img');
      const instructions = `${label} in 3D. Drag to look around, pinch or scroll to come closer. Arrow keys, plus and minus do the same.`;
      canvas.setAttribute('aria-label', instructions);
      canvas.addEventListener('contextmenu', (event) => { event.preventDefault(); });
      target.append(canvas);
      let created: EmbodimentStage;
      try {
        created = createEmbodimentStage(canvas, {
          onInterrupted: (now) => {
            interrupted = now;
            report(now ? { phase: 'interrupted' } : shown ? { phase: 'ready' } : { phase: 'loading', percent: 100 });
          },
          onFailed: fail,
          onQuickLook: next => { ar = next; },
          onPhotoPoses: next => { poses = next; },
          onLiveRoom: next => {
            live = next;
            canvas.setAttribute('aria-label', next.phase === 'active' ? roomLabel(label, next.mode) : instructions);
          },
          onTouch: region => live?.phase === 'active' && created.react(touchReaction(feels(region))),
          onPassthrough: next => { xr = next; },
          onFramed: (next) => { framing = next; },
        });
      } catch {
        canvas.remove();
        report({ phase: 'failed', message: `This browser cannot draw ${label} in 3D (WebGL is off or missing). You can still talk with ${label}.` });
        return;
      }
      signal.addEventListener('abort', () => {
        created.dispose();
        canvas.remove();
        stage = null;
      });
      stage = created;
      await showAvatar(created, source, manifest, {
        signal,
        onProgress: (share) => {
          const percent = Math.floor(share * 100);
          if (status.phase === 'loading' && status.percent !== percent) report({ phase: 'loading', percent });
        },
      });
      shown = true;
      if (!interrupted) report({ phase: 'ready' });
    } catch (error) {
      fail(error);
    }
  }

  $effect(() => { stage?.setTurn(turn); });
  $effect(() => { stage?.setSpeech(voice); });
  // The subtitles lie over the lower part of the picture.
  $effect(() => { stage?.setShot(shot, full ? { top: 0.1, bottom: 0.18 } : { top: 0, bottom: 0.12 }); });
  $effect(() => { stage?.setLight(light); });
  $effect(() => { stage?.setLook(look); });
  // What stood there before stays when a room cannot be loaded.
  $effect(() => { stage?.setBackdrop(backdrop).catch(() => undefined); });
  // The stage ignores what it has acted out before.
  $effect(() => { if (ready) for (const action of leftOf(movements)) stage?.act(action); });
  // Her own choice of the room and the light counts like one made here: the newest one holds.
  $effect(() => {
    const news = followPicks(picks, followed);
    if (!news) return;
    followed = news.followed;
    untrack(() => { Object.assign(scene, news.change); });
  });
  $effect(() => { onScreen(describeScreen({ ...framing, backdrop, light, figure: 'own' })); });
  $effect(() => {
    if (!ready || !(xr?.visible ?? pageVisible)) return;
    onShown(true);
    return () => { onShown(false); };
  });
</script>

<svelte:document onvisibilitychange={() => { pageVisible = document.visibilityState === 'visible'; }} />

{#snippet posePicker(controls: PhotoPoseControls)}
  <select class="room-pose" aria-label="Photo pose" value={controls.selected} onchange={e => controls.choose(e.currentTarget.value)}>
    {#each controls.choices as pose (pose.id)}<option value={pose.id}>{pose.label}</option>{/each}
  </select>
{/snippet}

{#snippet poseMoment(controls: PhotoPoseControls)}
  {#if controls.moment !== undefined}
    <label class="pose-moment">Moment
      <input type="range" min="0" max="100" value={Math.round(controls.moment * 100)}
        oninput={e => controls.choose(controls.selected, e.currentTarget.valueAsNumber / 100)} />
    </label>
  {/if}
{/snippet}

<div class="presence-stage" data-stage={status.phase}>
  <div class="presence-canvas" bind:this={frame}></div>
  {#if status.phase === 'loading'}
    <div class="presence-stage-notice" role="status">
      <p>{status.percent < 100 ? `${label} is on the way…` : 'Almost there…'}</p>
      <progress max="100" value={status.percent} aria-label="Loading"></progress>
    </div>
  {:else if status.phase === 'interrupted'}
    <div class="presence-stage-notice" role="status"><p>The picture was interrupted. One moment…</p></div>
  {:else if status.phase === 'no_avatar'}
    <div class="presence-stage-notice" role="status">
      <span class="presence-initial" aria-hidden="true">{label.trim().charAt(0).toUpperCase()}</span>
      <p>{label} has no avatar yet. You can still talk here.</p>
    </div>
  {:else if status.phase === 'failed'}
    <div class="presence-stage-notice" role="alert">
      <p>{status.message}</p>
      <button type="button" class="garden-action" onclick={() => { attempt += 1; }}>Try again</button>
    </div>
  {:else if live && live.phase !== 'ready'}
    {@const photos = live.photos}
    {@const mode = live.mode ?? 'live'}
    {@const action = !inRoom ? 'Cancel' : mode === 'live' ? 'Exit overlay' : 'Exit photo mode'}
    <div class="room-ui" role="group" aria-label={ROOM_MODES[mode]}>
      <div class="room-bar">
        <button type="button" class="room-exit fades" aria-label={action}
          title={action} onclick={() => { stage?.toggleLiveRoom(); }}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m6 6 12 12M6 18 18 6" /></svg>
        </button>
        {#if inRoom}
          <div class="room-composition fades">
            <label><span>Mode</span>
              <select aria-label="Photo mode" value={mode} disabled={live.switching || photos?.busy}
                onchange={e => stage?.toggleLiveRoom(e.currentTarget.value as RoomMode)}>
                {#each Object.entries(ROOM_MODES) as [key, name] (key)}
                  {#if live.cameraAvailable !== false || key === 'scene'}<option value={key}>{name}</option>{/if}
                {/each}
              </select>
            </label>
            {#if poses}<label><span>Pose</span>{@render posePicker(poses)}</label>{/if}
          </div>
          <details class="room-menu room-settings fades" name="room-menu">
            <summary aria-label="AR settings" title="AR settings">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                <path d="M3 7h4m6 0h8M3 17h8m6 0h4" /><circle cx="10" cy="7" r="3" /><circle cx="14" cy="17" r="3" />
              </svg>
            </summary>
            <div class="room-options">
              <button type="button" onclick={() => { stage?.centerLiveRoom(); }}>Center</button>
              {#if live.swapSides}<button type="button" onclick={live.swapSides}>Swap sides</button>{/if}
              {#if mode === 'scene'}
                <select aria-label="Scene background" bind:value={scene.backdrop}>
                  {#each EMBODIMENT_BACKDROPS as word (word)}<option value={word}>{BACKDROP_NAMES[word]}</option>{/each}
                </select>
              {/if}
              {#if live.tracking}
                <button type="button" aria-pressed={live.tracking === 'on'} disabled={live.tracking === 'waiting'}
                  onclick={() => { stage?.toggleRoomTracking(); }}>
                  {live.tracking === 'waiting' ? 'Waiting…' : live.tracking === 'on' ? 'Stop tracking' : 'Follow phone'}
                </button>
              {/if}
              {#if poses}{@render poseMoment(poses)}{/if}
            </div>
          </details>
        {/if}
      </div>
      {#if photos?.problem || live.problem || !photos?.selected}
        {#key mode + live.phase + String(live.switching)}
          <p data-hint={inRoom && !live.switching && !live.problem && !photos?.problem || undefined} role="status">
            {photos?.problem ?? live.problem ?? (inRoom && !live.switching ? roomHint(mode) : 'Opening camera…')}
          </p>
        {/key}
      {/if}
      {#if inRoom && !live.switching}
        <div class="room-dock">
          {#if photos?.selected}
            <details class="room-menu room-gallery" name="room-menu">
              <summary aria-label="View photos" title="View photos">
                <img src={photos.selected.href} alt="" /><span>{photos.shots.length}</span>
              </summary>
              <div class="room-photos" role="group" aria-label="Camera photos">
                {#key photos.shots.length}
                  <div class="room-thumbnails" aria-live="polite">
                    {#each photos.shots as shot, i (shot.href)}
                      <button type="button" aria-label="Photo {photos.shots.length - i}" aria-pressed={photos.selected === shot}
                        disabled={photos.busy} onclick={() => { photos.select(shot); }}>
                        <img src={shot.href} alt="" />
                      </button>
                    {/each}
                  </div>
                {/key}
                {#if photos.share}
                  <button type="button" onclick={photos.share} disabled={photos.busy}>Share</button>
                {:else}
                  <a href={photos.selected.href} download={photos.selected.file.name}>Download</a>
                {/if}
                <button type="button" aria-label="Remove photo" disabled={photos.busy} onclick={photos.remove} title="Remove photo">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                    <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7" />
                  </svg>
                </button>
              </div>
            </details>
          {/if}
          <div class="room-turns fades" role="group" aria-label="Turn avatar">
            <button type="button" aria-label="Turn left" onclick={() => { stage?.turnInRoom(-1); }}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 1 2.6 6.4M3 4v8h8" /></svg>
            </button>
            <button type="button" onclick={() => { stage?.turnInRoom(0); }}>Face me</button>
            <button type="button" aria-label="Turn right" onclick={() => { stage?.turnInRoom(1); }}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 0-2.6 6.4M21 4v8h-8" /></svg>
            </button>
          </div>
          {#if photos}
            <button type="button" class="room-shutter" aria-label="Take photo" title="Take photo" disabled={photos.busy} onclick={photos.take}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true">
                <path d="M3 6h4l2-3h6l2 3h4a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Z" />
                <circle cx="12" cy="13" r="4" />
              </svg>
            </button>
          {/if}
        </div>
      {/if}
    </div>
  {:else}
    <div class="presence-shots fades" role="group" aria-label="How much of {label} to show">
      {#each STAGE_SHOTS as choice (choice)}
        {@const { label: name, filled } = SHOT_BUTTONS[choice]}
        <!-- The shot she is in already brings a turned camera back. -->
        <button type="button" aria-label={name} title={name} aria-pressed={choice === shot}
          onclick={() => { if (choice === shot) stage?.resetView(); else scene.shot = choice; }}>
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d={FIGURE_PATH} opacity="0.32" />
            <svg width="24" height={filled} viewBox="0 0 24 {filled}"><path d={FIGURE_PATH} /></svg>
          </svg>
        </button>
      {/each}
    </div>
    <div class="presence-place fades" role="group" aria-label="Room and light">
      <select aria-label="Room" bind:value={scene.backdrop}>
        {#each EMBODIMENT_BACKDROPS as word (word)}<option value={word}>{BACKDROP_NAMES[word]}</option>{/each}
      </select>
      <select aria-label="Light" bind:value={scene.light}>
        {#each STAGE_LIGHTS as word (word)}<option value={word}>{LIGHT_NAMES[word]}</option>{/each}
      </select>
      <select aria-label="Look" bind:value={scene.look}>
        {#each STAGE_LOOKS as word (word)}<option value={word}>{LOOK_NAMES[word]}</option>{/each}
      </select>
      {#if live && (!xr || xr.phase === 'ready')}
        {#if live.cameraAvailable !== false}
          <button type="button" class="presence-xr" aria-label="Overlay" onclick={() => { stage?.toggleLiveRoom('live'); }}>Overlay</button>
        {/if}
        <select aria-label="Open photo mode" value="" onchange={e => stage?.toggleLiveRoom(e.currentTarget.value as RoomMode)}>
          <option disabled value="">Photos</option>
          {#if live.cameraAvailable !== false}
            <option value="photo">Photo</option>
            <option value="selfie">Selfie</option>
          {/if}
          <option value="scene">Scene</option>
        </select>
        {#if live.problem}<p class="presence-xr" role="alert">{live.problem}</p>{/if}
      {/if}
      {#if ar}
        <details class="presence-floor" ontoggle={e => {
          if (!e.currentTarget.open && poses?.selected) poses.choose('');
        }}>
          <summary class="presence-xr">Floor placement</summary>
          {#if poses}
            {@render posePicker(poses)}
            {#if poses.moment !== undefined}<div class="presence-xr">{@render poseMoment(poses)}</div>{/if}
          {/if}
          {#if ar.href}
            <a rel="ar" class="presence-xr" href={ar.href} aria-label="Place on floor"><img src={AR_ICON} alt="" width="24" height="24" /></a>
          {/if}
          <button type="button" class="presence-xr" disabled={ar.preparing} onclick={() => { stage?.prepareQuickLook(); }}>
            {ar.preparing ? 'Preparing…' : ar.href ? 'Refresh pose' : 'Prepare AR pose'}
          </button>
          {#if ar.problem}
            <p class="presence-xr" role="alert">{ar.problem}</p>
          {:else if ar.href}
            <p class="presence-xr">Use iPhone Quick Look to place a still pose on the floor.</p>
          {/if}
        </details>
      {/if}
      {#if xr}
        <button type="button" class="presence-xr" aria-pressed={xr.phase === 'active'}
          disabled={xr.phase === 'starting' || xr.phase === 'ending'}
          title="Look ahead and select to recenter. Exit with your headset controls."
          onclick={() => { stage?.togglePassthrough(); }}>
          {xr.phase === 'active' ? 'Exit XR' : xr.phase === 'starting' ? 'Starting XR…' : xr.phase === 'ending' ? 'Leaving XR…' : 'XR passthrough'}
        </button>
        {#if xr.problem}<p class="presence-xr" role="alert">{xr.problem}</p>{/if}
      {/if}
    </div>
  {/if}
</div>

<style>
  .presence-stage,
  .presence-canvas {
    position: absolute;
    inset: 0;
  }

  .presence-stage {
    container-type: size;
    background: var(--stage-wall);
    color: var(--stage-ink);
  }

  .presence-canvas :global(.room-camera) {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    pointer-events: none;
  }

  .presence-canvas :global(canvas) {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    opacity: 0;
    transition: opacity 700ms ease;
    touch-action: none;
    user-select: none;
  }

  .presence-stage[data-stage='ready'] :global(canvas) { opacity: 1; }
  .presence-stage[data-stage='interrupted'] :global(canvas) { opacity: 0.35; }
  .presence-canvas :global(canvas:focus-visible) {
    outline: 2px solid var(--color-gold-500);
    outline-offset: -4px;
  }

  .presence-stage-notice {
    position: absolute;
    inset: 0 1.5rem;
    display: grid;
    place-content: center;
    justify-items: center;
    gap: 1rem;
    text-align: center;
    line-height: 1.6;
  }

  .presence-stage-notice p { max-width: 26rem; }
  .presence-stage-notice progress { width: 11rem; height: 3px; accent-color: var(--color-gold-500); }

  /* Below the button for full screen, or beside it where the picture is low. */
  .presence-shots {
    position: absolute;
    top: calc(max(0.75rem, env(safe-area-inset-top)) + 44px + 0.5rem);
    right: max(0.75rem, env(safe-area-inset-right));
    display: grid;
    gap: 2px;
    border: 1px solid var(--stage-line);
    border-radius: 999px;
    background: var(--stage-glass);
    padding: 3px;
    backdrop-filter: blur(16px);
  }
  .presence-shots button {
    display: grid;
    width: 2.5rem;
    height: 2.5rem;
    place-items: center;
    border-radius: 50%;
    color: var(--stage-quiet);
  }
  .presence-shots button:hover { background: var(--stage-hover); }
  .presence-shots button[aria-pressed='true'] { background: var(--stage-pressed); color: inherit; }
  .presence-shots button:focus-visible { outline: 2px solid var(--color-gold-500); outline-offset: 1px; }
  .presence-shots button > svg { width: 1.6rem; height: 1.6rem; }

  .presence-place {
    position: absolute;
    top: max(0.75rem, env(safe-area-inset-top));
    left: max(0.75rem, env(safe-area-inset-left));
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    max-width: calc(100% - 5rem);
  }
  /* Without the browser's own look, which may put a white ground under pale words. The arrow is two corners. */
  .presence-place select {
    max-width: 100%;
    min-height: 2.75rem;
    appearance: none;
    border: 1px solid var(--stage-line);
    border-radius: 999px;
    background:
      linear-gradient(45deg, transparent 50%, currentColor 50%) right 1.1rem center / 5px 5px no-repeat,
      linear-gradient(-45deg, transparent 50%, currentColor 50%) right calc(1.1rem - 5px) center / 5px 5px no-repeat,
      var(--stage-glass);
    padding: 0.4rem 1.9rem 0.4rem 0.9rem;
    color: inherit;
    backdrop-filter: blur(16px);
  }
  .presence-place:has(.presence-floor[open]) > :not(.presence-floor) { display: none; }
  .presence-floor summary { padding-block: 0.65rem; cursor: pointer; }
  .presence-floor[open] { display: grid; min-width: 0; gap: 0.4rem; max-height: 55dvh; overflow: auto; }
  a.presence-xr { display: inline-flex; align-items: center; gap: 0.5rem; text-decoration: none; }
  a.presence-xr::after { content: attr(aria-label); }
  .presence-xr {
    min-height: 2.75rem;
    padding: 0.4rem 0.9rem;
    color: inherit;
    border: 1px solid var(--stage-line);
    border-radius: 1.4rem;
    background: var(--stage-glass);
    backdrop-filter: blur(16px);
  }
  .presence-place option { background: Canvas; color: CanvasText; }
  .presence-place select:focus-visible { outline: 2px solid var(--color-gold-500); outline-offset: 1px; }

  @container (max-height: 19rem) or ((max-height: 25rem) and (min-width: 36rem)) {
    .presence-shots {
      top: max(0.75rem, env(safe-area-inset-top));
      right: calc(max(0.75rem, env(safe-area-inset-right)) + 44px + 0.5rem);
    }
    .presence-place { max-width: calc(100% - 9rem); }
  }

  .presence-initial {
    display: grid;
    width: 6rem;
    height: 6rem;
    place-items: center;
    border-radius: 50%;
    background: rgb(246 228 187 / 0.16);
    font-family: var(--font-serif);
    font-size: 2.75rem;
  }
</style>
