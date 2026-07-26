import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Cache-busting policy for the deployed static site.
 *
 * Production shipped with NO `Cache-Control` on anything — only ETags — so
 * browsers applied heuristic caching to `index.html` and `sw.js`. Since
 * index.html names the content-hashed bundle and sw.js decides when the PWA
 * updates, a stale copy of either pinned users to an old build indefinitely,
 * however correct the hashed assets were. That is exactly what happened after
 * the #34-#38 deploy: the server served the new bundle, browsers kept the old.
 *
 * `serve` (Dockerfile.web) reads this from the root of the served directory;
 * Vite copies `public/` into `dist/`, so it ships automatically.
 *
 * The rules, and why they are shaped this way:
 *
 *  - `assets/**` → immutable for a year. Safe precisely BECAUSE Vite
 *    fingerprints these: new bytes always mean a new filename, so a stale one
 *    can never be served. Scoped to `assets/` rather than a `**` glob over all
 *    JS so it can never match sw.js or registerSW.js at the root.
 *  - root `*.@(html|js|json|webmanifest)` → `no-cache`. These are UNHASHED and
 *    bootstrap the app: index.html names the hashed bundle, sw.js decides when
 *    the PWA updates, registerSW.js registers it, the manifest describes the
 *    install. A stale copy of any of them pins the user to an old build.
 *    `no-cache` still allows storing + ETag revalidation — one cheap 304 per
 *    load, not a re-download.
 *
 * This rationale lives HERE, not in serve.json: serve-handler validates its
 * config with `additionalProperties: false`, so a `"//"` comment key makes the
 * whole file invalid. `serve` then refuses to start, the container never binds
 * a port, and the deploy 502s — which is exactly what shipping this file with
 * comments did to production. Keep serve.json to schema keys only.
 */
describe('serve.json cache headers', () => {
  const config = JSON.parse(
    readFileSync(resolve(__dirname, '../../public/serve.json'), 'utf-8'),
  ) as { headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }> }

  function ruleFor(source: string) {
    return config.headers.find((h) => h.source === source)
  }

  function cacheControlFor(source: string): string | undefined {
    return ruleFor(source)?.headers.find((h) => h.key === 'Cache-Control')?.value
  }

  // Regression: shipping this file with `"//"` comment keys made serve-handler
  // reject the whole config (`additionalProperties: false`), so `serve` refused
  // to start, never bound a port, and the site 502'd. Valid JSON is NOT enough —
  // the schema is closed, and an invalid config is a hard boot failure, not a
  // degraded one, so this is the difference between "cache headers are wrong"
  // and "the site is down".
  describe('conforms to the serve-handler schema (a boot failure if not)', () => {
    const ALLOWED_TOP_LEVEL = new Set([
      'public',
      'cleanUrls',
      'rewrites',
      'redirects',
      'headers',
      'directoryListing',
      'unlisted',
      'trailingSlash',
      'renderSingle',
      'symlinks',
      'etag',
    ])

    it('has no unknown top-level keys', () => {
      for (const key of Object.keys(config)) {
        expect(ALLOWED_TOP_LEVEL.has(key)).toBe(true)
      }
    })

    it('has no unknown keys on a header rule (no comment keys)', () => {
      for (const rule of config.headers) {
        expect(Object.keys(rule).sort()).toEqual(['headers', 'source'])
      }
    })

    it('has no unknown keys on an individual header', () => {
      for (const rule of config.headers) {
        for (const h of rule.headers) {
          expect(Object.keys(h).sort()).toEqual(['key', 'value'])
        }
      }
    })

    it('gives every rule a non-empty source and at least one header', () => {
      for (const rule of config.headers) {
        expect(typeof rule.source).toBe('string')
        expect(rule.source.length).toBeGreaterThan(0)
        expect(rule.headers.length).toBeGreaterThan(0)
      }
    })
  })

  it('caches content-hashed assets immutably', () => {
    // Safe precisely BECAUSE they are fingerprinted: new bytes → new filename.
    const cc = cacheControlFor('assets/**')
    expect(cc).toContain('immutable')
    expect(cc).toMatch(/max-age=\d{7,}/) // a year, not minutes
  })

  it('revalidates the unhashed bootstrap files', () => {
    // index.html / sw.js / registerSW.js / manifest — the files that decide
    // WHICH hashed bundle runs. These must never be served stale.
    expect(cacheControlFor('*.@(html|js|json|webmanifest)')).toBe('no-cache')
  })

  it('never marks a root-level file immutable', () => {
    // A regression here is invisible in testing and catastrophic in production:
    // an immutable sw.js cannot be replaced for a year.
    for (const rule of config.headers) {
      const cc = rule.headers.find((h) => h.key === 'Cache-Control')?.value ?? ''
      if (cc.includes('immutable')) {
        expect(rule.source.startsWith('assets/')).toBe(true)
      }
    }
  })

  it('uses disjoint globs so rule precedence cannot matter', () => {
    // `**/*.js` would match BOTH assets/index-abc.js and sw.js, leaving the
    // outcome dependent on serve-handler's undocumented ordering. Scoping the
    // immutable rule to assets/ makes the two sets provably disjoint.
    const sources = config.headers.map((h) => h.source)
    const immutableRules = config.headers.filter((h) =>
      h.headers.some((x) => x.value.includes('immutable')),
    )
    for (const rule of immutableRules) {
      expect(rule.source).not.toMatch(/^\*\*/)
    }
    expect(sources).toHaveLength(new Set(sources).size) // no duplicate sources
  })
})
