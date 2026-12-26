<script lang="ts">
  import { onMount } from 'svelte';
  import { listGeneratedImages, updateGeneratedImage } from '$lib/api/endpoints/images';
  import type {
    GeneratedImagesFilter,
    GeneratedImagesResponse,
    GeneratedImageView,
  } from '$lib/api/endpoints/images';
  import {
    resolveGeneratedImageDataHref,
    resolveGeneratedImageLinks,
    resolveGeneratedImageReferenceHref,
  } from './generated-image-links';
  import { appendGeneratedImages } from './generated-image-pages';
  import GardenPageHeader from '$lib/components/garden/GardenPageHeader.svelte';

  let { embedded = false }: { embedded?: boolean } = $props();

  let data = $state<GeneratedImagesResponse | null>(null);
  let loading = $state(true);
  let refreshing = $state(false);
  let loadingMore = $state(false);
  let error = $state('');
  let filterTags = $state('');
  let filterSearch = $state('');
  let favoriteOnly = $state(false);
  let meaningfulOnly = $state(false);
  let milestoneOnly = $state(false);
  let tagDrafts = $state<Record<string, string>>({});
  let momentDrafts = $state<Record<string, string>>({});
  let narrativeDrafts = $state<Record<string, string>>({});
  let emotionalDrafts = $state<Record<string, string>>({});
  let milestoneLabelDrafts = $state<Record<string, string>>({});
  let expandedPrompts = $state<Record<string, boolean>>({});
  let savingIds = $state<Set<string>>(new Set());

  function togglePromptExpanded(id: string): void {
    expandedPrompts = { ...expandedPrompts, [id]: !expandedPrompts[id] };
  }

  let images = $derived(data?.images ?? []);
  let total = $derived(data?.total ?? images.length);
  // The filter of the list on screen, and a new object for every fresh list.
  let shownFilter: GeneratedImagesFilter = {};

  function splitTags(value: string): string[] {
    return value
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean);
  }

  function applyDrafts(nextImages: GeneratedImageView[]): void {
    const nextTagDrafts = { ...tagDrafts };
    const nextMomentDrafts = { ...momentDrafts };
    const nextNarrativeDrafts = { ...narrativeDrafts };
    const nextEmotionalDrafts = { ...emotionalDrafts };
    const nextMilestoneLabelDrafts = { ...milestoneLabelDrafts };
    for (const image of nextImages) {
      if (nextTagDrafts[image.id] === undefined) nextTagDrafts[image.id] = image.tags.join(', ');
      if (nextMomentDrafts[image.id] === undefined) nextMomentDrafts[image.id] = image.meaningfulMoment?.note ?? '';
      if (nextNarrativeDrafts[image.id] === undefined) nextNarrativeDrafts[image.id] = image.autobiography?.narrative ?? '';
      if (nextEmotionalDrafts[image.id] === undefined) nextEmotionalDrafts[image.id] = image.autobiography?.emotionalContext ?? '';
      if (nextMilestoneLabelDrafts[image.id] === undefined) nextMilestoneLabelDrafts[image.id] = image.autobiography?.milestone?.label ?? '';
    }
    tagDrafts = nextTagDrafts;
    momentDrafts = nextMomentDrafts;
    narrativeDrafts = nextNarrativeDrafts;
    emotionalDrafts = nextEmotionalDrafts;
    milestoneLabelDrafts = nextMilestoneLabelDrafts;
  }

  async function loadImages() {
    error = '';
    const filter: GeneratedImagesFilter = {
      tags: splitTags(filterTags),
      favorite: favoriteOnly ? true : undefined,
      meaningful: meaningfulOnly ? true : undefined,
      milestone: milestoneOnly ? true : undefined,
      q: filterSearch,
    };
    try {
      const response = await listGeneratedImages(filter);
      shownFilter = filter;
      data = response;
      applyDrafts(response.images);
    } catch (e) {
      error = e instanceof Error ? e.message : 'Failed to load generated images';
    } finally {
      loading = false;
      refreshing = false;
    }
  }

  async function loadMoreImages() {
    const filter = shownFilter;
    error = '';
    loadingMore = true;
    try {
      const response = await listGeneratedImages({ ...filter, cursor: data?.nextCursor });
      if (!data || filter !== shownFilter) return;
      data = { ...response, images: appendGeneratedImages(data.images, response.images) };
      applyDrafts(response.images);
    } catch (e) {
      error = e instanceof Error ? e.message : 'Failed to load more images';
    } finally {
      loadingMore = false;
    }
  }

  async function refreshImages() {
    refreshing = true;
    await loadImages();
  }

  function setSaving(id: string, saving: boolean): void {
    const next = new Set(savingIds);
    if (saving) next.add(id);
    else next.delete(id);
    savingIds = next;
  }

  function updateLocalImage(image: GeneratedImageView): void {
    if (data) {
      data = {
        ...data,
        images: data.images.map((candidate) => candidate.id === image.id ? image : candidate),
      };
    }
    tagDrafts = { ...tagDrafts, [image.id]: image.tags.join(', ') };
    momentDrafts = { ...momentDrafts, [image.id]: image.meaningfulMoment?.note ?? '' };
    narrativeDrafts = { ...narrativeDrafts, [image.id]: image.autobiography?.narrative ?? '' };
    emotionalDrafts = { ...emotionalDrafts, [image.id]: image.autobiography?.emotionalContext ?? '' };
    milestoneLabelDrafts = { ...milestoneLabelDrafts, [image.id]: image.autobiography?.milestone?.label ?? '' };
  }

  async function saveImageUpdate(
    image: GeneratedImageView,
    input: Parameters<typeof updateGeneratedImage>[1],
  ): Promise<void> {
    setSaving(image.id, true);
    error = '';
    try {
      const response = await updateGeneratedImage(image.id, input);
      updateLocalImage(response.image);
    } catch (e) {
      error = e instanceof Error ? e.message : 'Failed to update generated image';
    } finally {
      setSaving(image.id, false);
    }
  }

  async function toggleFavorite(image: GeneratedImageView): Promise<void> {
    await saveImageUpdate(image, { favorite: !image.favorite });
  }

  async function saveTags(image: GeneratedImageView): Promise<void> {
    await saveImageUpdate(image, { tags: splitTags(tagDrafts[image.id] ?? '') });
  }

  async function saveMeaningfulMoment(image: GeneratedImageView): Promise<void> {
    await saveImageUpdate(image, {
      meaningfulMoment: {
        marked: true,
        note: momentDrafts[image.id] ?? '',
      },
      ...(image.conversation ? { conversation: image.conversation } : {}),
    });
  }

  async function clearMeaningfulMoment(image: GeneratedImageView): Promise<void> {
    await saveImageUpdate(image, { meaningfulMoment: { marked: false } });
  }

  // A companion-authored narrative is authorship-protected (charter 8.2). The operator must
  // explicitly confirm before overwriting or clearing it; only then is the override flag sent.
  function confirmCompanionOverride(image: GeneratedImageView, action: string): boolean {
    if (image.autobiography?.author !== 'companion') return true;
    return window.confirm(
      `This visual autobiography was authored by the companion. ${action} it as the operator? This overrides authorship protection.`,
    );
  }

  async function saveAutobiography(image: GeneratedImageView): Promise<void> {
    const narrative = (narrativeDrafts[image.id] ?? '').trim();
    if (!narrative) {
      error = 'Autobiography narrative is required';
      return;
    }
    const companionAuthored = image.autobiography?.author === 'companion';
    if (companionAuthored && !confirmCompanionOverride(image, 'Overwrite')) return;
    await saveImageUpdate(image, {
      autobiography: {
        narrative,
        emotionalContext: (emotionalDrafts[image.id] ?? '').trim(),
        milestone: image.autobiography?.milestone
          ? { marked: true, label: (milestoneLabelDrafts[image.id] ?? '').trim() }
          : undefined,
        ...(companionAuthored ? { allowOverwriteCompanionAuthored: true } : {}),
      },
    });
  }

  async function toggleAutobiographyMilestone(image: GeneratedImageView): Promise<void> {
    const narrative = (narrativeDrafts[image.id] ?? image.autobiography?.narrative ?? '').trim();
    if (!narrative) {
      error = 'Add an autobiography narrative before marking a milestone';
      return;
    }
    const companionAuthored = image.autobiography?.author === 'companion';
    if (companionAuthored && !confirmCompanionOverride(image, 'Modify')) return;
    await saveImageUpdate(image, {
      autobiography: {
        narrative,
        emotionalContext: (emotionalDrafts[image.id] ?? '').trim(),
        milestone: { marked: !image.autobiography?.milestone, label: (milestoneLabelDrafts[image.id] ?? '').trim() },
        ...(companionAuthored ? { allowOverwriteCompanionAuthored: true } : {}),
      },
    });
  }

  async function clearAutobiography(image: GeneratedImageView): Promise<void> {
    const companionAuthored = image.autobiography?.author === 'companion';
    if (companionAuthored && !confirmCompanionOverride(image, 'Clear')) return;
    await saveImageUpdate(image, {
      autobiography: {
        clear: true,
        ...(companionAuthored ? { allowOverwriteCompanionAuthored: true } : {}),
      },
    });
  }

  function updateNarrativeDraft(id: string, value: string): void {
    narrativeDrafts = { ...narrativeDrafts, [id]: value };
  }

  function updateEmotionalDraft(id: string, value: string): void {
    emotionalDrafts = { ...emotionalDrafts, [id]: value };
  }

  function updateMilestoneLabelDraft(id: string, value: string): void {
    milestoneLabelDrafts = { ...milestoneLabelDrafts, [id]: value };
  }

  function updateTagDraft(id: string, value: string): void {
    tagDrafts = { ...tagDrafts, [id]: value };
  }

  function updateMomentDraft(id: string, value: string): void {
    momentDrafts = { ...momentDrafts, [id]: value };
  }

  function formatDate(value: string): string {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return date.toLocaleString();
  }

  function formatBytes(value: number): string {
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  }

  function imageLabel(image: GeneratedImageView): string {
    return image.sourceToolName || image.mode || image.provider || 'image';
  }

  function embodimentLabel(verdict: 'same_me' | 'drifted' | 'different_person'): string {
    if (verdict === 'same_me') return 'Same me';
    if (verdict === 'drifted') return 'Drifted';
    return 'Different person';
  }

  function embodimentClass(verdict: 'same_me' | 'drifted' | 'different_person'): string {
    if (verdict === 'same_me') return 'border-moss-300 bg-moss-50 text-moss-800';
    if (verdict === 'drifted') return 'border-gold-300 bg-gold-50 text-gold-800';
    return 'border-wilt-400 bg-wilt-50 text-wilt-700';
  }

  function isSaving(image: GeneratedImageView): boolean {
    return savingIds.has(image.id);
  }

  onMount(() => {
    void loadImages();
  });
