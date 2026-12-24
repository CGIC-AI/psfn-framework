<script lang="ts">
  import { onMount } from 'svelte';
  import '../app.css';
  import { page } from '$app/state';
  import { beforeNavigate, goto } from '$app/navigation';
  import { resolve } from '$app/paths';
  const base = resolve('/').replace(/\/$/, '');
  import { navGroups } from '$lib/nav';
  import OperatorNavigation from '$lib/components/navigation/OperatorNavigation.svelte';
  import FleetNavigation from '$lib/components/navigation/FleetNavigation.svelte';
  import { resolveFleetView } from '$lib/fleet/fleet-views';
  import type { ConsoleNavigationGroup } from '$lib/nav/presentation';
  import {
    ATTENTION_SOURCES,
    createAttentionRefreshController,
    mergeAttentionPollResults,
    resetInboxTabCounts,
    type AttentionCounts,
    type AttentionRefreshController,
    type AttentionScopeKey,
    shouldResetAttentionCounts,
    updateAttentionCountsIfChanged,
  } from '$lib/nav/attention';
  import { resolveThemeMenuLabel, resolveThemeTemplate } from '$lib/theme/loader';
  import {
    getToken,
    isAuthenticated,
    isAuthResolved,
    activateSessionScopeFromPath,
    ensureAuthResolved,
    clearToken,
    startServerSessionRefresh,
    stopServerSessionRefresh,
  } from '$lib/stores/auth.svelte';
  import { usesAdminTokenOperatorDoor } from '$lib/stores/auth-storage';
  import {
    ensureCompanionNameLoaded,
    getCompanionName,
  } from '$lib/stores/companion.svelte';
  import {
    ensureUiPreferencesLoaded,
    getActiveThemePack,
  } from '$lib/stores/ui-preferences.svelte';
  import { getToasts, removeToast } from '$lib/stores/toast.svelte';
  import { clearToasts } from '$lib/stores/toast.svelte';
  import { clearJournalDisclosures } from '$lib/stores/journal-disclosure-session';
  import {
    activateCompanionScopeFromPath,
    isFleetOverviewPath,
    parseCompanionGardenScope,
    resolveGardenBrowserPathname,
    scopeGardenPath,
  } from '$lib/fleet/companion-scope';
  import {
    fetchFleetPortalProjection,
    type FleetPortalProjection,
  } from '$lib/fleet/portal';
  import { fleetCostNavigationPath } from '$lib/fleet/fleet-costs';
  import { createVisibilityAwarePoller } from '$lib/polling/visibility-aware-poller';
  import { reconcilePollingSnapshot } from '$lib/polling/silent-background-revalidation';
  import { logoutFleetSession } from '$lib/api/fleet-session';
  import { apiFetch } from '$lib/api/client';
  import { canonicalGardenDestination } from '$lib/nav/canonical-routes';
  import { requestCommandPalette } from '$lib/page-design/command-palette';
  import { crossesPresenceBoundary } from '$lib/presence/page-policy';

  let { children } = $props();

  beforeNavigate(({ from, to, willUnload, cancel }) => {
    if (willUnload || !crossesPresenceBoundary(from, to)) return;
    cancel();
    window.location.assign(to!.url);
  });

  let mobileNavOpen = $state(false);
  let fleetProjection = $state<FleetPortalProjection | null>(null);
  let fleetProjectionController: AbortController | null = null;
  let fleetProjectionError = $state('');
  const gardenPathname = $derived(resolveGardenBrowserPathname(page.url.pathname));
  const companionScope = $derived(parseCompanionGardenScope(gardenPathname));
  const activeCompanionId = $derived(companionScope?.companionId ?? null);
  const companionName = $derived(getCompanionName());
  const activeTheme = $derived(getActiveThemePack());
  const sidebarSubtitle = $derived(resolveThemeTemplate(activeTheme.ui.sidebarSubtitleTemplate, { companionName }));
  const appTitle = $derived(resolveThemeTemplate(activeTheme.ui.appTitleTemplate, { companionName }));

  // ── Human-in-the-loop attention badges (push-driven via WS, fallback poll only when disconnected) ──
  let attentionCounts = $state<AttentionCounts>({});
  let attentionPollGeneration = 0;
  let attentionScopeKey: AttentionScopeKey | undefined;
  let attentionController: AttentionRefreshController | null = null;
  let activeAttentionFeedScope: string | null = null;

  function clearAttentionCounts(): void {
    attentionPollGeneration += 1;
    attentionCounts = {};
    resetInboxTabCounts();
  }

  async function refreshAttentionCounts(): Promise<void> {
    if (!isAuthenticated()) return;
    const requestGeneration = ++attentionPollGeneration;
    const requestCompanionId = activeCompanionId;
    const results = await Promise.all(
      ATTENTION_SOURCES.map(async (source) => {
        try {
          const count = await source.fetchCount();
          return { path: source.path, count };
        } catch {
          return { path: source.path };
        }
      }),
    );
    if (
      requestGeneration === attentionPollGeneration
      && requestCompanionId === activeCompanionId
    ) {
      const polledCounts = mergeAttentionPollResults(attentionCounts, results);
      updateAttentionCountsIfChanged(attentionCounts, polledCounts, (nextCounts) => {
        attentionCounts = nextCounts;
      });
    }
  }

  async function refreshFleetProjection(): Promise<void> {
    if (!activeCompanionId) return;
    fleetProjectionController?.abort();
    const controller = new AbortController();
    fleetProjectionController = controller;
    try {
      const result = await fetchFleetPortalProjection(controller.signal);
      if (fleetProjectionController !== controller) return;
      const reconciledCompanions = fleetProjection
        ? reconcilePollingSnapshot(fleetProjection.companions, result.companions)
        : result.companions;
      if (!fleetProjection || reconciledCompanions !== fleetProjection.companions) {
        fleetProjection = { ...result, companions: reconciledCompanions };
      }
      fleetProjectionError = '';
      if (!result.companions.some(companion => (
        companion.companionId === activeCompanionId && companion.gardenPath
      ))) {
        clearAttentionCounts();
        clearToasts();
        await activateCompanionScopeFromPath('/fleet');
        window.location.assign('/fleet');
      }
    } catch (error) {
      if (controller.signal.aborted || fleetProjectionController !== controller) return;
      fleetProjectionError = error instanceof Error ? error.message : 'Cluster roster unavailable';
    }
  }

  async function switchCompanion(event: Event): Promise<void> {
    const target = event.currentTarget as HTMLSelectElement;
    const selected = fleetProjection?.companions.find(companion => (
      companion.companionId === target.value
    ));
    if (!selected?.gardenPath || selected.companionId === activeCompanionId) return;
    clearAttentionCounts();
    clearToasts();
    try {
      await activateCompanionScopeFromPath(selected.gardenPath);
      window.location.assign(selected.gardenPath);
    } catch {
      fleetProjectionError = 'Unable to clear the previous companion session. Try again.';
    }
  }

  const consoleNavigationGroups = $derived(navGroups.map((group) => ({
    id: group.id,
    label: group.defaultLabel,
    attention: group.items.reduce((sum, item) => (
      item.indicatorTone === 'waiting' ? sum : sum + (attentionCounts[item.path] ?? 0)
    ), 0),
    items: group.items.filter(item => companionScope || !item.gatewayOnly).map((item) => {
      const labels = resolveThemeMenuLabel(activeTheme, item.id, item.defaultLabel, { companionName });
      return {
        id: item.id,
        path: item.path,
        href: item.id === 'fleet-costs'
          ? fleetCostNavigationPath(gardenPathname)
          : scopeGardenPath(item.path, gardenPathname),
        icon: item.icon,
        primaryLabel: labels.primaryLabel,
        secondaryLabel: labels.secondaryLabel,
        attention: attentionCounts[item.path] ?? 0,
        indicatorTone: item.indicatorTone ?? 'attention',
        active: isActive(item.path),
      };
    }),
  })) as ConsoleNavigationGroup[]);

  // Check if current path is the login page
  // SvelteKit strips the base path from page.url.pathname, so we check for '/login'
  let isLoginPage = $derived(
    gardenPathname === '/login' || companionScope?.innerPath === '/login',
  );
  let isFleetPage = $derived(isFleetOverviewPath(gardenPathname));
  const activeFleetView = $derived(resolveFleetView(page.url.search, page.url.hash));

  // Redirect to login if not authenticated (except on login page itself)
  $effect(() => {
    const destination = canonicalGardenDestination(
      gardenPathname,
      page.url.search,
      page.url.hash,
    );
    if (destination && typeof window !== 'undefined') {
      window.location.replace(destination);
    }
  });

  $effect(() => {
    const pathname = gardenPathname;
    void activateSessionScopeFromPath(pathname).catch((error: unknown) => {
      console.warn('Garden session scope activation failed.', error);
    });
    const nextAttentionScopeKey = isLoginPage || isFleetPage
      ? null
      : (activeCompanionId ?? 'single-companion');
    if (shouldResetAttentionCounts(attentionScopeKey, nextAttentionScopeKey)) {
      clearAttentionCounts();
    }
    attentionScopeKey = nextAttentionScopeKey;
    clearToasts();
    if (isLoginPage || isFleetPage) {
      activeAttentionFeedScope = null;
      attentionController?.stop();
      return;
    }
    if (!isAuthResolved()) {
      void ensureAuthResolved();
      return;
    }
    if (!isAuthenticated()) {
      activeAttentionFeedScope = null;
      attentionController?.stop();
      clearJournalDisclosures();
      if (companionScope) {
        window.location.assign('/fleet/login');
      } else {
        goto(`${base}/login`);
      }
      return;
    }
    void ensureCompanionNameLoaded(true);
    void ensureUiPreferencesLoaded();
    if (companionScope) void refreshFleetProjection();
    if (attentionController) {
      const feedScope = activeCompanionId ?? 'single-companion';
      if (activeAttentionFeedScope !== feedScope) {
        activeAttentionFeedScope = feedScope;
        attentionController.stop();
        attentionController.start();
      }
    }
  });

  $effect(() => {
    if (typeof document === 'undefined') return;
    document.title = appTitle;
  });

  async function handleLogout() {
    if (companionScope || isFleetPage) {
      try {
        if (usesAdminTokenOperatorDoor()) {
          // Key-mode sign-out: only the gateway can clear the HttpOnly key cookie.
          const response = await fetch('/fleet/logout', { method: 'POST', credentials: 'include' });
          if (!response.ok) throw new Error(`Sign out failed (${response.status})`);
        } else {
          await logoutFleetSession();
        }
        clearJournalDisclosures();
        clearToken();
        clearAttentionCounts();
        window.location.assign('/fleet/login');
        return;
      } catch {
        fleetProjectionError = 'Sign out failed. Please try again.';
        return;
      }
    }
    const token = getToken();
    const headers = token
      ? { Authorization: `Bearer ${token}` }
      : undefined;
    try {
      const response = await apiFetch('/api/admin/logout', {
        method: 'POST',
        ...(headers ? { headers } : {}),
        credentials: 'include',
      });
      if (!response.ok) throw new Error('Server sign out failed');
    } catch {
      fleetProjectionError = 'Sign out failed. Please try again.';
      return;
    }
    clearJournalDisclosures();
    clearToken();
    clearAttentionCounts();
    window.location.assign(`${base}/login`);
  }

  function isActive(navPath: string): boolean {
    const currentPath = companionScope?.innerPath ?? gardenPathname;
    if (navPath === '/') {
      return currentPath === '/';
    }
    return currentPath.startsWith(navPath);
  }

  function isEditableTarget(target: EventTarget | null): boolean {
    const element = target as HTMLElement | null;
    if (!element) return false;
    if (element.isContentEditable) return true;
    return !!element.closest('input, textarea, select, [contenteditable="true"]');
  }

  function isVisibleElement(element: HTMLElement): boolean {
    const style = window.getComputedStyle(element);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function focusSearchTarget() {
    if (typeof window === 'undefined') return;
    const targets = Array.from(document.querySelectorAll<HTMLElement>('[data-search-shortcut]'));
    const target = targets.find(isVisibleElement);
    if (!target) return;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      target.focus();
      target.select?.();
      return;
    }
    target.focus();
  }

  function openMobileCommandPalette(): void {
    if (typeof window !== 'undefined') requestCommandPalette(window);
  }

  function closeEscapeTarget() {
    if (typeof window === 'undefined') return;
    const targets = Array.from(document.querySelectorAll<HTMLElement>('[data-esc-close]'));
    const target = targets.find(isVisibleElement);
    target?.click();
  }

  onMount(() => {
    startServerSessionRefresh();
    if (!isLoginPage) {
      void ensureAuthResolved();
    }
    if (!isLoginPage && !isFleetPage) {
      void ensureUiPreferencesLoaded();
    }

    const mediaQuery = window.matchMedia('(min-width: 1024px)');

    const syncViewport = () => {
      if (mediaQuery.matches) {
        mobileNavOpen = false;
      }
    };

    const handleGlobalKeydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key === '/') {
        if (isEditableTarget(event.target)) return;
        event.preventDefault();
        focusSearchTarget();
        return;
      }
      if (event.key === 'Escape') {
        closeEscapeTarget();
      }
    };

    syncViewport();
    mediaQuery.addEventListener('change', syncViewport);
    document.addEventListener('keydown', handleGlobalKeydown);

    const controller = createAttentionRefreshController({
      fallbackIntervalMs: 60_000,
      refresh: refreshAttentionCounts,
    });
    attentionController = controller;
    if (!isLoginPage && !isFleetPage && isAuthenticated()) {
      activeAttentionFeedScope = activeCompanionId ?? 'single-companion';
      controller.start();
    }
    const fleetProjectionPoller = createVisibilityAwarePoller({
      intervalMs: 30_000,
      refresh: () => {
        if (activeCompanionId) return refreshFleetProjection();
      },
    });
    fleetProjectionPoller.start();

    return () => {
      mediaQuery.removeEventListener('change', syncViewport);
      document.removeEventListener('keydown', handleGlobalKeydown);
      activeAttentionFeedScope = null;
      controller.stop();
      attentionController = null;
      fleetProjectionPoller.stop();
      stopServerSessionRefresh();
      fleetProjectionController?.abort();
      fleetProjectionController = null;
    };
  });
