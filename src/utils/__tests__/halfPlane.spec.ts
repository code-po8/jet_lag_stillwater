import { describe, it, expect } from 'vitest'
import { halfPlanePolygon, sideOfPoint, perpendicularSegment, screenBearing } from '../halfPlane'

const M_PER_DEG_LAT = 111_320

/** Is `point` inside the polygon ring? Ray-casting (planar; fine at town scale). */
function pointInPolygon(point: [number, number], ring: [number, number][]): boolean {
  const [y, x] = point // [lat, lng]
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [yi, xi] = ring[i]!
    const [yj, xj] = ring[j]!
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi
    if (intersect) inside = !inside
  }
  return inside
}

describe('halfPlanePolygon (MAP-011)', () => {
  const start = { lat: 36.12, lng: -97.07 }
  // End due north of start.
  const end = { lat: 36.13, lng: -97.07 }

  it('returns null when start and end coincide (no direction)', () => {
    expect(halfPlanePolygon(start, start, 'toward')).toBeNull()
  })

  it("'toward' shades the half containing the end pin", () => {
    const ring = halfPlanePolygon(start, end, 'toward')!
    expect(ring).not.toBeNull()
    // A point just past the end (further north) is in the toward half.
    expect(pointInPolygon([36.14, -97.07], ring)).toBe(true)
    // A point south of start (behind) is NOT.
    expect(pointInPolygon([36.1, -97.07], ring)).toBe(false)
  })

  it("'away' shades the opposite half (behind the start pin)", () => {
    const ring = halfPlanePolygon(start, end, 'away')!
    // South of start is in the away half; north (toward end) is not.
    expect(pointInPolygon([36.1, -97.07], ring)).toBe(true)
    expect(pointInPolygon([36.14, -97.07], ring)).toBe(false)
  })

  it('divides along the perpendicular THROUGH the start (not the midpoint)', () => {
    // For a due-north travel, the divide is the east-west line at start's lat.
    // A point at start latitude but far east/west sits on the boundary; a point
    // just north of start is 'toward', just south is 'away' — regardless of how
    // far end is. Verify the split latitude is start.lat, not the midpoint.
    const ringToward = halfPlanePolygon(start, end, 'toward')!
    // Just north of START (well south of the midpoint is still north of start).
    expect(pointInPolygon([36.1201, -97.07], ringToward)).toBe(true)
    // Just south of START.
    expect(pointInPolygon([36.1199, -97.07], ringToward)).toBe(false)
  })

  it('handles a diagonal travel direction', () => {
    const e2 = { lat: 36.13, lng: -97.06 } // north-east
    const ring = halfPlanePolygon(start, e2, 'toward')!
    // A point further north-east is toward; south-west is away.
    expect(pointInPolygon([36.14, -97.05], ring)).toBe(true)
    expect(pointInPolygon([36.1, -97.09], ring)).toBe(false)
  })

  it('spans well beyond the local play area', () => {
    const ring = halfPlanePolygon(start, end, 'toward', 20_000)!
    // Some vertex is at least ~15 km from start (≈0.13° lat).
    const farEnough = ring.some(([lat, lng]) => {
      const dyM = (lat - start.lat) * M_PER_DEG_LAT
      const dxM = (lng - start.lng) * M_PER_DEG_LAT * Math.cos((start.lat * Math.PI) / 180)
      return Math.hypot(dxM, dyM) >= 15_000
    })
    expect(farEnough).toBe(true)
  })

  it('sideOfPoint classifies points relative to the perpendicular', () => {
    expect(sideOfPoint(start, end, { lat: 36.14, lng: -97.07 })).toBe('toward')
    expect(sideOfPoint(start, end, { lat: 36.1, lng: -97.07 })).toBe('away')
    expect(sideOfPoint(start, start, { lat: 36.1, lng: -97.07 })).toBeNull()
  })
})

