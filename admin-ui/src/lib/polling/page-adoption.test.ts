import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function routeSource(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), 'src/routes', relativePath), 'utf8');
}

describe('visibility-aware page adoption', () => {
  it.each([
    'confirmations/+page.svelte',
    'contact-approvals/+page.svelte',
    'graph-proposals/+page.svelte',
    'cognitive-security/approvals/+page.svelte',
  ])('%s uses the shared Garden queue refresh controller', (relativePath) => {
    const source = routeSource(relativePath);
    expect(source).toContain("from '$lib/polling/garden-queue-refresh'");
    expect(source).not.toContain('setInterval(');
  });

  it.each([
    ['confirmations/+page.svelte', 'loadConfirmationsLocalFirst'],
    ['contact-approvals/+page.svelte', 'loadContactApprovalsLocalFirst'],
    ['graph-proposals/+page.svelte', 'loadGraphProposalsLocalFirst'],
    ['cognitive-security/approvals/+page.svelte', 'loadIntakeQuarantineLocalFirst'],
  ])('%s renders its persisted queue snapshot before revalidation', (relativePath, loaderName) => {
    const source = routeSource(relativePath);
    expect(source).toContain(loaderName);
    expect(source).toContain("source === 'cache'");
  });

  it.each([
    'cognitive-security/drift/+page.svelte',
    'scheduler/+page.svelte',
    'chat/+page.svelte',
    'subsystem-health/+page.svelte',
    'escalations/+page.svelte',
    '+page.svelte',
    'autonomy/LazyPageContent.svelte',
    '../lib/components/accounting/AccountingCockpit.svelte',
  ])('%s uses visibility-aware network polling', (relativePath) => {
    const source = routeSource(relativePath);
    expect(source).toContain("from '$lib/polling/visibility-aware-poller'");
    expect(source).not.toContain('setInterval(');
  });

  it('leaves plain timers to the poller and to clocks that ask nobody', () => {
    const plainTimers = globSync('src/**/*.{svelte,ts}', { exclude: ['src/**/*.test.ts'] })
      .filter(path => readFileSync(path, 'utf8').includes('setInterval('));
    expect(plainTimers.sort()).toEqual([
      'src/lib/components/settings/FloatingSettingsSave.svelte',
      'src/lib/polling/visibility-aware-poller.ts',
      'src/routes/shards/+page.svelte',
      'src/routes/telemetry/LazyPageContent.svelte',
    ]);
  });

  it('renders owner-backed scheduler tasks as read-only instead of runtime-mutable', () => {
    const source = routeSource('scheduler/+page.svelte');
    expect(source).toContain('{#if task.scheduleSource}');
    expect(source).toContain('Read-only · restart after Settings edits');
    expect(source).toContain('{#if !task.scheduleSource && !isProtected(task.id)}');
  });
});
