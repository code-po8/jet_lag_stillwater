<script setup lang="ts">
/**
 * Map panel (MAP-004): the BaseMap plus the hiding-zone UI. The hider picks a
 * bus stop to declare a ¼-mile zone (synced via zone.set); everyone sees the
 * declared zone drawn on the map and described in a labeled sheet.
 */
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import BaseMap, {
  type PlayerMarker,
  type BusStop,
  type AskedFromMarker,
  type ThermometerVector,
} from './BaseMap.vue'
import { useZone, type BusStopLike } from '@/composables/useZone'
import { useSync } from '@/composables/useSync'
import { useGeolocation } from '@/composables/useGeolocation'
import { useShading } from '@/composables/useShading'
import { useVectorShades, type LatLng } from '@/composables/useVectorShades'
import { useThermometerDraft, isSpanOffTarget } from '@/composables/useThermometerDraft'
import { useQuestionCurseSync } from '@/composables/useQuestionCurseSync'
import { useQuestionStore } from '@/stores/questionStore'
import { getCategoryById, QuestionCategoryId, GameSize } from '@/types/question'
import {
  DISTANCE_UNITS,
  DEFAULT_DISTANCE_UNIT,
  toMeters,
  formatMiles,
  type DistanceUnit,
} from '@/utils/distanceUnits'
import { QUARTER_MILE_M } from '@/services/sync/protocol'
import { distanceMeters } from '@jet-lag-stillwater/shared'
import poiGeo from '../assets/map/stillwater-poi.json'

const props = withDefaults(
  defineProps<{
    /**
     * Question id whose thermometer placement tool should be armed on mount
     * (THERMO-001). Set by `GamePlayView` when the seeker confirms a thermometer
     * question or taps the thermo prompt, so they land on the map ready to tap
     * rather than having to find the "Place pins" button first.
     */
    autoPlaceVector?: string | null
    /**
     * Play area size (THERMO-003). Only used when this panel asks a staged
     * thermometer question, to derive a response deadline matching the window
     * the timers display.
     */
    gameSize?: GameSize
  }>(),
  { autoPlaceVector: null, gameSize: GameSize.Small },
)

const emit = defineEmits<{
  /** The placement tool has been armed; the parent can drop its request. */
  vectorPlacementArmed: []
}>()

const { zone, hasZone, setFromBusStop } = useZone()
const sync = useSync()
const geo = useGeolocation()
const questionStore = useQuestionStore()
const { cells: shadedCells, shadeFreehand, autoShadeRadar, unshadeLocal } = useShading()
const vectorShades = useVectorShades()
const thermoDraft = useThermometerDraft()
const questionSync = useQuestionCurseSync()

const isHider = computed(() => sync.role.value === 'hider')
const isSeeker = computed(() => sync.role.value === 'seeker')

// Ref to BaseMap so tools can drop/clear the temporary placement pins it owns.
const baseMap = ref<InstanceType<typeof BaseMap> | null>(null)

// Manual freehand shading state (seeker tool).
const freehandActive = ref(false)
const undoStack = ref<string[]>([]) // last applied set of cells (for undo)

function toggleFreehand() {
  freehandActive.value = !freehandActive.value
  if (freehandActive.value) {
    radiusActive.value = false // one tool at a time
    lineActive.value = false
    thermoActive.value = false
  }
}

// ── Vector shade tools (MAP-010/011) share temp-pin placement + undo/clear ──
// Ids of vector shades this device committed, for order-independent undo.
const vectorUndo = ref<string[]>([])
// Placement mode / pin capacity depend on the active tool (radius=1, line=2,
// thermometer send=2 — issue #29).
const placementMode = computed(() => radiusActive.value || lineActive.value || thermoActive.value)
const maxPins = computed(() => (lineActive.value || thermoActive.value ? 2 : 1))
// Both two-pin tools are directional (start→end), so label the pins on the map
// (BUG-003) instead of making the seeker infer it from the panel hint text.
const pinLabels = computed(() => (lineActive.value || thermoActive.value ? ['S', 'E'] : []))

/** BaseMap reports the current temp pin(s); route them to the active tool. */
function onTempPins(pins: LatLng[]) {
  if (thermoActive.value) {
    // Write both at once — they share one draft object (THERMO-002).
    thermoDraft.setPoints(pins[0] ?? null, pins[1] ?? null)
  } else if (lineActive.value) {
    lineStart.value = pins[0] ?? null
    lineEnd.value = pins[1] ?? null
  } else {
    radiusPin.value = pins[0] ?? null
  }
}

// ── Radius shader (MAP-010): vector-shade a configurable disc, inside/outside ──
const radiusActive = ref(false)
// Radius as a value + unit (issue #28): default 0.5 miles — a common radar
// distance, and miles is the most common question unit, so a "25 mile radar"
// is a straight entry instead of a hand-conversion to feet.
const radiusValue = ref(0.5)
const radiusUnit = ref<DistanceUnit>(DEFAULT_DISTANCE_UNIT)
const radiusMode = ref<'inside' | 'outside'>('inside')
const radiusPin = ref<LatLng | null>(null) // temp placement pin (center)

function toggleRadiusTool() {
  radiusActive.value = !radiusActive.value
  if (radiusActive.value) {
    freehandActive.value = false
    lineActive.value = false
    thermoActive.value = false
  } else {
    radiusPin.value = null // leaving the tool clears the pending pin
  }
}

const canApplyRadius = computed(() => radiusActive.value && radiusPin.value !== null)

