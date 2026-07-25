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