describe('perpendicularSegment (issue #29 — hotter/colder divider)', () => {
  const start = { lat: 36.12, lng: -97.07 }
  // End due north of start → the perpendicular through start runs east-west.
  const end = { lat: 36.13, lng: -97.07 }

  it('returns null when start and end coincide (no direction)', () => {
    expect(perpendicularSegment(start, start, 100)).toBeNull()
  })

  it('is centered on the start pin', () => {
    const [a, b] = perpendicularSegment(start, end, 100)!
    // Midpoint of the segment is the start.
    expect((a[0] + b[0]) / 2).toBeCloseTo(start.lat, 6)
    expect((a[1] + b[1]) / 2).toBeCloseTo(start.lng, 6)
  })

  it('runs perpendicular to the travel direction (east-west for a north travel)', () => {
    const [a, b] = perpendicularSegment(start, end, 100)!
    // Perpendicular to a due-north vector is east-west: same latitude, different lng.
    expect(a[0]).toBeCloseTo(start.lat, 6)
    expect(b[0]).toBeCloseTo(start.lat, 6)
    expect(a[1]).not.toBeCloseTo(b[1], 6)
  })

  it('has the requested half-length in meters on each side', () => {
    const halfLen = 150
    const [a, b] = perpendicularSegment(start, end, halfLen)!
    const cosLat = Math.cos((start.lat * Math.PI) / 180)
    const distM = (p: [number, number]) => {
      const dyM = (p[0] - start.lat) * M_PER_DEG_LAT
      const dxM = (p[1] - start.lng) * M_PER_DEG_LAT * cosLat
      return Math.hypot(dxM, dyM)
    }
    expect(distM(a)).toBeCloseTo(halfLen, 0)
    expect(distM(b)).toBeCloseTo(halfLen, 0)
  })
})

// BUG-004 (issue #34): the hider needs to read travel DIRECTION off the map, so
// the arrowhead is rotated to the screen bearing of start→end.
describe('screenBearing (BUG-004)', () => {
  const start = { lat: 36.12, lng: -97.07 }

  it('returns 0° for due-north travel (SVG rotation, 0 = up)', () => {
    expect(screenBearing(start, { lat: start.lat + 0.01, lng: start.lng })).toBeCloseTo(0, 3)
  })

  it('returns 90° for due-east travel', () => {
    expect(screenBearing(start, { lat: start.lat, lng: start.lng + 0.01 })).toBeCloseTo(90, 3)
  })

  it('returns 180° for due-south travel', () => {
    expect(screenBearing(start, { lat: start.lat - 0.01, lng: start.lng })).toBeCloseTo(180, 3)
  })

  it('returns -90° (i.e. 270°) for due-west travel', () => {
    const b = screenBearing(start, { lat: start.lat, lng: start.lng - 0.01 })
    expect(b).not.toBeNull()
    expect(Math.abs(b!)).toBeCloseTo(90, 3)
  })

  it('accounts for longitude convergence, so a 45° diagonal is not naive', () => {
    // Equal degree steps in lat and lng are NOT a 45° screen angle at this
    // latitude: a degree of longitude spans less ground than a degree of
    // latitude, so the east component shrinks by cos(lat) and the bearing
    // lands north of the diagonal.
    const b = screenBearing(start, { lat: start.lat + 0.01, lng: start.lng + 0.01 })
    expect(b).toBeGreaterThan(0)
    expect(b).toBeLessThan(45)
  })

  it('returns null when start and end coincide (no direction to show)', () => {
    expect(screenBearing(start, { ...start })).toBeNull()
  })
})

/**
 * Issue #45 (mutation testing): halfPlane.ts scored 100% LINE coverage but only
 * 60% mutation score. The existing tests assert direction — which side is
 * shaded, that the divider is perpendicular — but never magnitude, so every
 * scale factor could be mutated freely: `* cosLat` → `/ cosLat`,
 * `* M_PER_DEG_LAT` → `/ M_PER_DEG_LAT`, `dx / len` → `dx * len`, and the
 * perpendicular's sign flip all survived without a single test noticing.
 *
 * These pin the geometry quantitatively. They matter beyond the score: the
 * cos-lat correction is what stops the hider's hotter/colder divider skewing
 * off its own travel line, and the normalisation is what makes `spanMeters`
 * mean metres rather than an arbitrary multiple.
 */
