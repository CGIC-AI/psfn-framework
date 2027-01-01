import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { companionServiceWorker } from './vite/companion-service-worker.js';

export default defineConfig({
  base: '/companion-ui/',
  // Discover both lazy imports before the first AR tap so Vite keeps the live stage.
  optimizeDeps: { include: ['three/addons/exporters/USDZExporter.js', 'three/addons/libs/fflate.module.js'] },
  plugins: [react(), companionServiceWorker()],
  define: {
    __PSFN_COMPANION_UI_SW_UPDATE_INTERVAL_MS__: JSON.stringify(60 * 60_000),
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    // While a release is rolled out, a new script can be missing for a moment. When a preload has asked for
    // it, WebKit takes it for missing until the app is closed.
    modulePreload: false,
    rollupOptions: {
      output: {
        // Libraries change less often than the app. In files of their own a device keeps them over most releases.
        manualChunks: (id) => {
          if (!id.includes('/node_modules/')) return undefined;
          // Makes things solid, and is large. It comes with the first room that has any.
          if (id.includes('/node_modules/@dimforge/')) return undefined;
          return /\/node_modules\/(?:three|@pixiv)\//u.test(id) ? 'three' : 'libraries';
        },
      },
    },
  },
});