/** Commit the pending disc as a vector shade. */
function applyRadius() {
  if (!radiusPin.value) return
  const meters = toMeters(radiusValue.value, radiusUnit.value)
  const id = vectorShades.addRadiusShade(
    { lat: radiusPin.value.lat, lng: radiusPin.value.lng },
    meters,
    radiusMode.value,
  )
  vectorUndo.value = [...vectorUndo.value, id]
  radiusPin.value = null // ready to place the next one
}

// ── Line (thermometer) shader (MAP-011): shade one side of the perpendicular ──
const lineActive = ref(false)
const lineSide = ref<'toward' | 'away'>('away') // 'away' = colder half (behind start)
const lineStart = ref<LatLng | null>(null)
const lineEnd = ref<LatLng | null>(null)

function toggleLineTool() {
  lineActive.value = !lineActive.value
  if (lineActive.value) {
    freehandActive.value = false
    radiusActive.value = false
    thermoActive.value = false
  } else {
    lineStart.value = null
    lineEnd.value = null
  }
}

// Both pins are needed to define the perpendicular.
const canApplyLine = computed(
  () => lineActive.value && lineStart.value !== null && lineEnd.value !== null,
)

// ── Rule-out prefill (THERMO-005) ────────────────────────────────────────────
// After a thermometer answer the seeker rules out one half of the map. The
// geometry is already known — they submitted it with the question — so making
// them re-tap both pins in the Rule out tool was pure re-entry. The SIDE choice
// stays explicit: only the seeker knows which half the answer eliminates, and
// guessing it for them would silently corrupt their map.

/** The most recent answered thermometer question that carries a vector. */
/**
 * Whether a line shade has already been committed for this exact start→end
 * pair, i.e. the seeker has acted on that answer.
 *
 * Derived from the PERSISTED shades rather than tracked in a local ref: the
 * prompt has to stay dismissed across a refresh, and the shade the seeker
 * applied is already the durable record of that decision. A parallel in-memory
 * list would resurrect the prompt on every reload.
 */
function hasShadeFor(v: { start: LatLng; end: LatLng }): boolean {
  return vectorShades.shades.value.some(
    (s) =>
      s.kind === 'line' &&
      s.start.lat === v.start.lat &&
      s.start.lng === v.start.lng &&
      s.end.lat === v.end.lat &&
      s.end.lng === v.end.lng,
  )
}

const answeredThermometer = computed(() => {
  if (!isSeeker.value) return null
  const asked = questionStore.askedQuestions
  for (let i = asked.length - 1; i >= 0; i--) {
    const q = asked[i]!
    if (q.categoryId !== QuestionCategoryId.Thermometer) continue
    if (!q.thermometerVector || !q.answer) continue
    // Already ruled out from — don't keep offering it (and don't keep the panel
    // sitting on top of the tools beneath it).
    if (hasShadeFor(q.thermometerVector)) return null
    return q
  }
  return null
})

/** Load the answered question's submitted points into the Rule out tool. */
function ruleOutFromThermometer() {
  const q = answeredThermometer.value
  if (!q?.thermometerVector) return
  freehandActive.value = false
  radiusActive.value = false
  thermoActive.value = false
  lineActive.value = true
  lineStart.value = { ...q.thermometerVector.start }
  lineEnd.value = { ...q.thermometerVector.end }
}

/** Commit the chosen half-plane as a vector shade. */
function applyLine() {
  if (!lineStart.value || !lineEnd.value) return
  const id = vectorShades.addLineShade(
    { lat: lineStart.value.lat, lng: lineStart.value.lng },
    { lat: lineEnd.value.lat, lng: lineEnd.value.lng },
    lineSide.value,
  )
  vectorUndo.value = [...vectorUndo.value, id]
  lineStart.value = null
  lineEnd.value = null
}

// ── Thermometer send-vector tool (issue #29): the seeker places START + END
// pins for a pending thermometer question and sends them to the hider. Distinct
// from the seeker's own line-shading tool (which is a local deduction aid).
const thermoActive = ref(false)
// Backed by the shared draft (THERMO-002) rather than local refs: this component
// is v-if-unmounted on every tab switch, and the seeker is expected to hop back
// to the Questions tab to submit. Local refs would lose the placed points.
const thermoStart = computed({
  get: () => thermoDraft.start.value,
  set: (v: LatLng | null) => thermoDraft.setPoints(v, thermoDraft.end.value),
})
const thermoEnd = computed({
  get: () => thermoDraft.end.value,
  set: (v: LatLng | null) => thermoDraft.setPoints(thermoDraft.start.value, v),
})

/**
 * The thermometer question awaiting a travel vector, if any (drives the send
 * panel).
 *
 * THERMO-002: this deliberately covers an ALREADY-ANSWERED question as well as a
 * pending one. The hider can answer before the seeker finishes placing pins, and
 * `questionStore.setThermometerVector` supports stamping either — but this used
 * to require the question still be pending, so `GamePlayView`'s prompt (which
 * nags about the latest answered vector-less thermometer) sent the seeker to a
 * map with no panel on it. Mirrors that prompt's selection exactly: the pending
 * question first, else the LATEST answered thermometer still missing a vector.
 */
const pendingThermometer = computed(() => {
  if (!isSeeker.value) return null
  const p = questionStore.pendingQuestion
  if (p?.categoryId === QuestionCategoryId.Thermometer) {
    return p.thermometerVector ? null : p
  }
  const asked = questionStore.askedQuestions
  for (let i = asked.length - 1; i >= 0; i--) {
    const q = asked[i]!
    if (q.categoryId !== QuestionCategoryId.Thermometer) continue
    return q.thermometerVector ? null : q
  }
  return null
})

