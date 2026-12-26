<script lang="ts">
  import '$companion/stage-overlay.css';
  import { isBright } from '$companion/embodiment/scene.js';
  import { FULL_SCREEN_BUTTON, fullScreen, HOME_SCREEN_HINT } from '$companion/full-screen.js';
  import { HER_VIEW_LINK } from '$companion/start-view.js';
  import GardenPageHeader from '$lib/components/garden/GardenPageHeader.svelte';
  import { getCompanionName } from '$lib/stores/companion.svelte';
  import { serverSessionSettled } from '$lib/stores/auth.svelte';
  import { onDestroy } from 'svelte';
  import PresenceStage from './PresenceStage.svelte';
  import { browserEnvironment, browserSocketUrl, PresenceSession, type PresenceView } from './presence-session';
  import { turnOf, type PresencePhase } from './view';

  let { companionId }: { companionId: string } = $props();

  const label = $derived(getCompanionName());
  let view = $state.raw<PresenceView>()!;
  let text = $state('');
  // The layout keys this page by companion, so the id never changes under it.
  // svelte-ignore state_referenced_locally
  const browser = browserEnvironment(companionId);
  // svelte-ignore state_referenced_locally
  const session = new PresenceSession(browserSocketUrl(companionId, location), (next) => {
    view = next;
    if (next.returned) text = [next.returned, text].filter(Boolean).join(' ');
  }, {
    ...browser,
    // A new session closes the sockets of the one before, so let a renewal under way finish first.
    access: async () => {
      await serverSessionSettled();
      return await browser.access();
    },
  });
  let present = $state(true);
  let room = $state<HTMLElement | null>(null);
  let bright = $state(true);

  /** Nothing listens, plays, draws or stays connected once the page is gone. */
  function leave(): void {
    present = false;
    fullScreen.leave();
    session.dispose();
  }
  onDestroy(leave);

  function submit(event: SubmitEvent): void {
    event.preventDefault();
    if (text.trim() && session.send(text)) text = '';
  }

  const STATE: Record<PresencePhase, { text: string; tone: string }> = {
    connecting: { text: 'Connecting…', tone: 'warning' },
    lost: { text: 'Connection lost. Trying again…', tone: 'danger' },
    signed_out: { text: 'Signed out', tone: 'danger' },
    no_permission: { text: 'No permission', tone: 'danger' },
    here: { text: 'Connected', tone: 'success' },
    listening: { text: 'Listening…', tone: 'success' },
    thinking: { text: 'Thinking…', tone: 'success' },
    speaking: { text: 'Speaking', tone: 'success' },
  };
  const ended = $derived(view.phase === 'signed_out' || view.phase === 'no_permission');
  const connected = $derived(!ended && view.phase !== 'connecting' && view.phase !== 'lost');
  const listening = $derived(view.microphone !== 'off' && view.microphone !== 'unavailable');
  const corners = $derived(FULL_SCREEN_BUTTON[$fullScreen.on ? 'leave' : 'enter']);
  // The header that says so otherwise is covered then.
  const notice = $derived(view.notice ?? ($fullScreen.on && !connected ? STATE[view.phase].text : null));
  const said = $derived(view.said);
  $effect(() => {
    void said;
    fullScreen.wake();
  });
  $effect(() => { if (ended) fullScreen.leave(); });
  const heard = $derived(view.speech === 'on' || view.speech === 'asking');
  const speechTitle = $derived(view.speech === 'unavailable' ? `${label} has no voice here`
    : heard ? `Mute ${label}` : `Hear ${label}`);
  const microphoneTitle = $derived(view.microphone === 'unavailable' ? 'Voice input is not available here'
    : listening ? 'Turn the microphone off' : `Talk to ${label}`);
</script>

<svelte:head>
  <!-- What the hint promises: from the Home Screen this page opens without the browser's bars. -->
  <meta name="apple-mobile-web-app-capable" content="yes" />
</svelte:head>

<!-- A document that comes back out of the browser's memory has nothing running in it. -->
<svelte:window onpagehide={leave} onpageshow={(event) => { if (event.persisted) location.reload(); }} />

