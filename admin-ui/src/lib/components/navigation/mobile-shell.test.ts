import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function readAdminUiFile(relativeFromThisTest: string): string {
  return readFileSync(
    fileURLToPath(new URL(relativeFromThisTest, import.meta.url)),
    'utf8',
  );
}

describe('Garden mobile navigation top bar', () => {
  it('replaces floating bottom-left Menu pills with a sticky lg:hidden top bar in both Fleet and Companion shells', () => {
    const layout = readAdminUiFile('../../../routes/+layout.svelte');

    expect(layout).not.toContain('fixed bottom-4 left-4');
    expect(layout.match(/class="garden-mobile-topbar lg:hidden"/gu)).toHaveLength(2);

    // Preserves accessible navigation triggers and visible Menu labels in both shells.
    expect(layout).toContain('aria-label="Open cluster navigation"');
    expect(layout).toContain('aria-label="Open operator navigation"');
    expect(layout.match(/\bMenu\b/gu)?.length).toBeGreaterThanOrEqual(2);
    expect(layout).toContain('Cluster overview');
    expect(layout).toContain('{companionName}');
    expect(layout).toContain('aria-label="Search Garden destinations"');
  });

  it('defines .garden-mobile-topbar as sticky with safe-area-inset-top below navigation drawers', () => {
    const css = readAdminUiFile('../../../app.css');
    expect(css).toMatch(
      /\.garden-mobile-topbar\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;[^}]*z-index:\s*30;[^}]*env\(safe-area-inset-top,\s*0px\)/u,
    );
  });
});