/**
 * A thermometer question the seeker has confirmed in the ask modal but which has
 * NOT been asked yet (THERMO-002) — it is waiting on its travel points. Lives in
 * the shared draft so the Questions tab can submit it too.
 */
const stagedThermometer = computed(() => thermoDraft.questionId.value)

/** The question id the thermo panel is currently working on, staged or asked. */
const thermoQuestionId = computed(
  () => stagedThermometer.value ?? pendingThermometer.value?.questionId ?? null,
)

/** Whether to show the thermo panel at all. */
const showThermoPanel = computed(() => isSeeker.value && thermoQuestionId.value !== null)

/** True while the panel is working on a question that has not been asked yet. */
const isStagedThermometer = computed(
  () => stagedThermometer.value !== null && stagedThermometer.value === thermoQuestionId.value,
)

/** The target travel distance (metres) for the question awaiting a vector. */
const thermoTargetMeters = computed(() => {
  const id = thermoQuestionId.value
  if (!id) return null
  return questionStore.getQuestionById(id)?.travelDistanceMeters ?? null
})

/** How far apart the placed pins actually are, once both are down. */
const thermoMeasuredMeters = computed(() => thermoDraft.spanMeters.value)

/** Advisory only — sending is never blocked (see `isSpanOffTarget`). */
const thermoDistanceOff = computed(() =>
  isSpanOffTarget(thermoMeasuredMeters.value, thermoTargetMeters.value),
)

function toggleThermoTool() {
  thermoActive.value = !thermoActive.value
  if (thermoActive.value) {
    freehandActive.value = false
    radiusActive.value = false
    lineActive.value = false
  } else {
    thermoStart.value = null
    thermoEnd.value = null
  }
}

const canSendThermo = computed(
  () => thermoQuestionId.value !== null && thermoStart.value !== null && thermoEnd.value !== null,
)

/**
 * Arm the placement tool when the parent routes here for a specific thermometer
 * question (THERMO-001). `immediate` matters: the Map tab is only mounted when
 * it's the active tab, so by the time this component exists the request has
 * usually already been made and a change-only watcher would never fire.
 *
 * The request is acknowledged upward so it isn't replayed the next time the
 * seeker opens the map — re-entering placement mode unbidden would clear pins
 * they had already positioned.
 */
watch(
  () => props.autoPlaceVector,
  (questionId) => {
    if (!questionId) return
    // The question may be STAGED (confirmed in the modal but not yet asked —
    // THERMO-002) or already asked (a re-ask, or one still awaiting its vector).
    // Only the former needs staging; either way we arm the tool.
    if (pendingThermometer.value?.questionId !== questionId) {
      const q = questionStore.getQuestionById(questionId)
      if (q?.categoryId !== QuestionCategoryId.Thermometer) return
      thermoDraft.stage(questionId)
    }
    freehandActive.value = false
    radiusActive.value = false
    lineActive.value = false
    thermoActive.value = true
    emit('vectorPlacementArmed')
  },
  { immediate: true },
)

/**
 * Submit the placed start→end points.
 *
 * For a STAGED question (THERMO-002) this asks the question with the vector
 * attached, so the hider's first sight of it already carries the travel arrow.
 * For a question that was already asked — a re-ask, or one the hider answered
 * before the seeker finished placing pins — this stamps the vector on it as
 * before (broadcasts `question.vector`).
 */
function sendThermometerVector() {
  const id = thermoQuestionId.value
  if (!id || !thermoStart.value || !thermoEnd.value) return
  const start = { lat: thermoStart.value.lat, lng: thermoStart.value.lng }
  const end = { lat: thermoEnd.value.lat, lng: thermoEnd.value.lng }

  if (stagedThermometer.value === id) {
    const res = questionSync.askQuestion(id, { start, end }, props.gameSize)
    // A rejected ask (e.g. something else went pending in the meantime) keeps
    // the staged question and the placed pins so the seeker can retry.
    if (!res.success) return
  } else {
    questionSync.setThermometerVector(id, start, end)
  }

  thermoDraft.discard()
  thermoActive.value = false
  baseMap.value?.clearTempPins()
}

/** Abandon a staged thermometer question without asking it (THERMO-002). */
function cancelStagedThermometer() {
  thermoDraft.discard()
  thermoActive.value = false
  baseMap.value?.clearTempPins()
}

/**
 * Clear the placed start/end pins so the seeker can re-place them before sending
 * (issue #29): recovers from a misplaced tap. Stays in placement mode so a fresh
 * tap drops a new pin immediately.
 */
function clearThermoPins() {
  // Points only — the staged question survives so the seeker can re-place
  // without re-selecting the question (that's what Cancel is for).
  thermoDraft.clearPoints()
  baseMap.value?.clearTempPins()
}

const canClearThermo = computed(() => thermoStart.value !== null || thermoEnd.value !== null)

/** Undo the most recent vector shade this device added. */
function undoVector() {
  const last = vectorUndo.value[vectorUndo.value.length - 1]
  if (!last) return
  vectorShades.removeShade(last)
  vectorUndo.value = vectorUndo.value.slice(0, -1)
}

const canUndoVector = computed(() => vectorUndo.value.length > 0)

/** Clear all vector shades (this device's local set). */
function clearVector() {
  vectorShades.clearShades()
  vectorUndo.value = []
}

/** Auto-shade from the most recent ¼-mile radar "no" relative to our position. */
function autoShade() {
  const pos = geo.ownPosition.value
  if (!pos) return
  // Track the exact cells added (not a slice of the server-unioned set, whose
  // order/length aren't an append-only log) so undo removes only these.
  undoStack.value = autoShadeRadar({ lat: pos.lat, lng: pos.lng }, 0.5, false)
}