<div class="garden-page presence-page">
  <GardenPageHeader eyebrow="Live" title="Presence" showSearch={false} sticky={false}>
    {#snippet actions()}
      <span class="garden-status garden-status--{STATE[view.phase].tone}" role="status">{STATE[view.phase].text}</span>
      <!-- The Companion UI is the other screen of this same thread. -->
      <a class="garden-action" href={HER_VIEW_LINK} rel="external">Open the app</a>
    {/snippet}
  </GardenPageHeader>

  <!-- Full screen lays this out anew and moves nothing in the document, so she goes on as she is. -->
  <section class="presence-room" data-tone={bright ? 'bright' : 'dark'} aria-label="{label}, live" bind:this={room}>
    <div class="presence-frame">
      {#if ended}
        <div class="presence-ended" role="alert">
          {#if view.phase === 'signed_out'}
            <p>You are signed out. Sign in to be with {label} again.</p>
            <a class="garden-action garden-action--primary" href="/fleet/login" rel="external">Sign in</a>
          {:else}
            <p>Your account may not talk to {label} here. Ask the owner of this cluster if you should be able to.</p>
            <button type="button" class="garden-action" onclick={() => { session.retry(); }}>Try again</button>
          {/if}
        </div>
      {:else if present}
        <PresenceStage {companionId} {label} full={$fullScreen.on} turn={turnOf(view.phase)} movements={view.movements} picks={view.picks} voice={view.voice}
          onShown={(shown) => { session.setBodyShown(shown); }}
          onScreen={(screen) => { bright = isBright(screen); session.setScreen(screen); }} />
      {/if}
    </div>

    {#if !ended}
      <div class="presence-words">
        {#if view.heard}<p class="presence-heard">{view.heard}</p>{/if}
        {#if view.subtitle}<p class="presence-subtitle" aria-live="polite" aria-label="{label} says">{view.subtitle}</p>{/if}
      </div>
      <button type="button" class="full-screen-button fades" aria-label={corners.name} title={corners.name}
        onclick={() => { if (room) fullScreen.toggle(room); }}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d={corners.path} /></svg>
      </button>
      <div class="presence-bar">
        {#if $fullScreen.hint}
          <p class="full-screen-hint">{HOME_SCREEN_HINT} <button type="button" onclick={() => { fullScreen.dismissHint(); }}>Got it</button></p>
        {/if}
        {#if notice}<p class="presence-notice" role="status">{notice}</p>{/if}
        <form class="presence-controls" onsubmit={submit}>
          <button type="button" class="garden-action fades {listening ? 'garden-action--primary' : ''}" aria-pressed={listening}
            aria-label={microphoneTitle} title={microphoneTitle} data-in-use={listening || undefined}
            disabled={!connected || view.microphone === 'unavailable'} onclick={() => void session.toggleMicrophone()}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true">
              <rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3" />
            </svg>
          </button>
          <button type="button" class="garden-action fades {heard ? 'garden-action--primary' : ''}" aria-pressed={heard}
            aria-label={speechTitle} title={speechTitle} disabled={!connected} onclick={() => { session.toggleSpeech(); }}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5H4Z" />
              {#if heard}<path d="M15.5 9a4.5 4.5 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11" />{:else}<path d="m16 9.5 5 5m0-5-5 5" />{/if}
            </svg>
          </button>
          <button type="button" class="garden-action garden-action--danger fades" aria-label="Stop {label}" title="Stop {label}"
            data-in-use={view.canStop || undefined} disabled={!view.canStop} onclick={() => { session.stop(); }}>
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="1.5" /></svg>
          </button>
          <div class="presence-write fades" data-in-use={text.trim() !== '' || undefined}>
            <input bind:value={text} disabled={!connected} placeholder="Write to {label}…" aria-label="Write to {label}" autocomplete="off" />
            {#if view.phase === 'lost'}
              <button type="button" class="garden-action" onclick={() => { session.retry(); }}>Try now</button>
            {:else}
              <button type="submit" class="garden-action garden-action--primary" disabled={!connected || !text.trim()}>Send</button>
            {/if}
          </div>
        </form>
        {#if view.speech === 'unavailable'}<p class="presence-notice" role="status">{speechTitle}. Replies appear as text.</p>{/if}
      </div>
    {/if}
  </section>
</div>

<style>
  /* The page fills what the frame of the Garden leaves of the window: its padding, and on a phone its top bar. */
  .presence-page {
    height: calc(100dvh - 5rem);
    min-height: 26rem;
  }
  @media (min-width: 640px) { .presence-page { height: calc(100dvh - 5.5rem); } }
  @media (min-width: 1024px) { .presence-page { height: calc(100dvh - 3rem); } }

  .presence-room {
    display: grid;
    min-height: 0;
    flex: 1;
    grid-template: minmax(0, 1fr) auto / minmax(0, 1fr);
  }
  .presence-frame,
  .presence-words,
  .full-screen-button { grid-area: 1 / 1; }

  .presence-frame {
    position: relative;
    overflow: hidden;
    border: 1px solid var(--color-line);
    border-radius: var(--radius-card);
    background: var(--color-surface);
  }

  .presence-ended {
    display: grid;
    height: 100%;
    place-content: center;
    justify-items: center;
    gap: 1rem;
    padding: 1.5rem;
    color: var(--color-ink);
    text-align: center;
  }
  .presence-ended p { max-width: 28rem; line-height: 1.6; }

  .full-screen-button {
    z-index: 1;
    margin: 0.75rem;
    align-self: start;
    justify-self: end;
  }

  /* The words lie over the picture, and the picture can still be turned through them. */
  .presence-words {
    z-index: 1;
    display: grid;
    margin: 1rem;
    align-self: end;
    justify-items: center;
    gap: 0.5rem;
    pointer-events: none;
  }
  .presence-room:global([data-live-room]:not([data-covered])) .presence-bar { margin-bottom: 3.5rem; }
  .presence-room:global([data-live-room]) .presence-write { flex-basis: 9rem; min-width: 0; }
  .presence-room:global([data-live-room]) :is(.garden-action--danger, button[type="submit"]):disabled { display: none; }

  .presence-words p {
    max-width: min(44rem, 100%);
    border-radius: 0.75rem;
    padding: 0.5rem 0.875rem;
    line-height: 1.5;
    overflow-wrap: anywhere;
    white-space: pre-line;
  }
  .presence-heard {
    background: rgb(246 241 231 / 0.86);
    color: #3a352c;
    font-size: 0.8125rem;
  }
  /* A reversed column stays at her newest words until somebody scrolls back. */
  .presence-subtitle {
    display: flex;
    max-height: min(9.5rem, var(--shown-height, 100dvh) * 0.27);
    flex-direction: column-reverse;
    overflow-y: auto;
    background: rgb(26 28 35 / 0.72);
    color: #f6f1e7;
    pointer-events: auto;
  }

  .presence-bar {
    z-index: 1;
    display: grid;
    margin-top: 1rem;
    grid-area: 2 / 1;
    gap: 1rem;
  }
  .presence-notice { color: var(--color-muted); font-size: 0.8125rem; }

  .presence-controls,
  .presence-write {
    display: flex;
    gap: 0.5rem;
  }
  .presence-controls { flex-wrap: wrap; }
  /* Moves to a row of its own where the buttons leave too little room. */
  .presence-write { flex: 1 1 16rem; }
  .presence-controls svg { width: 1.25rem; height: 1.25rem; }
  .presence-controls button { min-width: 2.75rem; }
  .presence-controls button:disabled { cursor: not-allowed; opacity: 0.45; }
  .presence-controls input {
    min-width: 0;
    min-height: 2.75rem;
    flex: 1;
    border: 1px solid var(--color-line);
    border-radius: var(--radius-control);
    background: var(--color-surface);
    padding: 0.5rem 0.75rem;
    color: var(--color-ink);
    /* Smaller text makes a phone zoom into the field. */
    font-size: 1rem;
  }

  /* Full screen: over the navigation of the Garden, under its messages. */
  .presence-room:global([data-full-screen]) {
    z-index: 45;
    background: var(--stage-wall);
  }
  .presence-room:global([data-full-screen]) .presence-frame {
    grid-row: 1 / -1;
    border: 0;
    border-radius: 0;
  }
  .presence-room:global([data-full-screen]) .full-screen-button {
    margin: max(0.75rem, env(safe-area-inset-top)) max(0.75rem, env(safe-area-inset-right)) 0 0;
  }
  .presence-room:global([data-full-screen]) .presence-bar {
    margin: 0;
    justify-items: center;
    gap: 0.75rem;
    padding: 0 max(1rem, env(safe-area-inset-right)) max(1rem, env(safe-area-inset-bottom)) max(1rem, env(safe-area-inset-left));
    pointer-events: none;
  }
  /* She can be touched wherever there is no control. Said of the parts only, so that what lies in one fades with it. */
  .presence-notice,
  .presence-controls > * { pointer-events: auto; }
  .presence-room:global([data-full-screen]) .presence-controls {
    width: min(100%, 44rem);
    justify-content: center;
  }
  .presence-room:global([data-full-screen]) :is(.garden-action, input, .presence-notice) {
    border: 1px solid var(--stage-line);
    border-radius: 999px;
    background: var(--stage-glass);
    color: var(--stage-ink);
    backdrop-filter: blur(16px);
  }
  .presence-room:global([data-full-screen]) .garden-action--primary {
    border-color: transparent;
    background: var(--color-gold-600);
    color: white;
  }
  .presence-room:global([data-full-screen]) .presence-notice { padding: 0.35rem 0.9rem; }
  .presence-room:global([data-full-screen]) input::placeholder { color: var(--stage-quiet); }

  /* On a lying phone with its keyboard open the words go beside her. */
  @container (max-height: 15rem) {
    .presence-words {
      width: clamp(11rem, 50cqw - 6rem, 17rem);
      margin: 0.75rem calc(max(0.75rem, env(safe-area-inset-right)) + 44px + 0.75rem) 0.75rem auto;
    }
    .presence-subtitle { max-height: calc(100cqh - 5.5rem); }
  }
</style>
