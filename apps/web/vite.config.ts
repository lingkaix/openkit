/// <reference types="vitest/config" />

import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import Icons from 'unplugin-icons/vite';
import { defineConfig } from 'vitest/config';

/**
 * Vite + Vitest config for the OpenKit Web UI.
 *
 * - `react()`      — React Fast Refresh + JSX transform.
 * - `tailwindcss()` — Tailwind v4 CSS-first engine; the token bridge in
 *   `src/styles/` feeds it the Spectrum-derived semantic theme (DESIGN.md §4.6).
 * - `Icons()`      — Iconify + Remix Icon (DESIGN.md §8.1), compiled to inline JSX
 *   SVG components at build time from the offline `@iconify-json/ri` set, so only
 *   the icons actually imported ship and no runtime icon API is used.
 * - `/api` proxy   — browser-dev requests reach the local NanoCore process.
 *
 * https://vite.dev/config/
 */
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    Icons({ compiler: 'jsx', jsx: 'react' }),
    {
      name: 'openkit-shell-worker',
      apply: 'build',
      async generateBundle(_options, bundle) {
        const { spawnSync } = await import('node:child_process');
        const script = fileURLToPath(new URL('./src/pwa/emit-shell-worker.mjs', import.meta.url));
        const result = spawnSync(process.execPath, [script], {
          input: JSON.stringify(Object.keys(bundle)),
          encoding: 'utf8',
          cwd: fileURLToPath(new URL('.', import.meta.url)),
        });
        if (result.status !== 0) {
          // A signal or a spawn error leaves stderr empty. Report status, signal, and the error.
          const spawnError = result.error;
          const errorCode =
            spawnError != null && 'code' in spawnError && spawnError.code != null
              ? String(spawnError.code)
              : '';
          const stdoutLength = result.stdout == null ? 0 : result.stdout.length;
          this.error(
            [
              'shell worker emit failed',
              `status=${String(result.status)}`,
              `signal=${String(result.signal)}`,
              `errorCode=${errorCode}`,
              `errorMessage=${spawnError?.message ?? ''}`,
              `stdoutLength=${stdoutLength}`,
              `stderr=${result.stderr ?? ''}`,
            ].join(' ')
          );
          return;
        }
        this.emitFile({ type: 'asset', fileName: 'sw.js', source: result.stdout });
      },
    },
  ],
  build: {
    rollupOptions: {
      output: {
        // Vendor groups keep every chunk under the default limit and cache independently across releases.
        // Route splitting was measured and rejected because it cannot clear the limit and changes render timing.
        manualChunks(id) {
          if (
            /\/packages\/(?:app-api-schemas|core-client|protocol|config-schema)\//.test(id) ||
            /\/node_modules\/zod\//.test(id)
          ) {
            return 'vendor-schemas';
          }
          if (
            /\/node_modules\/(?:@react-aria\/|@react-stately\/|@react-types\/|@internationalized\/|react-aria\/|react-stately\/|react-aria-components\/)/.test(
              id
            )
          ) {
            return 'vendor-aria';
          }
          if (
            /\/node_modules\/(?:react\/|react-dom\/|scheduler\/|react-router\/|react-router-dom\/|zustand\/|@tanstack\/)/.test(
              id
            )
          ) {
            return 'vendor-react';
          }
          if (/\/node_modules\/(?:@a2ui\/|markdown-it\/|jsonc-parser\/)/.test(id)) {
            return 'vendor-rendering';
          }
        },
      },
    },
  },
  server: {
    // Vite injects development scripts before the document's referrer policy.
    headers: {
      'Referrer-Policy': 'strict-origin',
      'Content-Security-Policy': "frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
    },
    // Isolated e2e must not open a Vite HMR websocket: Chromium reports
    // ERR_NETWORK_CHANGED for in-flight modules when that socket connects.
    ...(process.env.OPENKIT_WEB_E2E === '1'
      ? { hmr: false as const, warmup: { clientFiles: ['./src/main.tsx'] } }
      : {}),
    proxy: {
      '^/(api/|mcp$|\\.well-known/oauth-)': {
        target:
          process.env.VITE_CORE_BASE_URL || process.env.VITE_CORE_URL || 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
  test: {
    // Keep Vitest 4 mock-history semantics (Vitest 5 clears before every test); suites assert history across tests.
    clearMocks: false,
    globalSetup: [
      fileURLToPath(new URL('../../tests/support/vitest-global-setup.mjs', import.meta.url)),
    ],
    environment: 'jsdom',
    globals: false,
    setupFiles: ['./src/test/setup.ts'],
    css: true,
    exclude: ['**/node_modules/**', '**/dist/**', '**/e2e/**', '**/focused-growth/**'],
    fileParallelism: false,
    testTimeout: 10_000,
  },
});