/** Apply a freehand path (called by the map drawing handler). */
function applyFreehand(points: { lat: number; lng: number }[]) {
  undoStack.value = shadeFreehand(points)
}

/** Undo the last shading action (client-local; see STORIES MAP-005). */
function undo() {
  if (undoStack.value.length) {
    unshadeLocal(undoStack.value)
    undoStack.value = []
  }
}
const canUndo = computed(() => undoStack.value.length > 0)

defineExpose({ applyFreehand })

// End-game breach (MAP-006): a seeker entered the hiding zone.
const isBreached = computed(() => sync.breachedSeekers.value.length > 0)

// BUG-002 (issue #35): the breach alert is the HIDER's private signal. A seeker
// who happens to walk through the zone must get no hint of it — the banner and
// the red pulsing circle would both hand them the hider's position.
// Fails closed: before the WS welcome lands `role` is null, and showing the
// banner in that window could leak to a seeker mid-reconnect.
const showBreach = computed(() => isBreached.value && isHider.value)

// The end-game transition deliberately does NOT live here (BUG-006, issue #38):
// this component is only mounted on the Map tab, so a breach arriving while the
// player was on any other tab was silently dropped. It now lives in the
// always-mounted GamePlayView.

// Build position markers from the synced positions + roster. The server already
// withholds the hider's position from seekers (SYNC-003), so a seeker's
// `positions` map simply won't contain the hider.
const markers = computed<PlayerMarker[]>(() => {
  const out: PlayerMarker[] = []
  const players = sync.players.value
  for (const [playerId, pos] of sync.positions.value) {
    const p = players.find((pl) => pl.id === playerId)
    out.push({
      id: playerId,
      name: p?.name ?? 'Player',
      role: p?.role ?? 'seeker',
      pos,
      isSelf: false,
    })
  }
  // Add own position (from geolocation) if we have it.
  const self = sync.self.value
  if (self && geo.ownPosition.value) {
    out.push({
      id: self.id,
      name: self.name,
      role: self.role,
      pos: geo.ownPosition.value,
      isSelf: true,
    })
  }
  return out
})

// Ask-time position pins (MAP-009): where a seeker was when they asked. Shown to
// the HIDER only — it's the seeker's position (synced via the question relay),
// which is context for answering, not something the seeker needs re-shown. Covers
// the pending question plus any answered questions that carry an ask-time
// position, so the hider keeps the picture of what recent answers were measured
// against. Keyed by question id for stable reconciliation.
const askedFromMarkers = computed<AskedFromMarker[]>(() => {
  if (!isHider.value) return []
  const out: AskedFromMarker[] = []
  const seen = new Set<string>()
  const add = (q: {
    questionId: string
    categoryId: string
    askedFrom?: { lat: number; lng: number }
  }) => {
    if (!q.askedFrom || seen.has(q.questionId)) return
    seen.add(q.questionId)
    const cat = getCategoryById(q.categoryId as never)
    out.push({
      id: q.questionId,
      lat: q.askedFrom.lat,
      lng: q.askedFrom.lng,
      label: cat ? `${cat.name} asked here` : 'Asked here',
    })
  }
  if (questionStore.pendingQuestion) add(questionStore.pendingQuestion)
  for (const q of questionStore.askedQuestions) add(q)
  return out
})

// Thermometer travel vectors (issue #29): the seeker's start→end pins for a
// thermometer question, shown to the HIDER only (it's the seeker's measurement,
// context for judging hotter/colder). Covers the pending question plus any
// answered ones that carry a vector. Keyed by question id for stable
// reconciliation.
const thermometerVectors = computed<ThermometerVector[]>(() => {
  if (!isHider.value) return []
  const out: ThermometerVector[] = []
  const seen = new Set<string>()
  const add = (q: { questionId: string; thermometerVector?: { start: LatLng; end: LatLng } }) => {
    if (!q.thermometerVector || seen.has(q.questionId)) return
    seen.add(q.questionId)
    const question = questionStore.getQuestionById(q.questionId)
    // Label from the question's numeric distance (THERMO-001) rather than a
    // second prose regex — same source as the tile badge and the ask briefing.
    const distance =
      question?.travelDistanceMeters === undefined
        ? undefined
        : formatMiles(question.travelDistanceMeters)
    out.push({
      id: q.questionId,
      start: q.thermometerVector.start,
      end: q.thermometerVector.end,
      label: distance ? `Thermometer ${distance}` : 'Thermometer',
    })
  }
  if (questionStore.pendingQuestion) add(questionStore.pendingQuestion)
  for (const q of questionStore.askedQuestions) add(q)
  return out
})

onMounted(() => geo.start())
onBeforeUnmount(() => geo.stop())

// Bus stops the hider can choose as the zone center.
const busStops = computed<BusStopLike[]>(() =>
  (
    poiGeo.features as Array<{
      properties: { kind: string; name?: string | null }
      geometry: { coordinates: number[] }
    }>
  )
    .filter((f) => f.properties.kind === 'bus-stop')
    .map((f) => ({
      lng: f.geometry.coordinates[0]!,
      lat: f.geometry.coordinates[1]!,
      name: f.properties.name ?? null,
    })),
)

const radiusMiles = computed(() => (zone.value ? (zone.value.radiusM / 1609.34).toFixed(2) : null))

