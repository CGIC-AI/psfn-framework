import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import SettingsPageChrome from './SettingsPageChrome.svelte';

const waiting = 'fsReadMaxBytes: saved, but not in use until you restart the companion.';
const degraded = { status: 'degraded', detail: waiting, divergences: [] } as const;

function page(props: Partial<Parameters<typeof SettingsPageChrome>[1]>): string {
  return render(SettingsPageChrome, {
    props: { dirty: false, feedback: null, status: undefined, onDismiss: () => {}, ...props },
  }).body;
}

it('names the settings that wait for a restart for as long as they do', () => {
  expect(page({ status: degraded })).toContain(waiting);
  expect(page({ status: { status: 'healthy', detail: 'This companion uses all saved settings.', divergences: [] } }))
    .not.toContain('all saved settings');
});

it('says it once while the message of the last save is on the page', () => {
  const feedback = { tone: 'success', message: `Settings updated. ${waiting}`, autoDismissMs: null } as const;

  expect(page({ status: degraded, feedback }).split(waiting)).toHaveLength(2);
});
