import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { describe, expect, it } from 'vitest';
import GardenPageHeader from './GardenPageHeader.svelte';

function readAdminUiFile(relativeFromThisTest: string): string {
  return readFileSync(
    fileURLToPath(new URL(relativeFromThisTest, import.meta.url)),
    'utf8',
  );
}

describe('GardenPageHeader responsive layout', () => {
  it('stacks full-width title above left-aligned actions on mobile and protects title width on sm+', () => {
    const actions = createRawSnippet(() => ({
      render: () => '<button type="button">Refresh</button>',
    }));

    const body = render(GardenPageHeader, {
      props: {
        eyebrow: 'Mind & Memory',
        title: 'Knowledge & Work',
        description: 'Personal and shared-world wiki, active concerns, wishlist, and generated images.',
        actions,
      },
    }).body;

    expect(body).toContain('flex-col');
    expect(body).toContain('sm:flex-row');
    expect(body).toContain('sm:flex-wrap');
    expect(body).toContain('w-full min-w-0 sm:min-w-[16rem] sm:flex-1');
    expect(body).toContain('flex w-full min-w-0 flex-wrap items-center justify-start gap-2 sm:w-auto sm:justify-end');
    expect(body).toContain('Refresh');
  });

  it('hides the search-only actions container below lg so mobile headers avoid phantom gaps', () => {
    const body = render(GardenPageHeader, {
      props: {
        title: 'Overview',
        description: 'Summary status.',
      },
    }).body;

    expect(body).toContain('hidden lg:flex w-full min-w-0 flex-wrap items-center justify-start gap-2 sm:w-auto sm:justify-end');
  });

  it('omits the actions container entirely when both showSearch and actions are absent', () => {
    const body = render(GardenPageHeader, {
      props: {
        title: 'Overview',
        showSearch: false,
      },
    }).body;

    expect(body).not.toContain('data-command-palette-trigger');
    expect(body).not.toContain('sm:justify-end');
  });

  it('scopes .garden-page-header--sticky to desktop viewports (>= 1024px) in app.css', () => {
    const css = readAdminUiFile('../../../app.css');
    const desktopMediaIndex = css.indexOf('@media (min-width: 1024px)');
    expect(desktopMediaIndex).toBeGreaterThan(-1);

    const beforeDesktop = css.slice(0, desktopMediaIndex);
    const fromDesktop = css.slice(desktopMediaIndex);

    expect(beforeDesktop).not.toContain('.garden-page-header--sticky');
    expect(fromDesktop).toMatch(/\.garden-page-header--sticky\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;/u);
  });

  it('keeps wiki header actions left-aligned on mobile and right-aligned on sm+', () => {
    const wikiPage = readAdminUiFile('../../../routes/wiki/+page.svelte');
    expect(wikiPage).toContain('justify-start gap-2 sm:w-auto sm:justify-end');
    expect(wikiPage).toContain("actions={activeTab === 'wiki' ? wikiActions : undefined}");
  });
});
