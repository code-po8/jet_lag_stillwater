import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      // Resolve the shared package to source at test runtime (types come from
      // the project reference; this covers any non-type-only use).
      '@jet-lag-stillwater/shared': fileURLToPath(
        new URL('../shared/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      reportsDirectory: './coverage',
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/__tests__/**',
        'src/**/*.d.ts',
        'src/index.ts', // process bootstrap (listen/signal handling)
        'src/server.ts', // wires the app + starts listening; no branching logic
        'src/db/pool.ts', // pg Pool construction from env
        // DB-backed modules (issue #45). These ARE tested — by the *.itest.ts
        // suite against a real Postgres (`docker compose run --rm itest-server`),
        // which this unit run deliberately excludes. Counting them here would
        // report ~0% for well-tested code and push someone toward redundant
        // mock-heavy unit tests. Their real coverage belongs to a threshold on
        // the integration run, which is a separate piece of work.
        'src/rooms/routes.ts',
        'src/rooms/repository.ts',
        'src/db/migrate.ts',
        'src/db/auth.ts', // resolves rejoin tokens against Postgres
      ],
      // Measured on main with the exclusions above: 86.70 / 81.71 / 83.11 /
      // 88.07. Same ratchet rationale as the frontend config — set just under
      // actuals so today passes and a regression fails.
      thresholds: {
        statements: 85.5,
        branches: 80.5,
        functions: 82,
        lines: 87,
      },
    },
  },
})
