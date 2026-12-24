import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vitest/config';
import { alias, dedupe } from './shared-code.ts';

export default defineConfig({
  plugins: [sveltekit({ alias })],
  resolve: { dedupe },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
