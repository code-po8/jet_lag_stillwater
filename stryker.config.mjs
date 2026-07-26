/**
 * Mutation testing (issue #45).
 *
 * A DIAGNOSTIC, not a gate. This is deliberately not part of CI: it is far
 * slower than the unit suite, and its value here is finding where tests execute
 * code without asserting anything — not blocking merges.
 *
 * Why this matters for this repo specifically: #42 and #44 were both functions
 * that were fully COVERED and never actually called by the app. Line coverage
 * said 100%; users lost data on every refresh. A mutant that guts such a
 * function survives, which is exactly the signal coverage cannot give.
 *
 * Run:  docker compose run --rm mutation
 * Report: reports/mutation/mutation.html
 */
export default {
  packageManager: 'npm',
  testRunner: 'vitest',
  vitest: {
    configFile: 'vitest.config.ts',
  },
  reporters: ['html', 'clear-text', 'progress'],
  htmlReporter: { fileName: 'reports/mutation/mutation.html' },
  // Scoped to the state + sync layer. These hold the game's correctness: a
  // surviving mutant in a store or composable means a rule can silently break
  // with every test still green. Components are mostly render-and-emit, where
  // mutants are noisier and less informative per minute of runtime.
  mutate: [
    'src/stores/**/*.ts',
    'src/composables/**/*.ts',
    'src/utils/**/*.ts',
    '!src/**/__tests__/**',
    '!src/**/*.spec.ts',
  ],
  // No thresholds that fail the run — this is a report to act on, not a gate.
  // `break: null` means Stryker never exits non-zero on a low score.
  thresholds: { high: 80, low: 60, break: null },
  // Mutants that time out are reported, not retried forever. The default (5s +
  // net time) is generous for unit tests; a mutant that hangs is usually an
  // infinite loop, which counts as killed.
  timeoutMS: 10000,
  concurrency: 4,
  tempDirName: '.stryker-tmp',
  // Skip the check that every file has a test — we deliberately mutate more
  // than we have dedicated specs for, and want the gaps reported.
  ignoreStatic: true,
}
