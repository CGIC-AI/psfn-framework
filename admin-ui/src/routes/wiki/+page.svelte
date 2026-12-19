<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import {
    getSharedWorldWikiDocument,
    getWikiDocument,
    listSharedWorldWikiDocuments,
    listWikiDocuments,
    listWikiScopes,
    searchWikiDocuments,
    type WikiListResponse,
    type WikiScopeSummary,
  } from '$lib/api/endpoints/wiki';
  import BoundedList from '$lib/components/garden/BoundedList.svelte';
  import CardGrid from '$lib/components/garden/CardGrid.svelte';
  import CollapsibleSection from '$lib/components/garden/CollapsibleSection.svelte';
  import GardenPageHeader from '$lib/components/garden/GardenPageHeader.svelte';
  import GardenTabBar, { type GardenTabItem } from '$lib/components/garden/GardenTabBar.svelte';
  import LazyGardenPage from '$lib/components/garden/LazyGardenPage.svelte';
  import { scopeGardenPath } from '$lib/fleet/companion-scope';
  import {
    canonicalKnowledgePath,
    KNOWLEDGE_TABS,
    resolveKnowledgeTab,
  } from '$lib/nav/canonical-routes';
  import WikiScopeTabs from './WikiScopeTabs.svelte';
  import { resolveWikiDeepLink } from './wiki-navigation';
  import type { WikiDocument, WikiDocumentListEntry, WikiSearchMatch } from '../../../../src/faculties/wiki/types';
  import {
    parseNamedWardrobeLookDocument,
    parsePersonalProjectDocument,
    type NamedWardrobeLook,
    type PersonalProjectManifest,
  } from '../../../../src/faculties/wiki/personal-project-contracts';

  const knowledgeTabs: GardenTabItem[] = KNOWLEDGE_TABS.map(tab => ({ ...tab }));
  const activeTab = $derived(resolveKnowledgeTab(page.url.searchParams));
  const loadConcernsPage = () => import('../concerns/+page.svelte');
  const loadWishlistPage = () => import('../wishlist/+page.svelte');
  const loadImagesPage = () => import('../images/LazyPageContent.svelte');
  let wikiLoadStarted = false;

  function selectKnowledgeTab(id: string): void {
    const tab = KNOWLEDGE_TABS.find(candidate => candidate.id === id)?.id;
    if (!tab || tab === activeTab) return;
    void goto(scopeGardenPath(canonicalKnowledgePath(tab)), {
      noScroll: true,
    });
  }

  let data = $state<WikiListResponse | null>(null);
  let selected = $state<WikiDocument | null>(null);
  let searchMatches = $state<WikiSearchMatch[]>([]);
  let loading = $state(true);
  let refreshing = $state(false);
  let loadingDocumentId = $state('');
  let errorMessage = $state('');
  let searchQuery = $state('');
  let projects = $state<PersonalProjectManifest[]>([]);
  let wardrobeLooks = $state<NamedWardrobeLook[]>([]);
  let scopes = $state<WikiScopeSummary[]>([]);
  let activeScopeKey = $state('personal');
  let sharedDocuments = $state<WikiDocumentListEntry[]>([]);
  let sharedSiteId = $state('');

  let documents = $derived(activeScopeKey === 'personal' ? (data?.documents ?? []) : sharedDocuments);
  let sharedScopes = $derived(scopes.filter((scope) => scope.scope !== 'personal'));
  let selectedId = $derived(selected?.id ?? '');

  async function loadDocuments() {
    errorMessage = '';
    try {
      data = await listWikiDocuments();
      try {
        const scopesPayload = await listWikiScopes();
        scopes = scopesPayload.scopes;
      } catch {
        scopes = [];
      }
      const projectDocuments = await Promise.all(
        data.documents
          .filter((document) => document.tags.includes('psfn:personal-project'))
          .map((document) => getWikiDocument(document.id)),
      );
      const lookDocuments = await Promise.all(
        data.documents
          .filter((document) => document.tags.includes('psfn:named-look'))
          .map((document) => getWikiDocument(document.id)),
      );
      projects = projectDocuments.map(parsePersonalProjectDocument);
      wardrobeLooks = lookDocuments.map(parseNamedWardrobeLookDocument);
      if (!selected && data.documents[0]) {
        await selectDocument(data.documents[0].id);
      }
      const sharedSiteIds = scopes
        .filter((scope) => scope.scope !== 'personal')
        .map((scope) => scope.siteId ?? scope.scope);
      const deepLink = resolveWikiDeepLink(window.location.search, sharedSiteIds);
      if (deepLink.scopeKey !== 'personal') {
        await selectScope(deepLink.scopeKey, false);
      }
      const canonicalUrl = `${window.location.pathname}${deepLink.canonicalSearch}${window.location.hash}`;
      window.history.replaceState(window.history.state, '', canonicalUrl);
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : 'Failed to load wiki documents.';
    } finally {
      loading = false;
      refreshing = false;
    }
  }

  async function refreshDocuments() {
    refreshing = true;
    await loadDocuments();
  }

  async function selectDocument(id: string) {
    loadingDocumentId = id;
    errorMessage = '';
    try {
      selected = activeScopeKey === 'personal'
        ? await getWikiDocument(id)
        : await getSharedWorldWikiDocument(activeScopeKey, id);
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : 'Failed to load wiki document.';
    } finally {
      loadingDocumentId = '';
    }
  }

  async function selectScope(key: string, updateUrl = true) {
    if (key === activeScopeKey) return;
    activeScopeKey = key;
    selected = null;
    errorMessage = '';
    if (key === 'personal') {
      if (updateUrl) {
        window.history.replaceState(window.history.state, '', `${window.location.pathname}?scope=personal`);
      }
      if (data?.documents[0]) await selectDocument(data.documents[0].id);
      return;
    }
    loading = true;
    try {
      const payload = await listSharedWorldWikiDocuments(key);
      sharedSiteId = payload.siteId;
      sharedDocuments = payload.documents;
      if (payload.documents[0]) {
        await selectDocument(payload.documents[0].id);
      }
      if (updateUrl) {
        window.history.replaceState(
          window.history.state,
          '',
          `${window.location.pathname}?scope=shared&site=${encodeURIComponent(key)}`,
        );
      }
    } catch (error) {
      sharedSiteId = '';
      sharedDocuments = [];
      errorMessage = error instanceof Error ? error.message : 'Failed to load shared-world wiki documents.';
    } finally {
      loading = false;
    }
  }

  async function runSearch() {
    const query = searchQuery.trim();
    if (!query) {
      searchMatches = [];
      return;
    }
    errorMessage = '';
    try {
      const result = await searchWikiDocuments(query);
      searchMatches = result.matches;
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : 'Failed to search wiki documents.';
    }
  }

  function formatDate(value: string): string {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return date.toLocaleString();
  }

  function formatTags(tags: string[]): string {
    return tags.length ? tags.join(', ') : 'none';
  }

  function sourceLabel(value: string): string {
    return value.replaceAll('_', ' ');
  }

  function documentPreview(document: WikiDocumentListEntry): string {
    return document.summary || document.preview || 'No preview.';
  }

  $effect(() => {
    if (activeTab !== 'wiki' || wikiLoadStarted) return;
    wikiLoadStarted = true;
    void loadDocuments();
  });