</script>

{#snippet imageActions()}
  <button
    onclick={refreshImages}
    disabled={refreshing}
    class="rounded-xl border border-bark-300 px-3 py-2 text-sm font-medium text-shadow-700 transition-colors hover:bg-bark-100 disabled:cursor-not-allowed disabled:opacity-50"
  >
    {refreshing ? 'Refreshing...' : 'Refresh'}
  </button>
{/snippet}

<div class="garden-page space-y-5 pb-8">
  {#if !embedded}
    <GardenPageHeader
      eyebrow="The Gallery"
      title="Generated Images"
      description={`${total} image${total === 1 ? '' : 's'} · curate favorites, moments, tags, and narrative context.`}
      actions={imageActions}
    />
  {:else}
    <div class="flex flex-wrap items-center justify-between gap-3">
      <p class="text-sm text-shadow-600">
        {total} image{total === 1 ? '' : 's'} · curate favorites, moments, tags, and narrative context.
      </p>
      {@render imageActions()}
    </div>
  {/if}

  <div class="garden-toolbar grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
    <label class="block text-sm font-medium text-shadow-700">
      Search
      <input
        class="mt-1 w-full rounded-lg border border-bark-300 bg-bark-50 px-3 py-2 text-sm text-shadow-900"
        value={filterSearch}
        oninput={(event) => filterSearch = (event.currentTarget as HTMLInputElement).value}
      />
    </label>
    <label class="block text-sm font-medium text-shadow-700">
      Tags
      <input
        class="mt-1 w-full rounded-lg border border-bark-300 bg-bark-50 px-3 py-2 text-sm text-shadow-900"
        value={filterTags}
        oninput={(event) => filterTags = (event.currentTarget as HTMLInputElement).value}
      />
    </label>
    <div class="flex flex-wrap items-end gap-3">
      <label class="flex h-10 items-center gap-2 rounded-lg border border-bark-300 px-3 text-sm font-medium text-shadow-700">
        <input type="checkbox" bind:checked={favoriteOnly} class="size-4 accent-moss-600" />
        Favorites
      </label>
      <label class="flex h-10 items-center gap-2 rounded-lg border border-bark-300 px-3 text-sm font-medium text-shadow-700">
        <input type="checkbox" bind:checked={meaningfulOnly} class="size-4 accent-moss-600" />
        Meaningful
      </label>
      <label class="flex h-10 items-center gap-2 rounded-lg border border-bark-300 px-3 text-sm font-medium text-shadow-700">
        <input type="checkbox" bind:checked={milestoneOnly} class="size-4 accent-moss-600" />
        Milestones
      </label>
      <button
        onclick={() => void loadImages()}
        class="h-10 rounded-lg border border-gold-300 bg-gold-50 px-3 text-sm font-medium text-gold-800 transition-colors hover:bg-gold-100"
      >
        Apply
      </button>
    </div>
  </div>

  {#if error}
    <div class="garden-error card-garden border-l-4 border-l-wilt-400 p-4">
      <p class="text-sm font-medium text-wilt-700">{error}</p>
    </div>
  {/if}

  {#if loading}
    <div class="garden-loading grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {#each Array(6) as _}
        <div class="garden-section card-garden overflow-hidden animate-pulse">
          <div class="aspect-[4/3] bg-bark-200"></div>
          <div class="space-y-2 p-4">
            <div class="h-4 w-2/3 rounded bg-bark-200"></div>
            <div class="h-3 w-1/2 rounded bg-bark-200"></div>
          </div>
        </div>
      {/each}
    </div>
  {:else if images.length === 0}
    <div class="garden-empty card-garden p-8 text-center">
      <p class="text-sm text-shadow-600">No generated images found.</p>
    </div>
  {:else}
    <div class="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {#each images as image (image.id)}
        {@const imageLinks = resolveGeneratedImageLinks(image)}
        <article class="garden-section card-garden overflow-hidden">
          {#if imageLinks.blobHref}
            <a href={imageLinks.blobHref} target="_blank" rel="noreferrer" class="block bg-bark-100">
              <img
                src={imageLinks.blobHref}
                alt={image.prompt || image.fileName}
                class="aspect-[4/3] w-full object-contain"
                loading="lazy"
              />
            </a>
          {:else}
            <div
              class="flex aspect-[4/3] items-center justify-center bg-bark-100 px-4 text-center text-sm text-shadow-500"
              role="img"
              aria-label={image.prompt || image.fileName}
            >
              Image unavailable
            </div>
          {/if}
          <div class="space-y-3 p-4">
            <div class="flex items-start justify-between gap-3">
              <div class="min-w-0">
                <p class="truncate text-sm font-semibold text-shadow-900">{image.fileName}</p>
                <p class="mt-0.5 text-xs text-shadow-500">{formatDate(image.createdAt)}</p>
              </div>
              <span class="shrink-0 rounded-full border border-gold-300 bg-gold-50 px-2 py-0.5 text-xs font-medium text-gold-700">
                {imageLabel(image)}
              </span>
            </div>

            <div class="flex flex-wrap gap-2">
              <button
                type="button"
                aria-pressed={image.favorite}
                onclick={() => void toggleFavorite(image)}
                disabled={isSaving(image)}
                class="rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 {image.favorite ? 'border-moss-300 bg-moss-50 text-moss-800' : 'border-bark-300 text-shadow-700 hover:bg-bark-100'}"
              >
                {image.favorite ? 'Favorited' : 'Favorite'}
              </button>
              <button
                type="button"
                aria-pressed={Boolean(image.meaningfulMoment)}
                onclick={() => image.meaningfulMoment ? void clearMeaningfulMoment(image) : void saveMeaningfulMoment(image)}
                disabled={isSaving(image)}
                class="rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 {image.meaningfulMoment ? 'border-gold-300 bg-gold-50 text-gold-800' : 'border-bark-300 text-shadow-700 hover:bg-bark-100'}"
              >
                {image.meaningfulMoment ? 'Meaningful' : 'Mark meaningful'}
              </button>
            </div>

            {#if image.prompt}
              <div>
                <p
                  class="text-sm leading-relaxed text-shadow-700"
                  class:line-clamp-3={!expandedPrompts[image.id]}
                >{image.prompt}</p>
                <button
                  type="button"
                  aria-expanded={Boolean(expandedPrompts[image.id])}
                  onclick={() => togglePromptExpanded(image.id)}
                  class="mt-0.5 text-xs font-medium text-gold-700 hover:text-gold-800 hover:underline"
                >
                  {expandedPrompts[image.id] ? 'Show less' : 'Show full prompt'}
                </button>
              </div>
            {/if}

            {#if image.tags.length > 0}
              <div class="flex flex-wrap gap-1.5">
                {#each image.tags as tag}
                  <span class="rounded-full bg-bark-100 px-2 py-0.5 text-xs font-medium text-shadow-700">{tag}</span>
                {/each}
              </div>
            {/if}

            {#if image.embodiment}
              <div class="rounded-lg border px-2.5 py-1.5 text-xs {embodimentClass(image.embodiment.verdict)}">
                <p class="font-semibold">Identity continuity: {embodimentLabel(image.embodiment.verdict)}</p>
                {#if image.embodiment.framing}
                  <p class="mt-0.5">{image.embodiment.framing}</p>
                {/if}
                {#if image.embodiment.note}
                  <p class="mt-0.5 opacity-80">{image.embodiment.note}</p>
                {/if}
              </div>
            {/if}

            {#if image.autobiography}
              <div class="rounded-lg border border-moss-300 bg-moss-50 px-2.5 py-2 text-xs text-moss-900">
                <div class="flex items-center justify-between gap-2">
                  <p class="font-semibold">Visual autobiography</p>
                  <span class="rounded-full bg-moss-100 px-2 py-0.5 text-[0.65rem] font-medium uppercase tracking-wide">
                    {image.autobiography.author === 'companion' ? 'Companion-authored' : 'Operator'}
                  </span>
                </div>
                <p class="mt-1 whitespace-pre-line leading-relaxed">{image.autobiography.narrative}</p>
                {#if image.autobiography.emotionalContext}
                  <p class="mt-1 italic opacity-80">{image.autobiography.emotionalContext}</p>
                {/if}
                {#if image.autobiography.milestone}
                  <p class="mt-1 font-medium text-gold-800">
                    Milestone{image.autobiography.milestone.label ? `: ${image.autobiography.milestone.label}` : ''}
                  </p>
                {/if}
              </div>
            {/if}

            <details class="rounded-lg border border-bark-300 px-2.5 py-2">
              <summary class="cursor-pointer text-xs font-medium text-shadow-600">
                {image.autobiography ? 'Edit autobiography' : 'Add autobiography'}
              </summary>
              <div class="mt-2 space-y-2">
                <textarea
                  rows="3"
                  placeholder="What this render means (narrative)"
                  class="w-full resize-y rounded-lg border border-bark-300 bg-bark-50 px-2.5 py-1.5 text-sm text-shadow-900"
                  value={narrativeDrafts[image.id] ?? ''}
                  oninput={(event) => updateNarrativeDraft(image.id, (event.currentTarget as HTMLTextAreaElement).value)}
                ></textarea>
                <textarea
                  rows="2"
                  placeholder="Emotional context (optional)"
                  class="w-full resize-y rounded-lg border border-bark-300 bg-bark-50 px-2.5 py-1.5 text-sm text-shadow-900"
                  value={emotionalDrafts[image.id] ?? ''}
                  oninput={(event) => updateEmotionalDraft(image.id, (event.currentTarget as HTMLTextAreaElement).value)}
                ></textarea>
                <input
                  placeholder="Milestone label (optional)"
                  class="w-full rounded-lg border border-bark-300 bg-bark-50 px-2.5 py-1.5 text-sm text-shadow-900"
                  value={milestoneLabelDrafts[image.id] ?? ''}
                  oninput={(event) => updateMilestoneLabelDraft(image.id, (event.currentTarget as HTMLInputElement).value)}
                />
                <div class="flex flex-wrap justify-end gap-2">
                  <button
                    type="button"
                    onclick={() => void toggleAutobiographyMilestone(image)}
                    disabled={isSaving(image)}
                    class="rounded-lg border border-gold-300 px-2.5 py-1 text-xs font-medium text-gold-800 transition-colors hover:bg-gold-100 disabled:opacity-50"
                  >
                    {image.autobiography?.milestone ? 'Unmark milestone' : 'Mark milestone'}
                  </button>
                  {#if image.autobiography}
                    <button
                      type="button"
                      onclick={() => void clearAutobiography(image)}
                      disabled={isSaving(image)}
                      class="rounded-lg border border-bark-300 px-2.5 py-1 text-xs font-medium text-shadow-700 transition-colors hover:bg-bark-100 disabled:opacity-50"
                    >
                      Clear
                    </button>
                  {/if}
                  <button
                    type="button"
                    onclick={() => void saveAutobiography(image)}
                    disabled={isSaving(image)}
                    class="rounded-lg border border-moss-300 bg-moss-50 px-2.5 py-1 text-xs font-medium text-moss-800 transition-colors hover:bg-moss-100 disabled:opacity-50"
                  >
                    Save
                  </button>
                </div>
              </div>
            </details>

            <div class="space-y-2 border-t border-bark-300 pt-3">
              <label class="block text-xs font-medium text-shadow-600" for="tags-{image.id}">Tags</label>
              <div class="flex gap-2">
                <input
                  id="tags-{image.id}"
                  class="min-w-0 flex-1 rounded-lg border border-bark-300 bg-bark-50 px-2.5 py-1.5 text-sm text-shadow-900"
                  value={tagDrafts[image.id] ?? ''}
                  oninput={(event) => updateTagDraft(image.id, (event.currentTarget as HTMLInputElement).value)}
                />
                <button
                  type="button"
                  onclick={() => void saveTags(image)}
                  disabled={isSaving(image)}
                  class="rounded-lg border border-bark-300 px-2.5 py-1 text-xs font-medium text-shadow-700 transition-colors hover:bg-bark-100 disabled:opacity-50"
                >
                  Save
                </button>
              </div>
            </div>

            <div class="space-y-2">
              <label class="block text-xs font-medium text-shadow-600" for="moment-{image.id}">Moment</label>
              <textarea
                id="moment-{image.id}"
                rows="2"
                class="w-full resize-y rounded-lg border border-bark-300 bg-bark-50 px-2.5 py-1.5 text-sm text-shadow-900"
                value={momentDrafts[image.id] ?? ''}
                oninput={(event) => updateMomentDraft(image.id, (event.currentTarget as HTMLTextAreaElement).value)}
              ></textarea>
              <div class="flex justify-end gap-2">
                {#if image.meaningfulMoment}
                  <button
                    type="button"
                    onclick={() => void clearMeaningfulMoment(image)}
                    disabled={isSaving(image)}
                    class="rounded-lg border border-bark-300 px-2.5 py-1 text-xs font-medium text-shadow-700 transition-colors hover:bg-bark-100 disabled:opacity-50"
                  >
                    Clear
                  </button>
                {/if}
                <button
                  type="button"
                  onclick={() => void saveMeaningfulMoment(image)}
                  disabled={isSaving(image)}
                  class="rounded-lg border border-gold-300 bg-gold-50 px-2.5 py-1 text-xs font-medium text-gold-800 transition-colors hover:bg-gold-100 disabled:opacity-50"
                >
                  Save
                </button>
              </div>
            </div>

            <dl class="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
              <dt class="text-shadow-500">Root</dt>
              <dd class="text-right font-medium text-shadow-700">{image.rootKind}</dd>
              <dt class="text-shadow-500">Size</dt>
              <dd class="text-right font-medium text-shadow-700">{formatBytes(image.sizeBytes)}</dd>
              {#if image.model}
                <dt class="text-shadow-500">Model</dt>
                <dd class="truncate text-right font-medium text-shadow-700">{image.model}</dd>
              {/if}
              {#if image.requestId}
                <dt class="text-shadow-500">Request</dt>
                <dd class="truncate text-right font-mono text-shadow-700">{image.requestId}</dd>
              {/if}
              {#if image.conversation?.turnId}
                <dt class="text-shadow-500">Turn</dt>
                <dd class="truncate text-right font-mono text-shadow-700">{image.conversation.turnId}</dd>
              {/if}
              {#if image.conversation?.channelId}
                <dt class="text-shadow-500">Channel</dt>
                <dd class="truncate text-right font-mono text-shadow-700">{image.conversation.channelId}</dd>
              {/if}
            </dl>

            {#if image.companionNoteRefs.length > 0}
              <div class="flex flex-wrap gap-1.5 border-t border-bark-300 pt-3">
                {#each image.companionNoteRefs as ref}
                  {@const refHref = ref.url ? resolveGeneratedImageDataHref(ref.url) : null}
                  {#if refHref}
                    <a href={refHref} class="rounded-full bg-moss-50 px-2 py-0.5 text-xs font-medium text-moss-800 hover:bg-moss-100">{ref.label || ref.id}</a>
                  {:else}
                    <span class="rounded-full bg-moss-50 px-2 py-0.5 text-xs font-medium text-moss-800">{ref.label || ref.id}</span>
                  {/if}
                {/each}
              </div>
            {/if}

            <div class="flex items-center justify-between gap-2 border-t border-bark-300 pt-3">
              <span class="truncate text-xs font-mono text-shadow-500">{image.relativePath}</span>
              <div class="flex shrink-0 gap-2">
                {#if imageLinks.sourceHref}
                  <a
                    href={imageLinks.sourceHref}
                    target="_blank"
                    rel="noreferrer"
                    class="rounded-lg border border-bark-300 px-2.5 py-1 text-xs font-medium text-shadow-700 transition-colors hover:bg-bark-100"
                  >
                    Source
                  </a>
                {/if}
                {#if imageLinks.blobHref}
                  <a
                    href={imageLinks.blobHref}
                    target="_blank"
                    rel="noreferrer"
                    class="rounded-lg border border-bark-300 px-2.5 py-1 text-xs font-medium text-shadow-700 transition-colors hover:bg-bark-100"
                  >
                    Open
                  </a>
                {/if}
              </div>
            </div>
          </div>
        </article>
      {/each}
    </div>
    {#if data?.nextCursor}
      <div class="flex justify-center">
        <button
          onclick={() => void loadMoreImages()}
          disabled={loadingMore}
          class="rounded-xl border border-bark-300 px-3 py-2 text-sm font-medium text-shadow-700 transition-colors hover:bg-bark-100 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {loadingMore ? 'Loading...' : `Show more (${images.length} of ${total})`}
        </button>
      </div>
    {/if}
  {/if}
</div>