</script>

{#if isLoginPage}
  {@render children()}
{:else if isFleetPage}
  <div class="relative flex h-screen bg-bark-100">
    <FleetNavigation
      activeView={activeFleetView}
      onLogout={handleLogout}
      bind:mobileOpen={mobileNavOpen}
    />

    <main class="min-w-0 flex-1 overflow-y-auto">
      <div class="garden-mobile-topbar lg:hidden">
        <div class="mx-auto flex h-12 max-w-[100rem] items-center justify-between gap-2 px-3 sm:px-5">
          <button
            type="button"
            onclick={() => mobileNavOpen = true}
            class="inline-flex min-h-9 shrink-0 items-center gap-2 rounded-lg border border-bark-300 bg-surface px-2.5 py-1.5 text-sm font-medium text-shadow-800 transition-colors hover:border-gold-300 hover:text-shadow-900"
            aria-label="Open cluster navigation"
          >
            <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" d="M4 6h16M4 12h16M4 18h16" />
            </svg>
            Menu
          </button>
          <span class="min-w-0 flex-1 truncate text-right font-serif text-sm font-semibold text-shadow-900">
            Cluster overview
          </span>
        </div>
      </div>
      {@render children()}
    </main>
  </div>
{:else}
  <div class="relative flex h-screen bg-bark-100">
    <OperatorNavigation
      groups={consoleNavigationGroups}
      {appTitle}
      {sidebarSubtitle}
      {companionName}
      {activeCompanionId}
      {fleetProjection}
      {fleetProjectionError}
      onSwitchCompanion={(event) => void switchCompanion(event)}
      onLogout={handleLogout}
      bind:mobileOpen={mobileNavOpen}
    />

    <main class="min-w-0 flex-1 overflow-y-auto">
      <div class="garden-mobile-topbar lg:hidden">
        <div class="mx-auto flex h-12 max-w-[100rem] items-center justify-between gap-2 px-3 sm:px-5">
          <button
            type="button"
            onclick={() => mobileNavOpen = true}
            class="inline-flex min-h-9 shrink-0 items-center gap-2 rounded-lg border border-bark-300 bg-surface px-2.5 py-1.5 text-sm font-medium text-shadow-800 transition-colors hover:border-gold-300 hover:text-shadow-900"
            aria-label="Open operator navigation"
          >
            <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" d="M4 6h16M4 12h16M4 18h16" />
            </svg>
            Menu
          </button>
          <span class="min-w-0 flex-1 truncate text-center font-serif text-sm font-semibold text-shadow-900">
            {companionName}
          </span>
          <button
            type="button"
            onclick={openMobileCommandPalette}
            class="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-bark-300 bg-surface text-shadow-600 transition-colors hover:border-gold-300 hover:text-shadow-900"
            aria-label="Search Garden destinations"
          >
            <svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
              <circle cx="11" cy="11" r="7"></circle>
              <path d="m20 20-4-4"></path>
            </svg>
          </button>
        </div>
      </div>
      <div class="console-page-frame mx-auto w-full max-w-[100rem] px-3 py-4 sm:px-5 sm:py-5 lg:px-7 lg:py-6">
        {@render children()}
      </div>
    </main>

    <!-- Global toasts -->
    <div class="fixed top-3 right-3 sm:top-4 sm:right-4 z-50 space-y-2 w-[calc(100%-1.5rem)] sm:w-full sm:max-w-sm pointer-events-none">
      {#each getToasts() as toast (toast.id)}
        <div
          class="pointer-events-auto rounded-lg border px-3 py-2.5 shadow-lg backdrop-blur-sm
            {toast.kind === 'success' ? 'bg-moss-50/95 border-moss-200 text-moss-700' :
             toast.kind === 'error' ? 'bg-wilt-50/95 border-wilt-200 text-wilt-700' :
             'bg-bark-50/95 border-bark-300 text-bark-700'}"
          role="status"
          aria-live="polite"
        >
          <div class="flex items-start gap-2">
            <p class="text-sm leading-relaxed flex-1">{toast.message}</p>
            <button
              data-esc-close
              onclick={() => removeToast(toast.id)}
              class="text-bark-500 hover:text-bark-700 leading-none text-lg"
              aria-label="Dismiss notification"
            >
              &times;
            </button>
          </div>
        </div>
      {/each}
    </div>
  </div>
{/if}
