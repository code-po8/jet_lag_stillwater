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