// Indices of bus stops within end-game range (¼ mi) of the hider's current GPS.
// These are highlighted on the map: if declared, the hider stands inside their
// own zone. Empty when we have no fix or aren't the hider.
const inRangeStopIndices = computed<number[]>(() => {
  const pos = geo.ownPosition.value
  if (!pos || !isHider.value) return []
  const out: number[] = []
  busStops.value.forEach((stop, i) => {
    if (distanceMeters(pos.lat, pos.lng, stop.lat, stop.lng) <= QUARTER_MILE_M) out.push(i)
  })
  return out
})

// GPS status for the "you" dot (MAP-008): surfaces WHY the dot is missing so a
// silent geolocation failure (denied permission, insecure origin, timeout) is
// visible instead of just an absent marker. Null message = healthy/have a fix.
const gpsStatus = computed<string | null>(() => {
  if (geo.ownPosition.value) return null // have a fix — dot is drawn
  if (geo.error.value) return geo.error.value // permission denied / unavailable
  return 'Locating you…' // started, waiting for the first fix
})

function pickStop(event: Event) {
  const idx = Number((event.target as HTMLSelectElement).value)
  const stop = busStops.value[idx]
  if (stop) setFromBusStop(stop)
}

/** A stop was tapped + confirmed on the map (MAP-007). */
function pickStopFromMap(stop: BusStop) {
  setFromBusStop(stop)
}
</script>