</script>

<div class="garden-page space-y-5 pb-8">
  {#snippet wikiActions()}
    <div class="flex w-full min-w-0 flex-wrap items-center justify-start gap-2 sm:w-auto sm:justify-end">
      <input
        type="search"
        bind:value={searchQuery}
        onkeydown={(event) => {
          if (event.key === 'Enter') void runSearch();
        }}
        class="min-w-[10rem] flex-1 rounded-xl border border-bark-300 bg-bark-50 px-3 py-1.5 text-sm text-shadow-900 outline-none transition-colors placeholder:text-shadow-400 focus:border-gold-400 sm:w-64 sm:flex-none"
        placeholder="Search wiki text"
        aria-label="Search wiki text"
      />
      <button
        type="button"
        onclick={runSearch}
        class="rounded-xl border border-bark-300 px-3 py-1.5 text-sm font-medium text-shadow-700 transition-colors hover:bg-bark-100"
      >
        Search
      </button>
      <button
        onclick={refreshDocuments}
        disabled={refreshing}
        class="rounded-xl border border-bark-300 px-3 py-1.5 text-sm font-medium text-shadow-700 transition-colors hover:bg-bark-100 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {refreshing ? 'Refreshing...' : 'Refresh'}
      </button>
    </div>
  {/snippet}

  <GardenPageHeader
    eyebrow="Mind & Memory"
    title="Knowledge & Work"
    description="Personal and shared-world wiki, active concerns, wishlist, and generated images."
    actions={activeTab === 'wiki' ? wikiActions : undefined}
  />

  <GardenTabBar
    tabs={knowledgeTabs}
    activeId={activeTab}
    onSelect={selectKnowledgeTab}
    label="Knowledge and work views"
  />

  {#if activeTab === 'concerns'}
    <LazyGardenPage
      loader={loadConcernsPage}
      componentProps={{ embedded: true }}
      loadingLabel="Loading concerns..."
      errorLabel="Failed to load concerns."
    />
  {:else if activeTab === 'wishlist'}
    <LazyGardenPage
      loader={loadWishlistPage}
      componentProps={{ embedded: true }}
      loadingLabel="Loading wishlist..."
      errorLabel="Failed to load wishlist."
    />
  {:else if activeTab === 'images'}
    <LazyGardenPage
      loader={loadImagesPage}
      componentProps={{ embedded: true }}
      loadingLabel="Loading generated images..."
      errorLabel="Failed to load generated images."
    />
  {:else}

  {#if errorMessage}
    <div class="garden-error card-garden border-l-4 border-l-wilt-400 p-4">
      <p class="text-sm font-medium text-wilt-700">{errorMessage}</p>
    </div>
  {/if}

  <WikiScopeTabs
    {activeScopeKey}
    personalCount={data?.documents.length ?? 0}
    {sharedScopes}
    onSelectPersonal={() => void selectScope('personal')}
    onSelectShared={(siteId) => void selectScope(siteId)}
  />

  {#if data}
    <CollapsibleSection title="Workspace" subtitle={data.boundary} count={documents.length}>
      <div class="garden-metric-grid md:grid-cols-2 xl:grid-cols-4">
        <div class="garden-metric">
          <p class="text-xs uppercase tracking-[0.16em] text-shadow-500">Boundary</p>
          <p class="mt-2 text-sm text-shadow-700">{data.boundary}</p>
        </div>
        <div class="garden-metric">
          <p class="text-xs uppercase tracking-[0.16em] text-shadow-500">Workspace</p>
          <p class="mt-2 truncate font-mono text-xs text-shadow-700">{data.roots.workspaceRoot}</p>
        </div>
        <div class="garden-metric">
          <p class="text-xs uppercase tracking-[0.16em] text-shadow-500">Wiki Root</p>
          <p class="mt-2 truncate font-mono text-xs text-shadow-700">{data.roots.wikiRoot}</p>
        </div>
        <div class="garden-metric">
          <p class="text-xs uppercase tracking-[0.16em] text-shadow-500">Documents</p>
          <p class="mt-2 text-sm font-semibold text-shadow-900">{documents.length}</p>
        </div>
      </div>
    </CollapsibleSection>
  {/if}

  {#if projects.length}
    <CollapsibleSection title="Personal projects" subtitle="Companion-owned, resumable work in the existing personal wiki" count={projects.length}>
      <CardGrid>
        {#each projects as project}
          <article class="rounded-xl border border-bark-200 bg-bark-50 px-4 py-3">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <p class="truncate text-sm font-semibold text-shadow-900">{project.title}</p>
                <code class="text-xs text-shadow-500">{project.ref}</code>
              </div>
              <span class="rounded-full border border-bark-200 px-2 py-0.5 text-xs text-shadow-600">{project.status}</span>
            </div>
            <p class="mt-3 text-xs uppercase tracking-[0.14em] text-shadow-500">Next intention</p>
            <p class="mt-1 text-sm text-shadow-700">{project.nextStep}</p>
            <p class="mt-3 text-xs text-shadow-500">
              {project.artifacts.length} artifact{project.artifacts.length === 1 ? '' : 's'} · resumed {project.resumeCount} time{project.resumeCount === 1 ? '' : 's'} · visibility {project.visibility}
            </p>
          </article>
        {/each}
      </CardGrid>
    </CollapsibleSection>
  {/if}

  {#if wardrobeLooks.length}
    <CollapsibleSection title="Wardrobe & style" subtitle="Read-only named looks with stable image-prompt references" count={wardrobeLooks.length}>
      <CardGrid>
        {#each wardrobeLooks as look}
          <article class="rounded-xl border border-bark-200 bg-bark-50 px-4 py-3">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <p class="truncate text-sm font-semibold text-shadow-900">{look.name}</p>
                <code class="text-xs text-shadow-500">{look.ref}</code>
              </div>
              <span class="rounded-full border border-bark-200 px-2 py-0.5 text-xs text-shadow-600">{look.visibility}</span>
            </div>
            <p class="mt-3 text-sm text-shadow-700">{look.promptFragment}</p>
            {#if look.supersededByRef}
              <p class="mt-2 text-xs text-wilt-700">Superseded by {look.supersededByRef}</p>
            {/if}
          </article>
        {/each}
      </CardGrid>
    </CollapsibleSection>
  {/if}

  {#if searchMatches.length}
    <section class="card-garden p-4">
      <div class="flex items-center justify-between gap-3">
        <h2 class="text-base font-serif font-semibold text-shadow-900">
          Search results
          <span class="ml-1 text-sm font-sans font-normal text-shadow-600">{searchMatches.length}</span>
        </h2>
        <button
          type="button"
          onclick={() => {
            searchMatches = [];
            searchQuery = '';
          }}
          class="text-sm font-medium text-shadow-600 transition-colors hover:text-shadow-900"
        >
          Clear
        </button>
      </div>
      <BoundedList maxHeight="14rem" label="Wiki search results" class="mt-3">
        <div class="space-y-2">
          {#each searchMatches as match}
            <button
              type="button"
              onclick={() => selectDocument(match.id)}
              class="block w-full rounded-xl border border-bark-200 bg-bark-50 px-4 py-2.5 text-left transition-colors hover:bg-bark-100"
            >
              <p class="text-sm font-medium text-shadow-900">{match.title}</p>
              <p class="mt-1 line-clamp-2 text-sm text-shadow-600">{match.preview}</p>
              <p class="mt-1 text-xs uppercase tracking-[0.14em] text-shadow-500">{sourceLabel(match.sourceClass)}</p>
            </button>
          {/each}
        </div>
      </BoundedList>
    </section>
  {/if}

  <div class="garden-split-view">
  <section class="garden-section space-y-3 p-4 sm:p-5">
    <h2 class="text-base font-serif font-semibold text-shadow-900">
      Documents
      <span class="ml-1 text-sm font-sans font-normal text-shadow-600">{documents.length}</span>
    </h2>

    {#if loading}
      <div class="garden-loading card-garden animate-pulse p-5">
        <div class="h-4 w-2/3 rounded bg-bark-200"></div>
        <div class="mt-3 h-3 w-full rounded bg-bark-100"></div>
        <div class="mt-2 h-3 w-5/6 rounded bg-bark-100"></div>
      </div>
    {:else if documents.length}
      <BoundedList maxHeight="21rem" label="Wiki documents">
        <CardGrid class="pb-1 pr-1">
          {#each documents as document}
            <button
              type="button"
              onclick={() => selectDocument(document.id)}
              class="flex flex-col rounded-xl border px-4 py-3 text-left transition-colors {selectedId === document.id ? 'border-gold-300 bg-gold-50' : 'border-bark-200 bg-bark-50 hover:bg-bark-50'}"
            >
              <div class="flex items-start justify-between gap-2">
                <p class="min-w-0 truncate text-sm font-semibold text-shadow-900">{document.title}</p>
                <span class="flex shrink-0 items-center gap-1.5">
                  <span class="rounded-full border px-2 py-0.5 text-xs font-medium {activeScopeKey === 'personal' ? 'border-bark-200 bg-bark-50 text-shadow-600' : 'border-moss-300 bg-moss-50 text-moss-800'}">
                    {activeScopeKey === 'personal' ? 'Personal' : 'World'}
                  </span>
                  <span class="rounded-full border border-bark-200 bg-bark-50 px-2 py-0.5 text-xs font-medium text-shadow-600">
                    v{document.version}
                  </span>
                </span>
              </div>
              <p class="mt-1 line-clamp-2 text-sm text-shadow-600">{documentPreview(document)}</p>
              <p class="mt-2 text-xs uppercase tracking-[0.14em] text-shadow-500">
                {sourceLabel(document.sourceClass)} | {document.sensitivity} | {formatDate(document.updatedAt)}
              </p>
            </button>
          {/each}
        </CardGrid>
      </BoundedList>
    {:else}
      <div class="garden-empty card-garden p-6">
        <p class="text-sm text-shadow-600">No wiki documents found.</p>
      </div>
    {/if}
  </section>

  <section class="garden-section card-garden min-w-0 p-5">
    {#if selected}
      <div class="flex flex-wrap items-start justify-between gap-4">
        <div class="min-w-0">
          <p class="text-xs uppercase tracking-[0.16em] text-shadow-500">{sourceLabel(selected.sourceClass)}</p>
          <h2 class="mt-1 text-xl font-serif font-semibold text-shadow-900">{selected.title}</h2>
          <p class="mt-1 truncate font-mono text-xs text-shadow-500">{selected.bodyPath}</p>
        </div>
        {#if loadingDocumentId === selected.id}
          <span class="text-sm text-shadow-500">Loading...</span>
        {/if}
      </div>

      <dl class="mt-4 grid gap-3 text-sm sm:grid-cols-2 xl:grid-cols-4">
        <div>
          <dt class="text-xs uppercase tracking-[0.14em] text-shadow-500">Sensitivity</dt>
          <dd class="mt-1 font-medium text-shadow-800">{selected.sensitivity}</dd>
        </div>
        <div>
          <dt class="text-xs uppercase tracking-[0.14em] text-shadow-500">Tags</dt>
          <dd class="mt-1 text-shadow-800">{formatTags(selected.tags)}</dd>
        </div>
        <div>
          <dt class="text-xs uppercase tracking-[0.14em] text-shadow-500">Updated</dt>
          <dd class="mt-1 text-shadow-800">{formatDate(selected.updatedAt)}</dd>
        </div>
        <div>
          <dt class="text-xs uppercase tracking-[0.14em] text-shadow-500">Revision</dt>
          <dd class="mt-1 text-shadow-800">v{selected.version}</dd>
        </div>
      </dl>

      {#if selected.provenanceRefs.length}
        <div class="mt-4">
          <p class="text-xs uppercase tracking-[0.14em] text-shadow-500">Provenance</p>
          <div class="mt-2 flex flex-wrap gap-2">
            {#each selected.provenanceRefs as ref}
              <code class="rounded-lg border border-bark-200 bg-bark-50 px-2 py-1 text-xs text-shadow-700">{ref}</code>
            {/each}
          </div>
        </div>
      {/if}

      <pre class="mt-4 max-h-[36rem] overflow-auto whitespace-pre-wrap rounded-xl border border-bark-200 bg-bark-50 p-4 text-sm leading-relaxed text-shadow-800">{selected.body}</pre>
    {:else}
      <div class="garden-empty p-5"><p class="text-sm text-shadow-600">Select a wiki document.</p></div>
    {/if}
  </section>
  </div>
  {/if}
</div>
