import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// The component needs a graphics card, so it is only read here. What it calls is tested with the PWA.
const source = readFileSync(new URL('./PresenceStage.svelte', import.meta.url), 'utf8');

it('lets the stage act out only what is left of her movements', () => {
  expect(source).toContain('for (const action of leftOf(movements)) stage?.act(action);');
});

it('hands on whatever the stage says about its picture, a still one too', () => {
  expect(source).toContain('onFramed: (next) => { framing = next; },');
  expect(source).toContain("$effect(() => { onScreen(describeScreen({ ...framing, backdrop, light, figure: 'own' })); });");
});