describe('halfPlane geometry is quantitatively correct (issue #45)', () => {
  const start = { lat: 36.12, lng: -97.07 }

  /** Planar metres between two [lat, lng] points, near `start`'s latitude. */
  function metersBetween(a: [number, number], b: [number, number]): number {
    const cosLat = Math.cos((start.lat * Math.PI) / 180)
    const dLat = (a[0] - b[0]) * M_PER_DEG_LAT
    const dLng = (a[1] - b[1]) * M_PER_DEG_LAT * cosLat
    return Math.hypot(dLat, dLng)
  }

  describe('perpendicularSegment', () => {
    it('applies the cos(lat) longitude correction', () => {
      // For a DUE-NORTH travel the divider runs east-west, so its whole length
      // is longitude. A degree of longitude is shorter than a degree of
      // latitude by cos(lat), so the lng delta must be INFLATED by 1/cos(lat)
      // to cover the requested metres. Dropping or inverting cosLat changes
      // this by ~19% at Stillwater's latitude.
      const half = 1000
      const [a, b] = perpendicularSegment(start, { lat: start.lat + 0.01, lng: start.lng }, half)!
      const cosLat = Math.cos((start.lat * Math.PI) / 180)
      const lngSpanDeg = Math.abs(a[1] - b[1])
      const expectedDeg = (2 * half) / (M_PER_DEG_LAT * cosLat)
      expect(lngSpanDeg).toBeCloseTo(expectedDeg, 6)
      // Sanity: the naive (no-cosLat) value would be materially smaller.
      expect(lngSpanDeg).toBeGreaterThan((2 * half) / M_PER_DEG_LAT)
    })

    it('scales linearly with the requested half-length', () => {
      // Catches `dx * len` (un-normalised) and `sign * px / halfLengthMeters`:
      // both destroy the property that 2x the request is 2x the distance.
      const end = { lat: start.lat + 0.01, lng: start.lng + 0.01 }
      const [a1, b1] = perpendicularSegment(start, end, 500)!
      const [a2, b2] = perpendicularSegment(start, end, 1000)!
      expect(metersBetween(a2, b2)).toBeCloseTo(2 * metersBetween(a1, b1), 3)
      expect(metersBetween(a1, b1)).toBeCloseTo(1000, 0)
    })

    it('places the two endpoints on OPPOSITE sides of the start', () => {
      // The unary `-` on the perpendicular is what makes this a segment through
      // start rather than two coincident points on one side.
      const [a, b] = perpendicularSegment(start, { lat: start.lat + 0.01, lng: start.lng }, 800)!
      expect((a[1] - start.lng) * (b[1] - start.lng)).toBeLessThan(0)
    })
  })

  describe('halfPlanePolygon', () => {
    it('extends spanMeters from the dividing line, in metres', () => {
      // Pins `sign * nx * spanMeters` and `px * spanMeters`: a `/` mutation
      // collapses the polygon to a sliver, which no directional assertion sees.
      const span = 5_000
      const ring = halfPlanePolygon(
        start,
        { lat: start.lat + 0.01, lng: start.lng },
        'toward',
        span,
      )!
      // Corners 0 and 1 are the two ends of the dividing line through start.
      expect(metersBetween(ring[0]!, ring[1]!)).toBeCloseTo(2 * span, -1)
      // Corner 3 is corner 0 pushed span metres into the chosen half.
      expect(metersBetween(ring[0]!, ring[3]!)).toBeCloseTo(span, -1)
    })

    it('scales with spanMeters', () => {
      const end = { lat: start.lat + 0.01, lng: start.lng }
      const small = halfPlanePolygon(start, end, 'toward', 1_000)!
      const big = halfPlanePolygon(start, end, 'toward', 4_000)!
      expect(metersBetween(big[0]!, big[1]!)).toBeCloseTo(
        4 * metersBetween(small[0]!, small[1]!),
        -1,
      )
    })

    it('returns exactly four corners', () => {
      // Catches the ArrayDeclaration mutant that empties the corner list.
      const ring = halfPlanePolygon(start, { lat: start.lat + 0.01, lng: start.lng }, 'toward')!
      expect(ring).toHaveLength(4)
    })

    it('applies the cos(lat) correction to the returned longitudes', () => {
      // Travel due NORTH → the dividing line runs east-west, so its endpoints
      // differ only in longitude and the conversion back must divide by
      // cos(lat). `mx * (M_PER_DEG_LAT * cosLat)` and the `/ cosLat` variants
      // all change this.
      const span = 3_000
      const ring = halfPlanePolygon(
        start,
        { lat: start.lat + 0.01, lng: start.lng },
        'toward',
        span,
      )!
      const cosLat = Math.cos((start.lat * Math.PI) / 180)
      const expectedDeg = (2 * span) / (M_PER_DEG_LAT * cosLat)
      expect(Math.abs(ring[0]![1] - ring[1]![1])).toBeCloseTo(expectedDeg, 6)
    })
  })

  describe('sideOfPoint', () => {
    it('returns null when start and end coincide (no direction to compare)', () => {
      // Catches the `if (len === 0) return null` → `if (true)` mutant only in
      // combination with the positive cases below.
      expect(sideOfPoint(start, start, { lat: start.lat + 0.01, lng: start.lng })).toBeNull()
    })

    it('classifies a point exactly ON the dividing line as toward (>= 0)', () => {
      // Pins `>= 0` against the `> 0` mutant: a point on the perpendicular has
      // a dot product of exactly 0 and must fall on the toward side.
      const end = { lat: start.lat + 0.01, lng: start.lng }
      // Due east of start = exactly on the east-west dividing line.
      expect(sideOfPoint(start, end, { lat: start.lat, lng: start.lng + 0.005 })).toBe('toward')
    })

    it('weights latitude and longitude by their true ground distance', () => {
      // For a due-EAST travel, a point offset north-east sits toward; the same
      // offset must be judged in METRES, not raw degrees. Inverting cosLat or
      // M_PER_DEG_LAT changes which side a near-boundary point lands on.
      const east = { lat: start.lat, lng: start.lng + 0.01 }
      expect(sideOfPoint(start, east, { lat: start.lat + 0.02, lng: start.lng + 0.0001 })).toBe(
        'toward',
      )
      expect(sideOfPoint(start, east, { lat: start.lat + 0.02, lng: start.lng - 0.0001 })).toBe(
        'away',
      )
    })
  })
})

