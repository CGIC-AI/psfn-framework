import { defineConfig } from 'vitest/config';
import { alias } from '../shared-code.ts';

export default defineConfig({
  esbuild: {
    tsconfigRaw: '{}',
  },
  resolve: {
    alias: Object.fromEntries(Object.entries(alias)
      .map(([name, folder]) => [name, new URL(`../${folder}`, import.meta.url).pathname])),
  },
  test: {
    environment: 'node',
    include: [
      'admin-ui/src/lib/api/endpoints/body-policy-conformance.test.ts',
      'admin-ui/src/lib/api/endpoints/query-policy-conformance.test.ts',
    ],
    testTimeout: 10_000,
  },
});
