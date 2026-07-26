import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  useThermometerDraft,
  __resetThermometerDraft,
  draftSpanMeters,
  isSpanOffTarget,
  THERMO_DISTANCE_TOLERANCE,
} from '../useThermometerDraft'

/**
 * THERMO-002: a thermometer question is selected on the Questions tab, its
 * travel points are placed on the Map tab, and it can be submitted from EITHER.
 * The draft therefore cannot live inside `MapPanel` — that component is
 * `v-if`-unmounted on every tab switch, which would drop the points the moment
 * the seeker navigated back to submit.
 */
describe('useThermometerDraft (THERMO-002)', () => {
  const START = { lat: 36.12, lng: -97.07 }
  const END = { lat: 36.1272408, lng: -97.07 }

  beforeEach(() => __resetThermometerDraft())
  afterEach(() => __resetThermometerDraft())

  it('starts empty', () => {
    const draft = useThermometerDraft()
    expect(draft.questionId.value).toBeNull()
    expect(draft.start.value).toBeNull()
    expect(draft.end.value).toBeNull()
    expect(draft.isComplete.value).toBe(false)
  })

  it('stages a question without any points', () => {
    const draft = useThermometerDraft()
    draft.stage('thermometer-0.5-miles')

    expect(draft.questionId.value).toBe('thermometer-0.5-miles')
    expect(draft.start.value).toBeNull()
    expect(draft.isComplete.value).toBe(false)
  })

  it('is complete only once BOTH points are placed', () => {
    const draft = useThermometerDraft()
    draft.stage('thermometer-0.5-miles')

    draft.setPoints(START, null)
    expect(draft.isComplete.value).toBe(false)

    draft.setPoints(START, END)
    expect(draft.isComplete.value).toBe(true)
  })

  it('is never complete without a staged question', () => {
    const draft = useThermometerDraft()
    draft.setPoints(START, END)

    expect(draft.isComplete.value).toBe(false)
  })

  it('keeps the points across a simulated tab switch (same singleton)', () => {
    const a = useThermometerDraft()
    a.stage('thermometer-0.5-miles')
    a.setPoints(START, END)

    // A second consumer — e.g. SeekerView after MapPanel unmounted.
    const b = useThermometerDraft()
    expect(b.questionId.value).toBe('thermometer-0.5-miles')
    expect(b.start.value).toEqual(START)
    expect(b.end.value).toEqual(END)
    expect(b.isComplete.value).toBe(true)
  })

  it('replaces the points when the seeker re-places them', () => {
    const draft = useThermometerDraft()
    draft.stage('thermometer-0.5-miles')
    draft.setPoints(START, END)

    const moved = { lat: 36.2, lng: -97.07 }
    draft.setPoints(START, moved)

    expect(draft.end.value).toEqual(moved)
  })

  it('clears the points but keeps the staged question (Clear, not Cancel)', () => {
    const draft = useThermometerDraft()
    draft.stage('thermometer-0.5-miles')
    draft.setPoints(START, END)

    draft.clearPoints()

    expect(draft.questionId.value).toBe('thermometer-0.5-miles')
    expect(draft.start.value).toBeNull()
    expect(draft.end.value).toBeNull()
    expect(draft.isComplete.value).toBe(false)
  })

  it('discards the question and its points together (Cancel)', () => {
    const draft = useThermometerDraft()
    draft.stage('thermometer-0.5-miles')
    draft.setPoints(START, END)

    draft.discard()

    expect(draft.questionId.value).toBeNull()
    expect(draft.start.value).toBeNull()
    expect(draft.end.value).toBeNull()
  })

  it('staging a different question drops the previous points', () => {
    const draft = useThermometerDraft()
    draft.stage('thermometer-0.5-miles')
    draft.setPoints(START, END)

    draft.stage('thermometer-3-miles')

    expect(draft.questionId.value).toBe('thermometer-3-miles')
    expect(draft.start.value).toBeNull()
    expect(draft.end.value).toBeNull()
  })

  it('re-staging the SAME question keeps the points already placed', () => {
    const draft = useThermometerDraft()
    draft.stage('thermometer-0.5-miles')
    draft.setPoints(START, END)

    // e.g. the seeker returns to the map a second time.
    draft.stage('thermometer-0.5-miles')

    expect(draft.start.value).toEqual(START)
    expect(draft.end.value).toEqual(END)
  })

  it('measures the span between the placed points', () => {
    const draft = useThermometerDraft()
    draft.stage('thermometer-0.5-miles')
    expect(draft.spanMeters.value).toBeNull()

    draft.setPoints(START, END)
    // 0.0072408° of latitude ≈ 805 m — within a metre of 0.5 mi (804.67 m).
    expect(draft.spanMeters.value).toBeCloseTo(805.14, 1)
  })

  // Pure helpers, shared by both submit surfaces (map panel + questions tab) so
  // the two cannot disagree about what counts as "off target".
  describe('draftSpanMeters', () => {
    it('returns null when either point is missing', () => {
      expect(draftSpanMeters(null, END)).toBeNull()
      expect(draftSpanMeters(START, null)).toBeNull()
      expect(draftSpanMeters(null, null)).toBeNull()
    })

    it('measures a known north-south span', () => {
      expect(draftSpanMeters(START, END)).toBeCloseTo(805.14, 1)
    })

    it('is zero for two identical points', () => {
      expect(draftSpanMeters(START, START)).toBeCloseTo(0, 6)
    })
  })

  describe('isSpanOffTarget', () => {
    const TARGET = 804.67 // 0.5 mi in metres

    it('accepts an exact match', () => {
      expect(isSpanOffTarget(TARGET, TARGET)).toBe(false)
    })

    it('accepts a span just inside tolerance on either side', () => {
      expect(isSpanOffTarget(TARGET * (1 + THERMO_DISTANCE_TOLERANCE * 0.9), TARGET)).toBe(false)
      expect(isSpanOffTarget(TARGET * (1 - THERMO_DISTANCE_TOLERANCE * 0.9), TARGET)).toBe(false)
    })

    it('flags a span just outside tolerance on either side', () => {
      expect(isSpanOffTarget(TARGET * (1 + THERMO_DISTANCE_TOLERANCE * 1.1), TARGET)).toBe(true)
      expect(isSpanOffTarget(TARGET * (1 - THERMO_DISTANCE_TOLERANCE * 1.1), TARGET)).toBe(true)
    })

    it('flags a wildly oversized span', () => {
      expect(isSpanOffTarget(8900, TARGET)).toBe(true)
    })

    it('does not flag when the measurement or target is unknown', () => {
      expect(isSpanOffTarget(null, TARGET)).toBe(false)
      expect(isSpanOffTarget(TARGET, null)).toBe(false)
    })

    it('does not divide by a zero or negative target', () => {
      expect(isSpanOffTarget(500, 0)).toBe(false)
      expect(isSpanOffTarget(500, -100)).toBe(false)
    })
  })

  it('resets to empty for a fresh test/session', () => {
    const draft = useThermometerDraft()
    draft.stage('thermometer-0.5-miles')
    draft.setPoints(START, END)

    __resetThermometerDraft()

    expect(useThermometerDraft().questionId.value).toBeNull()
  })
})
