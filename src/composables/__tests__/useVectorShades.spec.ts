import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { useVectorShades, __resetVectorShades } from '../useVectorShades'
import type { RadiusShade, LineShade } from '../useVectorShades'

describe('useVectorShades (MAP-010)', () => {
  beforeEach(() => __resetVectorShades())
  afterEach(() => __resetVectorShades())

  it('is an app-singleton so UI and renderer share one list', () => {
    expect(useVectorShades()).toBe(useVectorShades())
  })

  it('adds a radius shade and returns its id', () => {
    const v = useVectorShades()
    const id = v.addRadiusShade({ lat: 36.12, lng: -97.07 }, 800, 'inside')

    expect(v.shades.value).toHaveLength(1)
    const s = v.shades.value[0] as RadiusShade
    expect(s).toMatchObject({
      kind: 'radius',
      id,
      center: { lat: 36.12, lng: -97.07 },
      radiusM: 800,
      mode: 'inside',
    })
  })

  it('supports the outside mode (Radar hit — shade beyond the disc)', () => {
    const v = useVectorShades()
    v.addRadiusShade({ lat: 1, lng: 1 }, 500, 'outside')
    expect((v.shades.value[0] as RadiusShade).mode).toBe('outside')
  })

  it('gives each shade a distinct id', () => {
    const v = useVectorShades()
    const a = v.addRadiusShade({ lat: 1, lng: 1 }, 100, 'inside')
    const b = v.addRadiusShade({ lat: 2, lng: 2 }, 200, 'inside')
    expect(a).not.toBe(b)
    expect(v.shades.value).toHaveLength(2)
  })

  it('removes a single shade by id (undo)', () => {
    const v = useVectorShades()
    const a = v.addRadiusShade({ lat: 1, lng: 1 }, 100, 'inside')
    const b = v.addRadiusShade({ lat: 2, lng: 2 }, 200, 'inside')

    v.removeShade(a)

    expect(v.shades.value).toHaveLength(1)
    expect(v.shades.value[0]!.id).toBe(b)
  })

  it('clears all shades', () => {
    const v = useVectorShades()
    v.addRadiusShade({ lat: 1, lng: 1 }, 100, 'inside')
    v.addRadiusShade({ lat: 2, lng: 2 }, 200, 'inside')

    v.clearShades()

    expect(v.shades.value).toEqual([])
  })

  it('stores line shades too (MAP-011)', () => {
    const v = useVectorShades()
    const id = v.addLineShade({ lat: 1, lng: 1 }, { lat: 2, lng: 2 }, 'toward')
    const s = v.shades.value[0] as LineShade
    expect(s).toMatchObject({ kind: 'line', id, side: 'toward' })
  })

  it('__resetVectorShades clears the singleton', () => {
    const a = useVectorShades()
    a.addRadiusShade({ lat: 1, lng: 1 }, 100, 'inside')
    __resetVectorShades()
    const b = useVectorShades()
    expect(a).not.toBe(b)
    expect(b.shades.value).toEqual([])
  })
})

// THERMO-005: exclusions the seeker has deduced must survive a refresh — "the
// shading remains for the rest of the game" is not true if a PWA reload wipes
// it. Shades stay device-local (no wire protocol); only persistence is added.
describe('persistence (THERMO-005)', () => {
  beforeEach(() => {
    localStorage.clear()
    __resetVectorShades()
  })
  afterEach(() => {
    localStorage.clear()
    __resetVectorShades()
  })

  it('restores radius shades after a reload', () => {
    const a = useVectorShades()
    a.addRadiusShade({ lat: 36.12, lng: -97.07 }, 800, 'inside')

    // A refresh: singleton torn down, a fresh one rehydrates from storage.
    __resetVectorShades()
    const b = useVectorShades()
    b.rehydrate()

    expect(b.shades.value).toHaveLength(1)
    expect(b.shades.value[0]).toMatchObject({
      kind: 'radius',
      center: { lat: 36.12, lng: -97.07 },
      radiusM: 800,
      mode: 'inside',
    })
  })

  it('restores line shades with their side intact', () => {
    const a = useVectorShades()
    a.addLineShade({ lat: 36.12, lng: -97.07 }, { lat: 36.13, lng: -97.06 }, 'away')

    __resetVectorShades()
    const b = useVectorShades()
    b.rehydrate()

    expect(b.shades.value[0]).toMatchObject({
      kind: 'line',
      start: { lat: 36.12, lng: -97.07 },
      end: { lat: 36.13, lng: -97.06 },
      side: 'away',
    })
  })

  it('restores EVERY accumulated exclusion, not just the last', () => {
    const a = useVectorShades()
    a.addRadiusShade({ lat: 1, lng: 1 }, 100, 'inside')
    a.addLineShade({ lat: 2, lng: 2 }, { lat: 3, lng: 3 }, 'toward')
    a.addRadiusShade({ lat: 4, lng: 4 }, 400, 'outside')

    __resetVectorShades()
    const b = useVectorShades()
    b.rehydrate()

    expect(b.shades.value).toHaveLength(3)
    expect(b.shades.value.map((s) => s.kind)).toEqual(['radius', 'line', 'radius'])
  })

  it('keeps ids unique after a reload, so a new shade cannot collide', () => {
    const a = useVectorShades()
    const first = a.addRadiusShade({ lat: 1, lng: 1 }, 100, 'inside')

    __resetVectorShades()
    const b = useVectorShades()
    b.rehydrate()
    const second = b.addRadiusShade({ lat: 2, lng: 2 }, 200, 'inside')

    expect(second).not.toBe(first)
    expect(b.shades.value).toHaveLength(2)
    expect(new Set(b.shades.value.map((s) => s.id)).size).toBe(2)
  })

  it('undo works against restored state', () => {
    const a = useVectorShades()
    a.addRadiusShade({ lat: 1, lng: 1 }, 100, 'inside')
    const target = a.addRadiusShade({ lat: 2, lng: 2 }, 200, 'inside')

    __resetVectorShades()
    const b = useVectorShades()
    b.rehydrate()
    b.removeShade(target)

    expect(b.shades.value).toHaveLength(1)
    expect(b.shades.value[0]!.id).not.toBe(target)
  })

  it('a removal persists too — an undone shade does not come back', () => {
    const a = useVectorShades()
    const target = a.addRadiusShade({ lat: 1, lng: 1 }, 100, 'inside')
    a.removeShade(target)

    __resetVectorShades()
    const b = useVectorShades()
    b.rehydrate()

    expect(b.shades.value).toHaveLength(0)
  })

  it('clearing persists as empty rather than resurrecting on reload', () => {
    const a = useVectorShades()
    a.addRadiusShade({ lat: 1, lng: 1 }, 100, 'inside')
    a.addLineShade({ lat: 2, lng: 2 }, { lat: 3, lng: 3 }, 'away')
    a.clearShades()

    __resetVectorShades()
    const b = useVectorShades()
    b.rehydrate()

    expect(b.shades.value).toHaveLength(0)
  })

  it('starts empty when storage holds nothing', () => {
    const v = useVectorShades()
    v.rehydrate()
    expect(v.shades.value).toHaveLength(0)
  })

  it('survives corrupted storage without throwing', () => {
    localStorage.setItem('vectorShades', '{not valid json')
    const v = useVectorShades()
    expect(() => v.rehydrate()).not.toThrow()
    expect(v.shades.value).toHaveLength(0)
  })
})
