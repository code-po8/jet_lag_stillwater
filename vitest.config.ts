import { fileURLToPath } from 'node:url'
import { mergeConfig, defineConfig, configDefaults } from 'vitest/config'
import viteConfig from './vite.config'

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      environment: 'jsdom',
      // server/ has its own vitest (Node env, own deps) — don't let the
      // frontend runner pick up its tests. shared/ tests run here fine.
      // `.stryker-tmp/**` matters: Stryker copies the whole project into a
      // sandbox there, and a leftover copy makes vitest discover a SECOND set
      // of every spec (including the Playwright ones, which then fail). An
      // interrupted mutation run therefore breaks the normal test suite until
      // the directory is removed.
      exclude: [
        ...configDefaults.exclude,
        'e2e/**',
        'tests/e2e/**',
        'server/**',
        '.stryker-tmp/**',
      ],
      root: fileURLToPath(new URL('./', import.meta.url)),
      setupFiles: ['./src/test-setup.ts'],
      coverage: {
        provider: 'v8',
        reporter: ['text', 'html', 'lcov'],
        reportsDirectory: './coverage',
        include: ['src/**/*.{ts,vue}'],
        exclude: [
          'src/**/__tests__/**',
          'src/**/*.d.ts',
          'src/test-setup.ts',
          // Bootstrap and type-only modules (issue #45). These are excluded, not
          // chased: writing tests that mount main.ts or assert a pure re-export
          // would inflate the number without testing behaviour, and hollow tests
          // are worse than an honest exclusion.
          'src/main.ts', // createApp/use/mount wiring
          'src/App.vue', // <RouterView /> shell
          'src/router/index.ts', // route table, exercised by every E2E
          'src/services/sync/protocol.ts', // pure `export type` re-exports, no logic
        ],
        // Thresholds ratchet from MEASURED reality (issue #45), not a round
        // number: setting 90% today would fail the build immediately and invite
        // `istanbul ignore` noise, while 50% would enforce nothing. These sit
        // just under the current actuals so today passes and a regression fails.
        // Raise them as coverage improves — that is the point of a ratchet.
        // Measured on main at the time of writing: 88.57 / 80.24 / 91.34 / 89.94.
        // Set ~1pt under each so normal churn doesn't trip the build while a
        // real regression does.
        thresholds: {
          statements: 87.5,
          branches: 79,
          functions: 90,
          lines: 89,
        },
      },
    },
  }),
)
