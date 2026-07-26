/**
 * Thermometer question draft (THERMO-002).
 *
 * A thermometer question is incomplete without a start→end travel vector, so the
 * seeker selects the question, places the two points on the Map tab, and submits
 * — from either the map or back on the Questions tab. Only then is the question
 * asked, with the points attached, so the hider is never alerted to a
 * thermometer question they have no way to answer.
 *
 * This state cannot live in `MapPanel`: that component is `v-if`-unmounted on
 * every tab switch, so the points would be lost the moment the seeker navigated
 * back to the Questions tab to submit. An app-singleton (same pattern as
 * `useVectorShades`) lets both submit surfaces read one draft.
 *
 * Deliberately NOT persisted: a draft is a few seconds of in-flight intent, and
 * a half-placed vector restored after a refresh would be more confusing than an
 * empty map. Once submitted, the vector lives on the question itself, which IS
 * persisted.
 */
import { ref, computed, type Ref, type ComputedRef } from 'vue'
import { distanceMeters } from '@jet-lag-stillwater/shared'

export interface LatLng {
  lat: number
  lng: number
}

/**
 * Fraction the placed span may deviate from the question's stated travel
 * distance before it is flagged (THERMO-002). ±25% is loose on purpose: the
 * seeker is estimating a walking route on a map, and the question only needs the
 * DIRECTION to be meaningful. The warning is advisory — submitting is never
 * blocked, because GPS slop and judgment calls are real and trapping a seeker
 * behind a disabled button is worse than a slightly-off vector.
 */
export const THERMO_DISTANCE_TOLERANCE = 0.25

/** How far apart two placed points are, in metres. Null if either is missing. */
export function draftSpanMeters(start: LatLng | null, end: LatLng | null): number | null {
  if (!start || !end) return null
  return distanceMeters(start.lat, start.lng, end.lat, end.lng)
}

/**
 * Whether `measured` is far enough from `target` to warrant a warning. False
 * when either is unknown — an unmeasurable span is not a wrong one.
 */
export function isSpanOffTarget(measured: number | null, target: number | null): boolean {
  if (measured === null || target === null || target <= 0) return false
  return Math.abs(measured - target) / target > THERMO_DISTANCE_TOLERANCE
}

export interface ThermometerDraftApi {
  /** The staged question id, or null when nothing is in flight. */
  questionId: Ref<string | null>
  start: Ref<LatLng | null>
  end: Ref<LatLng | null>
  /** True when a question is staged AND both points are placed. */
  isComplete: ComputedRef<boolean>
  /** Distance between the placed points in metres, or null if incomplete. */
  spanMeters: ComputedRef<number | null>
  /** Stage a question for placement. Re-staging the same one keeps its points. */
  stage: (questionId: string) => void
  /** Replace the placed points (either may be null while mid-placement). */
  setPoints: (start: LatLng | null, end: LatLng | null) => void
  /** Drop the points but keep the staged question (the "Clear" affordance). */
  clearPoints: () => void
  /** Abandon the question and its points (the "Cancel" affordance). */
  discard: () => void
}

function createThermometerDraft(): ThermometerDraftApi {
  const questionId = ref<string | null>(null)
  const start = ref<LatLng | null>(null)
  const end = ref<LatLng | null>(null)

  const isComplete = computed(
    () => questionId.value !== null && start.value !== null && end.value !== null,
  )

  const spanMeters = computed(() => draftSpanMeters(start.value, end.value))

  function stage(id: string): void {
    // Switching to a DIFFERENT question drops the old points — they were placed
    // for a different travel distance and would be misleading. Re-staging the
    // same question (the seeker returning to the map) keeps them.
    if (questionId.value !== id) {
      start.value = null
      end.value = null
    }
    questionId.value = id
  }

  function setPoints(s: LatLng | null, e: LatLng | null): void {
    start.value = s
    end.value = e
  }

  function clearPoints(): void {
    start.value = null
    end.value = null
  }

  function discard(): void {
    questionId.value = null
    start.value = null
    end.value = null
  }

  return { questionId, start, end, isComplete, spanMeters, stage, setPoints, clearPoints, discard }
}

// App-wide singleton — the map (placement) and the questions tab (submit) share
// one draft.
let singleton: ThermometerDraftApi | null = null

export function useThermometerDraft(): ThermometerDraftApi {
  if (!singleton) singleton = createThermometerDraft()
  return singleton
}

/** Test/teardown helper to reset the singleton (mirrors `__resetVectorShades`). */
export function __resetThermometerDraft(): void {
  singleton?.discard()
  singleton = null
}
