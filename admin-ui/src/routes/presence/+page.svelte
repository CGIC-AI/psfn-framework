<script lang="ts">
  import { page } from '$app/state';
  import { parseCompanionGardenScope, resolveGardenBrowserPathname } from '$lib/fleet/companion-scope';
  import { checkPagePolicy } from '$lib/presence/page-policy';
  import PresencePage from '$lib/presence/PresencePage.svelte';
  import { isAuthenticated } from '$lib/stores/auth.svelte';

  // Only the gateway serves these pages under a companion's address, and only there is her socket.
  const companionId = $derived(parseCompanionGardenScope(resolveGardenBrowserPathname(page.url.pathname))?.companionId);
  const policy = parseCompanionGardenScope(location.pathname) ? checkPagePolicy() : null;
  if (policy === 'reload') location.reload();
</script>

{#if !companionId}
  <div class="garden-empty"><p>Presence works in the Garden behind the gateway. This Garden is served without one.</p></div>
{:else if policy === 'refused'}
  <div class="garden-error" role="alert">
    <p>This page came without the browser rights it needs for 3D and the microphone. A proxy in front of the Garden may be replacing its headers.</p>
  </div>
{:else if policy === 'ready' && isAuthenticated()}
  {#key companionId}<PresencePage {companionId} />{/key}
{:else}
  <div class="garden-loading" aria-busy="true"><span>Connecting…</span></div>
{/if}