<template>
  <div class="map-panel">
    <!-- End-game breach alert (MAP-006): announced for screen readers.
         Hider-only (BUG-002) — see `showBreach`. -->
    <div
      v-if="showBreach"
      data-testid="breach-banner"
      class="breach-banner"
      role="alert"
      aria-live="assertive"
    >
      ⚠️ Seekers in your zone — end game triggered!
    </div>

    <!-- GPS status (MAP-008): tells the player why their "you" dot is missing,
         rather than failing silently. Hidden once a fix arrives. -->
    <div
      v-if="gpsStatus"
      data-testid="gps-status"
      class="gps-status"
      :class="{ 'gps-status-error': !!geo.error.value }"
      role="status"
      aria-live="polite"
    >
      <span class="gps-status-dot" aria-hidden="true"></span>
      {{ gpsStatus }}
    </div>

    <BaseMap
      ref="baseMap"
      :zone="isSeeker ? null : zone"
      :markers="markers"
      :breached="showBreach"
      :shaded-cells="shadedCells"
      :bus-stops="isHider ? busStops : []"
      :in-range-stop-indices="inRangeStopIndices"
      :stops-pickable="isHider"
      :asked-from-markers="askedFromMarkers"
      :thermometer-vectors="thermometerVectors"
      :vector-shades="vectorShades.shades.value"
      :placement-mode="placementMode"
      :max-pins="maxPins"
      :pin-labels="pinLabels"
      @pick-stop="pickStopFromMap"
      @temp-pins-change="onTempPins"
    />

    <!-- Seeker shading toolbar (MAP-005): all controls have text labels. -->
    <div
      v-if="isSeeker"
      class="shade-toolbar"
      data-testid="shade-toolbar"
      role="group"
      aria-label="Shading tools"
    >
      <button
        type="button"
        class="shade-btn"
        :class="{ 'shade-btn-active': freehandActive }"
        data-testid="shade-freehand-btn"
        :aria-pressed="freehandActive"
        title="Freehand shade — draw to rule out an area"
        @click="toggleFreehand"
      >
        ✎ <span class="shade-btn-label">Freehand</span>
      </button>
      <button
        type="button"
        class="shade-btn"
        data-testid="shade-auto-btn"
        title="Auto-shade ½-mile disc around me from a Radar 'no'"
        @click="autoShade"
      >
        ◎ <span class="shade-btn-label">Auto-shade</span>
      </button>
      <button
        type="button"
        class="shade-btn"
        :class="{ 'shade-btn-active': radiusActive }"
        data-testid="shade-radius-btn"
        :aria-pressed="radiusActive"
        title="Radius shade — drop a pin and shade a circle from a Radar answer"
        @click="toggleRadiusTool"
      >
        ⊙ <span class="shade-btn-label">Radius</span>
      </button>
      <button
        type="button"
        class="shade-btn"
        :class="{ 'shade-btn-active': lineActive }"
        data-testid="shade-line-btn"
        :aria-pressed="lineActive"
        title="Rule-out shade (just for you) — shade the half of the map a hotter/colder answer eliminates. Not sent to the hider."
        @click="toggleLineTool"
      >
        ⇥ <span class="shade-btn-label">Rule out</span>
      </button>
      <button
        type="button"
        class="shade-btn"
        data-testid="shade-undo-btn"
        :disabled="!canUndo"
        title="Undo the last shading action"
        @click="undo"
      >
        ↺ <span class="shade-btn-label">Undo</span>
      </button>
    </div>

    <!-- Radius shader control panel (MAP-010): shown while the tool is active. -->
    <div
      v-if="isSeeker && radiusActive"
      class="radius-panel"
      data-testid="radius-panel"
      role="group"
      aria-label="Radius shade options"
    >
      <p class="radius-panel-hint" data-testid="radius-hint">
        {{
          radiusPin
            ? 'Pin placed. Adjust the radius, then apply.'
            : 'Tap the map to place the center pin.'
        }}
      </p>
      <label class="radius-field">
        <span>Radius</span>
        <div class="radius-field-inputs">
          <input
            v-model.number="radiusValue"
            type="number"
            min="0"
            step="any"
            inputmode="decimal"
            data-testid="radius-input"
            class="radius-input"
            aria-label="Radius value"
          />
          <select
            v-model="radiusUnit"
            data-testid="radius-unit"
            class="radius-unit-select"
            aria-label="Radius unit"
          >
            <option v-for="u in DISTANCE_UNITS" :key="u.id" :value="u.id">{{ u.label }}</option>
          </select>
        </div>
      </label>
      <div class="radius-mode" role="radiogroup" aria-label="Shade inside or outside">
        <button
          type="button"
          class="radius-mode-btn"
          :class="{ 'radius-mode-active': radiusMode === 'inside' }"
          :aria-pressed="radiusMode === 'inside'"
          data-testid="radius-mode-inside"
          title="Shade the disc (Radar miss / not within)"
          @click="radiusMode = 'inside'"
        >
          Inside
        </button>
        <button
          type="button"
          class="radius-mode-btn"
          :class="{ 'radius-mode-active': radiusMode === 'outside' }"
          :aria-pressed="radiusMode === 'outside'"
          data-testid="radius-mode-outside"
          title="Shade everything outside the disc (Radar hit / within)"
          @click="radiusMode = 'outside'"
        >
          Outside
        </button>
      </div>
      <div class="radius-actions">
        <button
          type="button"
          class="radius-apply"
          data-testid="radius-apply-btn"
          :disabled="!canApplyRadius"
          @click="applyRadius"
        >
          Apply
        </button>
        <button
          type="button"
          class="radius-clear"
          data-testid="vector-undo-btn"
          :disabled="!canUndoVector"
          title="Undo the last radius/line shade"
          @click="undoVector"
        >
          Undo
        </button>
        <button
          type="button"
          class="radius-clear"
          data-testid="vector-clear-btn"
          :disabled="!canUndoVector"
          title="Clear all radius/line shades"
          @click="clearVector"
        >
          Clear
        </button>
      </div>
    </div>

    <!-- Rule-out shader control panel (MAP-011). A PRIVATE deduction aid: it
         shades the half of the map a hotter/colder answer eliminates. Distinct
         from the thermometer send panel below, which transmits to the hider
         (BUG-005). -->
    <div
      v-if="isSeeker && lineActive"
      class="radius-panel"
      data-testid="line-panel"
      role="group"
      aria-label="Rule-out shade options"
    >
      <p class="radius-panel-hint" data-testid="line-hint">
        {{
          !lineStart
            ? 'Tap to place the START pin (where you took the reading).'
            : !lineEnd
              ? 'Tap to place the END pin (the direction you traveled).'
              : 'Pick which side the answer ruled out, then apply.'
        }}
      </p>
      <div class="radius-mode" role="radiogroup" aria-label="Shade which half-plane">
        <button
          type="button"
          class="radius-mode-btn"
          :class="{ 'radius-mode-active': lineSide === 'away' }"
          :aria-pressed="lineSide === 'away'"
          data-testid="line-side-away"
          title="Shade the half BEHIND the start pin (away from travel)"
          @click="lineSide = 'away'"
        >
          Behind start
        </button>
        <button
          type="button"
          class="radius-mode-btn"
          :class="{ 'radius-mode-active': lineSide === 'toward' }"
          :aria-pressed="lineSide === 'toward'"
          data-testid="line-side-toward"
          title="Shade the half TOWARD the end pin (direction of travel)"
          @click="lineSide = 'toward'"
        >
          Toward end
        </button>
      </div>
      <div class="radius-actions">
        <button
          type="button"
          class="radius-apply"
          data-testid="line-apply-btn"
          :disabled="!canApplyLine"
          @click="applyLine"
        >
          Apply
        </button>
        <button
          type="button"
          class="radius-clear"
          data-testid="line-undo-btn"
          :disabled="!canUndoVector"
          title="Undo the last radius/line shade"
          @click="undoVector"
        >
          Undo
        </button>
        <button
          type="button"
          class="radius-clear"
          data-testid="line-clear-btn"
          :disabled="!canUndoVector"
          title="Clear all radius/line shades"
          @click="clearVector"
        >
          Clear
        </button>
      </div>
    </div>

    <!-- Thermometer send-vector panel (issue #29). Shown to the seeker while a
         thermometer question is pending: place start + end pins and send the
         travel vector to the hider. -->
    <!--
      Rule-out prefill (THERMO-005): the answered question already carries the
      points, so offer to load them rather than making the seeker re-tap.
    -->
    <div
      v-if="answeredThermometer && !lineActive"
      class="radius-panel"
      data-testid="thermo-ruleout-prompt"
      role="group"
      aria-label="Rule out from the thermometer answer"
    >
      <p class="radius-panel-hint">
        Hider answered <strong>{{ answeredThermometer.answer }}</strong
        >. Rule out the half of the map that eliminates.
      </p>
      <div class="radius-actions">
        <button
          type="button"
          class="radius-apply"
          data-testid="thermo-ruleout-btn"
          title="Load the submitted points into the Rule out tool"
          @click="ruleOutFromThermometer"
        >
          Rule out half
        </button>
      </div>
    </div>

    <div
      v-if="showThermoPanel"
      class="radius-panel"
      data-testid="thermo-panel"
      role="group"
      aria-label="Thermometer travel vector"
    >
      <p class="radius-panel-hint" data-testid="thermo-hint">
        {{
          !thermoActive
            ? 'Send your start + end pins so the hider can judge hotter/colder.'
            : !thermoStart
              ? 'Tap the map to place your START pin (where you began).'
              : !thermoEnd
                ? 'Tap the map to place your END pin (where you traveled to).'
                : isStagedThermometer
                  ? 'Both pins placed — drag to adjust, then ask the question.'
                  : 'Both pins placed — drag to adjust, Clear to redo, or send.'
        }}
      </p>

      <!--
        Distance feedback (THERMO-002): the question names a travel distance, so
        show the target and what the seeker has actually placed. The warning is
        advisory only — "Send to hider" stays enabled either way.
      -->
      <p v-if="thermoTargetMeters !== null" class="thermo-distance">
        <span data-testid="thermo-target">Target: {{ formatMiles(thermoTargetMeters) }}</span>
        <span v-if="thermoMeasuredMeters !== null" data-testid="thermo-measured">
          · Placed: {{ formatMiles(thermoMeasuredMeters) }}
        </span>
      </p>
      <p
        v-if="thermoDistanceOff"
        class="thermo-distance-warning"
        data-testid="thermo-distance-warning"
        role="status"
      >
        ⚠️ That's not close to the {{ formatMiles(thermoTargetMeters!) }} this question asks for.
        You can still send it.
      </p>
      <div class="radius-actions">
        <button
          type="button"
          class="radius-mode-btn"
          :class="{ 'radius-mode-active': thermoActive }"
          :aria-pressed="thermoActive"
          data-testid="thermo-place-btn"
          title="Place the start and end pins on the map"
          @click="toggleThermoTool"
        >
          {{ thermoActive ? 'Placing…' : 'Place pins' }}
        </button>
        <button
          type="button"
          class="radius-clear"
          data-testid="thermo-clear-btn"
          :disabled="!canClearThermo"
          title="Clear the placed pins and start over"
          @click="clearThermoPins"
        >
          Clear
        </button>
        <button
          v-if="isStagedThermometer"
          type="button"
          class="radius-clear"
          data-testid="thermo-cancel-btn"
          title="Abandon this question without asking it"
          @click="cancelStagedThermometer"
        >
          Cancel
        </button>
        <button
          type="button"
          class="radius-apply"
          data-testid="thermo-send-btn"
          :disabled="!canSendThermo"
          :title="
            isStagedThermometer
              ? 'Ask the question with these points'
              : 'Send the travel vector to the hider'
          "
          @click="sendThermometerVector"
        >
          {{ isStagedThermometer ? 'Ask question' : 'Send to hider' }}
        </button>
      </div>
    </div>

    <!-- Hiding-zone sheet (labeled). Hider-only: the zone is the hider's secret,
         so a seeker never sees its center/radius (defense-in-depth — the server
         also withholds the zone coords from seekers). -->
    <section v-if="!isSeeker" class="zone-sheet" data-testid="zone-sheet" aria-label="Hiding zone">
      <h3 class="zone-sheet-title">Hiding Zone</h3>

      <template v-if="hasZone">
        <p class="zone-sheet-row">
          <span class="zone-sheet-key">Center:</span>
          <span data-testid="zone-center">{{ zone?.label ?? 'Chosen bus stop' }}</span>
        </p>
        <p class="zone-sheet-row">
          <span class="zone-sheet-key">Radius:</span>
          <span data-testid="zone-radius"
            >¼ mi ({{ zone?.radiusM }} m{{ radiusMiles ? `, ${radiusMiles} mi` : '' }})</span
          >
        </p>
      </template>
      <p v-else class="zone-sheet-empty" data-testid="zone-empty">No hiding zone set yet.</p>

      <!-- Hider-only: pick a bus stop to declare the zone. Tapping a stop on the
           map is the primary flow (MAP-007); this dropdown is a fallback. -->
      <div v-if="isHider" class="zone-picker">
        <p class="zone-picker-hint" data-testid="zone-pick-hint">
          Tap a bus stop on the map to set your zone.
          <template v-if="inRangeStopIndices.length">
            {{ inRangeStopIndices.length }} highlighted stop{{
              inRangeStopIndices.length === 1 ? ' is' : 's are'
            }}
            within range of you now.
          </template>
        </p>
        <label class="zone-picker-label" for="zone-stop-select">Or choose by name (bus stop)</label>
        <select
          id="zone-stop-select"
          data-testid="zone-stop-select"
          class="zone-picker-select"
          @change="pickStop"
        >
          <option value="" disabled selected>Choose a bus stop…</option>
          <option v-for="(stop, i) in busStops" :key="i" :value="i">
            {{ stop.name ?? `Bus stop ${i + 1}` }}
          </option>
        </select>
      </div>
    </section>
  </div>
</template>

<style scoped>
.map-panel {
  position: relative;
  width: 100%;
  height: 100%;
}
.shade-toolbar {
  position: absolute;
  right: 10px;
  bottom: 10px;
  z-index: 600;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.shade-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 40px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--color-ui-border, #475569);
  background: rgba(30, 41, 59, 0.92);
  color: var(--color-ui-text-primary, #f8fafc);
  font-size: 0.82rem;
  cursor: pointer;
}
.shade-btn-active {
  border-color: var(--color-brand-cyan, #00aaff);
  box-shadow: 0 0 0 2px rgba(0, 170, 255, 0.35);
}
.shade-btn-label {
  font-weight: 600;
}
/* Radius shader control panel (MAP-010). Bottom-right, clear of the toolbar
   (which sits at bottom: 10px) — stacked just above it. Mobile-friendly at
   320px: a compact card. */
.radius-panel {
  position: absolute;
  right: 10px;
  bottom: 210px;
  z-index: 600;
  width: 190px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: rgba(15, 23, 42, 0.92);
  border: 1px solid var(--color-ui-border, #475569);
  border-radius: 10px;
  padding: 10px;
  color: var(--color-ui-text-primary, #f8fafc);
  font-size: 0.8rem;
}
.radius-panel-hint {
  margin: 0;
  font-size: 0.72rem;
  line-height: 1.35;
  color: var(--color-ui-text-secondary, #94a3b8);
}
/* Thermometer distance feedback (THERMO-002). */
.thermo-distance {
  margin: 0;
  font-size: 0.72rem;
  line-height: 1.35;
  color: var(--color-ui-text-primary, #f8fafc);
  font-variant-numeric: tabular-nums;
}
.thermo-distance-warning {
  margin: 0;
  font-size: 0.72rem;
  line-height: 1.35;
  color: #fbbf24;
}
.radius-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.radius-field-inputs {
  display: flex;
  gap: 6px;
}
.radius-input {
  flex: 1;
  min-width: 0;
  min-height: 36px;
  border-radius: 6px;
  border: 1px solid var(--color-ui-border, #475569);
  background: var(--color-ui-bg, #0f172a);
  color: inherit;
  padding: 0 8px;
  font-size: 0.85rem;
}
.radius-unit-select {
  min-height: 36px;
  border-radius: 6px;
  border: 1px solid var(--color-ui-border, #475569);
  background: var(--color-ui-bg, #0f172a);
  color: inherit;
  padding: 0 6px;
  font-size: 0.85rem;
}
.radius-mode {
  display: flex;
  gap: 6px;
}
.radius-mode-btn {
  flex: 1;
  min-height: 34px;
  border-radius: 6px;
  border: 1px solid var(--color-ui-border, #475569);
  background: rgba(30, 41, 59, 0.9);
  color: inherit;
  font-size: 0.78rem;
  cursor: pointer;
}
.radius-mode-active {
  border-color: var(--color-brand-cyan, #00aaff);
  box-shadow: 0 0 0 2px rgba(0, 170, 255, 0.35);
}
.radius-actions {
  display: flex;
  gap: 6px;
}
.radius-apply,
.radius-clear {
  flex: 1;
  min-height: 36px;
  border-radius: 6px;
  border: none;
  font-size: 0.78rem;
  font-weight: 600;
  cursor: pointer;
}
.radius-apply {
  background: var(--color-brand-cyan, #00aaff);
  color: #06263a;
}
.radius-clear {
  background: rgba(51, 65, 85, 0.9);
  color: var(--color-ui-text-primary, #f8fafc);
  border: 1px solid var(--color-ui-border, #475569);
}
.radius-apply:disabled,
.radius-clear:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.breach-banner {
  position: absolute;
  left: 10px;
  right: 10px;
  top: 10px;
  z-index: 700;
  background: rgba(199, 62, 62, 0.95);
  border: 1px solid #ff8a8a;
  border-radius: 10px;
  padding: 10px 12px;
  color: #fff;
  font-weight: 700;
  font-size: 0.9rem;
  text-align: center;
  animation: breach-pulse 1.1s ease-in-out infinite;
}
@keyframes breach-pulse {
  0%,
  100% {
    box-shadow: 0 0 0 0 rgba(255, 80, 80, 0.6);
  }
  50% {
    box-shadow: 0 0 0 8px rgba(255, 80, 80, 0);
  }
}
/* GPS status pill (MAP-008): top-left, clear of the zone sheet (top-right) and
   the seeker toolbar (bottom). Shown only while there's no fix. */
.gps-status {
  position: absolute;
  left: 10px;
  top: 10px;
  z-index: 650;
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: 220px;
  background: rgba(15, 23, 42, 0.9);
  border: 1px solid var(--color-ui-border, #475569);
  border-radius: 999px;
  padding: 6px 12px;
  color: var(--color-ui-text-primary, #f8fafc);
  font-size: 0.78rem;
  line-height: 1.3;
}
.gps-status-error {
  border-color: #ff8a8a;
  background: rgba(120, 30, 30, 0.92);
}
.gps-status-dot {
  flex: 0 0 auto;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--color-brand-cyan, #00aaff);
  animation: gps-pulse 1.2s ease-in-out infinite;
}
.gps-status-error .gps-status-dot {
  background: #ff8a8a;
  animation: none;
}
@keyframes gps-pulse {
  0%,
  100% {
    opacity: 0.4;
  }
  50% {
    opacity: 1;
  }
}
.zone-sheet {
  position: absolute;
  right: 10px;
  top: 10px;
  z-index: 600;
  max-width: 240px;
  background: rgba(15, 23, 42, 0.9);
  border: 1px solid var(--color-ui-border, #475569);
  border-radius: 10px;
  padding: 10px 12px;
  color: var(--color-ui-text-primary, #f8fafc);
  font-size: 0.82rem;
  backdrop-filter: blur(4px);
}
.zone-sheet-title {
  margin: 0 0 6px;
  font-size: 0.8rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-ui-text-secondary, #94a3b8);
}
.zone-sheet-row {
  margin: 2px 0;
  display: flex;
  gap: 6px;
}
.zone-sheet-key {
  color: var(--color-ui-text-secondary, #94a3b8);
}
.zone-sheet-empty {
  margin: 2px 0;
  color: var(--color-ui-text-secondary, #94a3b8);
}
.zone-picker {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.zone-picker-hint {
  margin: 0;
  font-size: 0.72rem;
  line-height: 1.4;
  color: var(--color-ui-text-secondary, #94a3b8);
}
.zone-picker-label {
  font-size: 0.72rem;
  color: var(--color-ui-text-secondary, #94a3b8);
}
.zone-picker-select {
  min-height: 40px;
  border-radius: 8px;
  border: 1px solid var(--color-ui-border, #475569);
  background: var(--color-ui-bg, #0f172a);
  color: inherit;
  padding: 0 8px;
  font-size: 0.85rem;
}
</style>