/**
 * Issue #45, second pass. The remaining survivors split into two groups:
 *
 *  - `M_PER_DEG_LAT` mutants inside `sideOfPoint` / `screenBearing`, which are
 *    EQUIVALENT: the constant scales both vectors uniformly, and only the sign
 *    of the dot product (or the atan2 ratio) is returned, so the result cannot
 *    change. No test can kill those and none should try.
 *  - `cosLat` mutants, which are NOT equivalent: cosLat scales longitude only,
 *    so dropping or inverting it skews east-west against north-south. Those are
 *    real and are what these tests target.
 */
describe('cos(lat) correction is load-bearing, not decorative (issue #45)', () => {
  // Far enough north that cos(lat) ~ 0.807 differs materially from 1.
  const start = { lat: 36.12, lng: -97.07 }

  it('screenBearing: a NE diagonal is not 45 degrees', () => {
    // Equal degree steps are NOT equal ground distances: a degree of longitude
    // covers ~0.807 of a degree of latitude here, so the bearing must sit north
    // of the diagonal. Dropping cosLat gives exactly 45; inverting it pushes
    // past 45 the other way.
    const b = screenBearing(start, { lat: start.lat + 0.01, lng: start.lng + 0.01 })!
    const cosLat = Math.cos((start.lat * Math.PI) / 180)
    expect(b).toBeCloseTo((Math.atan2(cosLat, 1) * 180) / Math.PI, 4)
    expect(b).toBeLessThan(45)
    expect(b).toBeGreaterThan(35)
  })

  it('screenBearing: due-east travel is unaffected by the correction', () => {
    // A pure-east vector has no north component, so it stays 90 regardless —
    // this is the control that shows the previous test is measuring the ratio,
    // not just any scaling.
    expect(screenBearing(start, { lat: start.lat, lng: start.lng + 0.01 })).toBeCloseTo(90, 6)
  })

  it('sideOfPoint: cosLat decides the verdict for a near-boundary point', () => {
    // Travel mostly east, slightly north; the probe point sits north-west, close
    // enough to the perpendicular that the longitude weighting decides which
    // side it lands on. Verified by hand: with the correct cos(lat) the answer
    // is 'toward'; both DROPPING the factor and INVERTING it flip it to 'away'.
    // A weaker fixture leaves the mutant alive, which is exactly what the first
    // attempt at this test did.
    const end = { lat: start.lat + 0.002, lng: start.lng + 0.01 }
    const point = { lat: start.lat + 0.008, lng: start.lng - 0.002 }
    expect(sideOfPoint(start, end, point)).toBe('toward')
  })
})
