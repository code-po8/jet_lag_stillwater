import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/vue'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import MapPanel from '../MapPanel.vue'
import { useSync, __resetSyncSession } from '@/composables/useSync'
import { __resetQuestionCurseSync } from '@/composables/useQuestionCurseSync'
import { useVectorShades, __resetVectorShades } from '@/composables/useVectorShades'
import { __resetThermometerDraft } from '@/composables/useThermometerDraft'
import { useGameStore, GamePhase } from '@/stores/gameStore'
import { useQuestionStore } from '@/stores/questionStore'
import { QUARTER_MILE_M } from '@/services/sync/protocol'

// Stub the heavy Leaflet-based BaseMap; expose props + a button to fire pickStop.
vi.mock('../BaseMap.vue', () => ({
  default: {
    name: 'BaseMap',
    props: [
      'zone',
      'breached',
      'markers',
      'shadedCells',
      'busStops',
      'inRangeStopIndices',
      'stopsPickable',
      'askedFromMarkers',
      'thermometerVectors',
      'vectorShades',
      'placementMode',
      'maxPins',
      'pinLabels',
    ],
    emits: ['pickStop', 'tempPinsChange'],
    template: `<div
      data-testid="base-map-stub"
      :data-has-zone="String(!!zone)"
      :data-marker-count="(markers || []).length"
      :data-breached="String(!!breached)"
      :data-shaded="(shadedCells || []).length"
      :data-busstops="(busStops || []).length"
      :data-inrange="(inRangeStopIndices || []).join(',')"
      :data-pickable="String(!!stopsPickable)"
      :data-askedfrom="(askedFromMarkers || []).length"
      :data-askedfrom-label="(askedFromMarkers || []).map(m => m.label).join('|')"
      :data-thermo="(thermometerVectors || []).length"
      :data-thermo-label="(thermometerVectors || []).map(v => v.label).join('|')"
      :data-vectorshades="(vectorShades || []).length"
      :data-vectormode="(vectorShades || []).map(s => s.mode).join(',')"
      :data-placement="String(!!placementMode)"
      :data-maxpins="maxPins"
      :data-pinlabels="(pinLabels || []).join(',')"
    ><button
      data-testid="map-pick-first-stop"
      @click="busStops && busStops.length && $emit('pickStop', busStops[0], 0)"
    /><button
      data-testid="map-drop-pin"
      @click="$emit('tempPinsChange', [{ lat: 36.12, lng: -97.07 }])"
    /><button
      data-testid="map-drop-two-pins"
      @click="$emit('tempPinsChange', [{ lat: 36.12, lng: -97.07 }, { lat: 36.13, lng: -97.07 }])"
    /><button
      data-testid="map-drop-near-pins"
      @click="$emit('tempPinsChange', [{ lat: 36.12, lng: -97.07 }, { lat: 36.1272408, lng: -97.07 }])"
    /><button
      data-testid="map-drop-far-pins"
      @click="$emit('tempPinsChange', [{ lat: 36.12, lng: -97.07 }, { lat: 36.20, lng: -97.07 }])"
    /></div>`,
    // MapPanel calls baseMap.clearTempPins() via a template ref; the real one
    // drops the temp pins and emits an empty tempPinsChange. Mirror that.
    methods: {
      clearTempPins(this: { $emit: (event: string, ...args: unknown[]) => void }) {
        this.$emit('tempPinsChange', [])
      },
    },
  },
}))

// Geolocation is started by MapPanel; stub it so tests don't touch the browser
// API. `position`/`error` let a test drive the in-range computation and the GPS
// status pill (MAP-008).
const geoState = {
  position: null as null | { lat: number; lng: number; ts: number },
  error: null as string | null,
}
vi.mock('@/composables/useGeolocation', () => ({
  useGeolocation: () => ({
    ownPosition: {
      get value() {
        return geoState.position
      },
    },
    error: {
      get value() {
        return geoState.error
      },
    },
    start: vi.fn(),
    stop: vi.fn(),
  }),
}))

describe('MapPanel (MAP-004)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    __resetSyncSession()
    __resetQuestionCurseSync()
    __resetVectorShades()
    __resetThermometerDraft()
    geoState.position = null
    geoState.error = null
  })
  afterEach(() => {
    cleanup()
    __resetSyncSession()
    __resetQuestionCurseSync()
    __resetVectorShades()
    __resetThermometerDraft()
  })

  it('shows the zone sheet with an empty state initially', () => {
    render(MapPanel)
    expect(screen.getByTestId('zone-sheet')).toBeInTheDocument()
    expect(screen.getByTestId('zone-empty')).toBeInTheDocument()
  })

  it('shows zone center + radius once a zone is synced', async () => {
    const sync = useSync()
    sync.zone.value = { lat: 36.12, lng: -97.07, radiusM: QUARTER_MILE_M, label: 'Student Union' }
    render(MapPanel)
    await nextTick()
    expect(screen.getByTestId('zone-center')).toHaveTextContent('Student Union')
    expect(screen.getByTestId('zone-radius')).toHaveTextContent(/¼ mi/)
  })

  it('draws the zone on the map for the hider', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    sync.zone.value = { lat: 36.12, lng: -97.07, radiusM: QUARTER_MILE_M, label: 'Student Union' }
    render(MapPanel)
    await nextTick()
    expect(screen.getByTestId('base-map-stub').getAttribute('data-has-zone')).toBe('true')
  })

  it('never draws the zone on the map for a seeker (defense-in-depth)', async () => {
    // Even if a stale zone somehow reaches the seeker's sync state, the map must
    // not render it — the zone is the hider's secret.
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
    sync.zone.value = { lat: 36.12, lng: -97.07, radiusM: QUARTER_MILE_M, label: 'Student Union' }
    render(MapPanel)
    await nextTick()
    expect(screen.getByTestId('base-map-stub').getAttribute('data-has-zone')).toBe('false')
    // ...and the seeker never sees the zone sheet with its center/radius.
    expect(screen.queryByTestId('zone-sheet')).not.toBeInTheDocument()
  })

  it('shows the bus-stop picker only for the hider', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    render(MapPanel)
    await nextTick()
    expect(screen.getByTestId('zone-stop-select')).toBeInTheDocument()
  })

  it('does NOT show the picker for a seeker', async () => {
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
    render(MapPanel)
    await nextTick()
    expect(screen.queryByTestId('zone-stop-select')).not.toBeInTheDocument()
  })

  it('passes synced position markers to the map', async () => {
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
    sync.players.value = [{ id: 's2', name: 'Sam', role: 'seeker', isHost: false, connected: true }]
    sync.positions.value = new Map([['s2', { lat: 36.1, lng: -97.0, ts: 1 }]])

    render(MapPanel)
    await nextTick()
    const stub = screen.getByTestId('base-map-stub')
    // One marker for the other seeker (self has no geolocation in this stub).
    expect(stub.getAttribute('data-marker-count')).toBe('1')
  })

  it('shows no breach banner when no seeker has breached', () => {
    render(MapPanel)
    expect(screen.queryByTestId('breach-banner')).not.toBeInTheDocument()
  })

  it('shows the breach banner (alert) to the hider when a seeker enters the zone (MAP-006)', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    sync.breachedSeekers.value = ['s2']
    render(MapPanel)
    await nextTick()
    const banner = screen.getByTestId('breach-banner')
    expect(banner).toBeInTheDocument()
    expect(banner).toHaveAttribute('role', 'alert')
  })

  // BUG-006 (issue #38): the end-game transition deliberately does NOT live in
  // this component. MapPanel is only mounted on the Map tab, so owning the
  // transition here meant a breach arriving on any other tab was dropped and the
  // round never ended. It moved to the always-mounted GamePlayView — see
  // GamePlayBreachEndGame.spec.ts.
  it('does NOT own the end-game transition (it must not depend on the map tab)', async () => {
    const game = useGameStore()
    game.currentPhase = GamePhase.Seeking
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    render(MapPanel)
    await nextTick()
    sync.breachedSeekers.value = ['s2'] // breach arrives
    await nextTick()
    expect(game.currentPhase).toBe(GamePhase.Seeking)
  })

  it('passes breached=true to the map for the hider so the zone pulses red', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    sync.breachedSeekers.value = ['s2']
    render(MapPanel)
    await nextTick()
    expect(screen.getByTestId('base-map-stub').getAttribute('data-breached')).toBe('true')
  })

  // BUG-002 (issue #35): the breach alert is the hider's private signal. A seeker
  // who merely passes through the zone must get no hint that they are inside it,
  // or they'd learn the hider's position by accident.
  describe('breach alert is hider-only (BUG-002)', () => {
    it('does NOT show the breach banner to a seeker', async () => {
      const sync = useSync()
      sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
      sync.breachedSeekers.value = ['s1']
      render(MapPanel)
      await nextTick()
      expect(screen.queryByTestId('breach-banner')).not.toBeInTheDocument()
    })

    it('does NOT pass breached=true to a seeker map (no red pulsing zone)', async () => {
      const sync = useSync()
      sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
      sync.breachedSeekers.value = ['s1']
      render(MapPanel)
      await nextTick()
      expect(screen.getByTestId('base-map-stub').getAttribute('data-breached')).toBe('false')
    })

    it('does NOT show the breach banner before the role is known', async () => {
      // On a fresh load `self` is null until the WS welcome lands. Fail closed:
      // showing the banner during that window could leak to a seeker.
      const sync = useSync()
      sync.breachedSeekers.value = ['s2']
      render(MapPanel)
      await nextTick()
      expect(screen.queryByTestId('breach-banner')).not.toBeInTheDocument()
      expect(screen.getByTestId('base-map-stub').getAttribute('data-breached')).toBe('false')
    })

    // The companion assertion — that role gating doesn't block the phase change
    // for a seeker — now lives in GamePlayBreachEndGame.spec.ts, alongside the
    // watcher itself (BUG-006).
  })

  it('shows the shading toolbar (with text labels) for a seeker', async () => {
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
    render(MapPanel)
    await nextTick()
    const toolbar = screen.getByTestId('shade-toolbar')
    expect(toolbar).toBeInTheDocument()
    // Buttons carry visible text labels (not icon-only).
    expect(screen.getByTestId('shade-freehand-btn')).toHaveTextContent(/freehand/i)
    expect(screen.getByTestId('shade-auto-btn')).toHaveTextContent(/auto-shade/i)
    expect(screen.getByTestId('shade-undo-btn')).toHaveTextContent(/undo/i)
  })

  it('disables undo until a shading action has happened', async () => {
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
    render(MapPanel)
    await nextTick()
    expect(screen.getByTestId('shade-undo-btn')).toBeDisabled()
  })

  it('does NOT show the shading toolbar for a hider', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    render(MapPanel)
    await nextTick()
    expect(screen.queryByTestId('shade-toolbar')).not.toBeInTheDocument()
  })

  it('toggles freehand active state', async () => {
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
    render(MapPanel)
    await nextTick()
    const btn = screen.getByTestId('shade-freehand-btn')
    expect(btn.getAttribute('aria-pressed')).toBe('false')
    await fireEvent.click(btn)
    expect(btn.getAttribute('aria-pressed')).toBe('true')
  })

  it('renders synced ruled-out cells onto the map', async () => {
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
    sync.ruledOutCells.value = ['9yd8s', '9yd8t']
    render(MapPanel)
    await nextTick()
    // Toolbar present (seeker) and BaseMap stub receives the cells via prop.
    expect(screen.getByTestId('base-map-stub')).toBeInTheDocument()
  })

  it('sends a zone.set when the hider picks a bus stop', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    const sent: unknown[] = []
    sync.setZone = (z) => sent.push(z)

    render(MapPanel)
    await nextTick()
    const select = screen.getByTestId('zone-stop-select') as HTMLSelectElement
    // Pick the first bus stop option.
    await fireEvent.update(select, '0')

    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ radiusM: QUARTER_MILE_M })
  })

  // ── Map-based bus-stop picking (MAP-007) ──

  it('passes pickable bus stops to the map for the hider only', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    render(MapPanel)
    await nextTick()
    const stub = screen.getByTestId('base-map-stub')
    expect(stub.getAttribute('data-pickable')).toBe('true')
    expect(Number(stub.getAttribute('data-busstops'))).toBeGreaterThan(0)
  })

  it('does NOT pass pickable bus stops to a seeker', async () => {
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
    render(MapPanel)
    await nextTick()
    const stub = screen.getByTestId('base-map-stub')
    expect(stub.getAttribute('data-pickable')).toBe('false')
    expect(stub.getAttribute('data-busstops')).toBe('0')
  })

  it('highlights bus stops within ¼ mi of the hider GPS as in-range', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    // Sit essentially on top of the first bus stop (index 0 in the baked overlay).
    geoState.position = { lat: 36.1267339, lng: -97.0643939, ts: 1 }
    render(MapPanel)
    await nextTick()
    const inrange = screen.getByTestId('base-map-stub').getAttribute('data-inrange') ?? ''
    expect(inrange.split(',')).toContain('0')
  })

  it('reports no in-range stops when the hider is far from every stop', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    // Far outside Stillwater — nothing within ¼ mile.
    geoState.position = { lat: 40.0, lng: -100.0, ts: 1 }
    render(MapPanel)
    await nextTick()
    expect(screen.getByTestId('base-map-stub').getAttribute('data-inrange')).toBe('')
  })

  it('sends a zone.set when the hider picks a stop from the map', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    const sent: unknown[] = []
    sync.setZone = (z) => sent.push(z)

    render(MapPanel)
    await nextTick()
    await fireEvent.click(screen.getByTestId('map-pick-first-stop'))

    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ radiusM: QUARTER_MILE_M })
  })

  it('shows the tap-a-stop hint to the hider', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    render(MapPanel)
    await nextTick()
    expect(screen.getByTestId('zone-pick-hint')).toHaveTextContent(/tap a bus stop/i)
  })

  // GPS status pill (MAP-008): a missing "you" dot must never be silent.
  it('shows a "locating" status while waiting for the first GPS fix', async () => {
    geoState.position = null
    geoState.error = null
    render(MapPanel)
    await nextTick()
    expect(screen.getByTestId('gps-status')).toHaveTextContent(/locating/i)
  })

  it('surfaces the geolocation error when GPS fails', async () => {
    geoState.position = null
    geoState.error = 'User denied Geolocation'
    render(MapPanel)
    await nextTick()
    expect(screen.getByTestId('gps-status')).toHaveTextContent(/denied/i)
  })

  it('hides the GPS status once a fix arrives', async () => {
    geoState.position = { lat: 36.12, lng: -97.07, ts: 1 }
    render(MapPanel)
    await nextTick()
    expect(screen.queryByTestId('gps-status')).toBeNull()
  })

  // ── Ask-time position pins (MAP-009) ──

  it('passes ask-time pins to the map for the HIDER, labeled by category', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    const questions = useQuestionStore()
    // A synced radar question the seeker asked, with their ask-time position.
    questions.askQuestion('radar-0.5-miles', { lat: 36.12, lng: -97.07 })

    render(MapPanel)
    await nextTick()

    const stub = screen.getByTestId('base-map-stub')
    expect(stub).toHaveAttribute('data-askedfrom', '1')
    expect(stub).toHaveAttribute('data-askedfrom-label', 'Radar asked here')
  })

  it('does NOT show ask-time pins to a seeker', async () => {
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
    const questions = useQuestionStore()
    questions.askQuestion('radar-0.5-miles', { lat: 36.12, lng: -97.07 })

    render(MapPanel)
    await nextTick()

    expect(screen.getByTestId('base-map-stub')).toHaveAttribute('data-askedfrom', '0')
  })

  it('omits a pin for a question that has no ask-time position', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    const questions = useQuestionStore()
    questions.askQuestion('radar-0.5-miles') // no askedFrom

    render(MapPanel)
    await nextTick()

    expect(screen.getByTestId('base-map-stub')).toHaveAttribute('data-askedfrom', '0')
  })

  // ── Thermometer travel vector (issue #29) ──

  it('passes thermometer vectors to the map for the HIDER', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    const questions = useQuestionStore()
    questions.askQuestion('thermometer-0.5-miles', { lat: 36.12, lng: -97.07 })
    questions.setThermometerVector(
      'thermometer-0.5-miles',
      { lat: 36.12, lng: -97.07 },
      { lat: 36.13, lng: -97.06 },
    )

    render(MapPanel)
    await nextTick()

    const stub = screen.getByTestId('base-map-stub')
    expect(stub).toHaveAttribute('data-thermo', '1')
    expect(stub.getAttribute('data-thermo-label')).toContain('Thermometer')
  })

  it('does NOT show thermometer vectors to a seeker', async () => {
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
    const questions = useQuestionStore()
    questions.askQuestion('thermometer-0.5-miles')
    questions.setThermometerVector(
      'thermometer-0.5-miles',
      { lat: 36.12, lng: -97.07 },
      { lat: 36.13, lng: -97.06 },
    )

    render(MapPanel)
    await nextTick()

    expect(screen.getByTestId('base-map-stub')).toHaveAttribute('data-thermo', '0')
  })

  it('omits a thermometer vector for a question that has none placed', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    const questions = useQuestionStore()
    questions.askQuestion('thermometer-0.5-miles', { lat: 36.12, lng: -97.07 })

    render(MapPanel)
    await nextTick()

    expect(screen.getByTestId('base-map-stub')).toHaveAttribute('data-thermo', '0')
  })

  it('shows the seeker a thermometer send-vector panel only while a thermometer question is pending', async () => {
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
    const questions = useQuestionStore()

    render(MapPanel)
    await nextTick()
    // No pending thermometer question yet → no panel.
    expect(screen.queryByTestId('thermo-panel')).not.toBeInTheDocument()

    questions.askQuestion('thermometer-0.5-miles')
    await nextTick()
    expect(screen.getByTestId('thermo-panel')).toBeInTheDocument()
  })

  it('does not show the thermometer panel for a non-thermometer pending question', async () => {
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
    const questions = useQuestionStore()
    questions.askQuestion('radar-0.5-miles')

    render(MapPanel)
    await nextTick()

    expect(screen.queryByTestId('thermo-panel')).not.toBeInTheDocument()
  })

  it('sends the placed start/end vector to the hider and stamps the question', async () => {
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
    const questions = useQuestionStore()
    questions.askQuestion('thermometer-0.5-miles')

    render(MapPanel)
    await nextTick()

    // Enter thermometer placement, drop two pins, then send.
    await fireEvent.click(screen.getByTestId('thermo-place-btn'))
    await fireEvent.click(screen.getByTestId('map-drop-two-pins'))
    await fireEvent.click(screen.getByTestId('thermo-send-btn'))

    expect(questions.pendingQuestion?.thermometerVector).toEqual({
      start: { lat: 36.12, lng: -97.07 },
      end: { lat: 36.13, lng: -97.07 },
    })
  })

  it('labels the thermometer pins S/E on the map (BUG-003)', async () => {
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
    const questions = useQuestionStore()
    questions.askQuestion('thermometer-0.5-miles')

    render(MapPanel)
    await nextTick()

    await fireEvent.click(screen.getByTestId('thermo-place-btn'))
    expect(screen.getByTestId('base-map-stub')).toHaveAttribute('data-pinlabels', 'S,E')
  })

  it('clears misplaced pins so the seeker can re-place before sending', async () => {
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
    const questions = useQuestionStore()
    questions.askQuestion('thermometer-0.5-miles')

    render(MapPanel)
    await nextTick()

    // Place two pins → Send is enabled.
    await fireEvent.click(screen.getByTestId('thermo-place-btn'))
    await fireEvent.click(screen.getByTestId('map-drop-two-pins'))
    expect(screen.getByTestId('thermo-send-btn')).toBeEnabled()

    // Clear resets the pins so Send is disabled again (nothing is sent).
    await fireEvent.click(screen.getByTestId('thermo-clear-btn'))
    await nextTick()
    expect(screen.getByTestId('thermo-send-btn')).toBeDisabled()
    expect(questions.pendingQuestion?.thermometerVector).toBeUndefined()

    // Still in placement mode, so the seeker can drop fresh pins right away.
    expect(screen.getByTestId('base-map-stub')).toHaveAttribute('data-placement', 'true')
  })

  // ── THERMO-002: distance feedback + lifecycle ────────────────────────────
  // The seeker is asked to travel a specific distance, so the panel has to show
  // how far apart the placed pins actually are. Warn-but-allow: GPS slop and
  // judgment calls are real, so an out-of-tolerance span is flagged, never
  // blocked.

  function seekerWithPendingThermo(id = 'thermometer-0.5-miles') {
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
    const questions = useQuestionStore()
    questions.askQuestion(id)
    return questions
  }

  it('shows the target travel distance for the pending thermometer question', async () => {
    seekerWithPendingThermo()
    render(MapPanel)
    await nextTick()

    expect(screen.getByTestId('thermo-target')).toHaveTextContent('0.5 mi')
  })

  it('reports the live distance between the placed pins', async () => {
    seekerWithPendingThermo()
    render(MapPanel)
    await nextTick()

    // No pins yet → nothing to measure.
    expect(screen.queryByTestId('thermo-measured')).not.toBeInTheDocument()

    await fireEvent.click(screen.getByTestId('thermo-place-btn'))
    await fireEvent.click(screen.getByTestId('map-drop-near-pins'))
    await nextTick()

    // ~804 m apart ≈ 0.5 mi, the target for this question.
    expect(screen.getByTestId('thermo-measured')).toHaveTextContent('0.5 mi')
  })

  it('does not warn when the placed span is within tolerance of the target', async () => {
    seekerWithPendingThermo()
    render(MapPanel)
    await nextTick()

    await fireEvent.click(screen.getByTestId('thermo-place-btn'))
    await fireEvent.click(screen.getByTestId('map-drop-near-pins'))
    await nextTick()

    expect(screen.queryByTestId('thermo-distance-warning')).not.toBeInTheDocument()
    expect(screen.getByTestId('thermo-send-btn')).toBeEnabled()
  })

  it('warns when the placed span is far from the target, but still allows sending', async () => {
    const questions = seekerWithPendingThermo()
    render(MapPanel)
    await nextTick()

    await fireEvent.click(screen.getByTestId('thermo-place-btn'))
    await fireEvent.click(screen.getByTestId('map-drop-far-pins'))
    await nextTick()

    // ~8.9 km against a 0.5 mi (~805 m) target — clearly out of tolerance.
    expect(screen.getByTestId('thermo-distance-warning')).toBeInTheDocument()
    // Warn-but-allow: the seeker keeps control.
    const send = screen.getByTestId('thermo-send-btn')
    expect(send).toBeEnabled()

    await fireEvent.click(send)
    expect(questions.pendingQuestion?.thermometerVector).toEqual({
      start: { lat: 36.12, lng: -97.07 },
      end: { lat: 36.2, lng: -97.07 },
    })
  })

  it('drops the warning once the pins are moved back within tolerance', async () => {
    seekerWithPendingThermo()
    render(MapPanel)
    await nextTick()

    await fireEvent.click(screen.getByTestId('thermo-place-btn'))
    await fireEvent.click(screen.getByTestId('map-drop-far-pins'))
    await nextTick()
    expect(screen.getByTestId('thermo-distance-warning')).toBeInTheDocument()

    // Dragging the end pin closer re-measures live.
    await fireEvent.click(screen.getByTestId('map-drop-near-pins'))
    await nextTick()
    expect(screen.queryByTestId('thermo-distance-warning')).not.toBeInTheDocument()
  })

  // The prompt in GamePlayView nags the seeker about an ANSWERED thermometer
  // that never got a vector, and the store supports stamping one — but the panel
  // used to require the question still be pending, so "Open map" led to a map
  // with no tool on it. The two must agree.
  it('still offers the panel for an answered thermometer that never got a vector', async () => {
    const questions = seekerWithPendingThermo()
    questions.answerQuestion('thermometer-0.5-miles', 'Hotter')

    render(MapPanel)
    await nextTick()

    expect(screen.getByTestId('thermo-panel')).toBeInTheDocument()
  })

  it('sends a vector for an answered thermometer question', async () => {
    const questions = seekerWithPendingThermo()
    questions.answerQuestion('thermometer-0.5-miles', 'Hotter')

    render(MapPanel)
    await nextTick()

    await fireEvent.click(screen.getByTestId('thermo-place-btn'))
    await fireEvent.click(screen.getByTestId('map-drop-near-pins'))
    await fireEvent.click(screen.getByTestId('thermo-send-btn'))
    await nextTick()

    const answered = questions.askedQuestions.find((q) => q.questionId === 'thermometer-0.5-miles')
    expect(answered?.thermometerVector).toEqual({
      start: { lat: 36.12, lng: -97.07 },
      end: { lat: 36.1272408, lng: -97.07 },
    })
  })

  // THERMO-002: the seeker confirms a thermometer question in the modal, which
  // STAGES it and routes here. The question is not asked until the points are
  // submitted, so the ask and the vector reach the hider together.
  describe('staged thermometer question (THERMO-002)', () => {
    function seekerStaging(id = 'thermometer-0.5-miles') {
      const sync = useSync()
      sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
      return render(MapPanel, { props: { autoPlaceVector: id } })
    }

    it('opens the panel for a staged question that has not been asked yet', async () => {
      const questions = useQuestionStore()
      seekerStaging()
      await nextTick()

      expect(screen.getByTestId('thermo-panel')).toBeInTheDocument()
      // Nothing has been asked — the hider knows nothing yet.
      expect(questions.hasPendingQuestion).toBe(false)
    })

    it('arms placement immediately so the first tap drops a pin', async () => {
      seekerStaging()
      await nextTick()

      expect(screen.getByTestId('base-map-stub')).toHaveAttribute('data-placement', 'true')
    })

    it('shows the staged question target distance', async () => {
      seekerStaging('thermometer-0.2-miles')
      await nextTick()

      expect(screen.getByTestId('thermo-target')).toHaveTextContent('0.2 mi')
    })

    it('asks the question and attaches the vector in one submit', async () => {
      const questions = useQuestionStore()
      seekerStaging()
      await nextTick()

      await fireEvent.click(screen.getByTestId('map-drop-near-pins'))
      await fireEvent.click(screen.getByTestId('thermo-send-btn'))
      await nextTick()

      expect(questions.pendingQuestion?.questionId).toBe('thermometer-0.5-miles')
      expect(questions.pendingQuestion?.thermometerVector).toEqual({
        start: { lat: 36.12, lng: -97.07 },
        end: { lat: 36.1272408, lng: -97.07 },
      })
    })

    it('cannot submit a staged question until both points are placed', async () => {
      const questions = useQuestionStore()
      seekerStaging()
      await nextTick()

      expect(screen.getByTestId('thermo-send-btn')).toBeDisabled()

      await fireEvent.click(screen.getByTestId('map-drop-pin')) // only a start pin
      await nextTick()
      expect(screen.getByTestId('thermo-send-btn')).toBeDisabled()
      expect(questions.hasPendingQuestion).toBe(false)
    })

    it('warns on an out-of-tolerance span but still submits', async () => {
      const questions = useQuestionStore()
      seekerStaging()
      await nextTick()

      await fireEvent.click(screen.getByTestId('map-drop-far-pins'))
      await nextTick()
      expect(screen.getByTestId('thermo-distance-warning')).toBeInTheDocument()

      await fireEvent.click(screen.getByTestId('thermo-send-btn'))
      await nextTick()
      expect(questions.pendingQuestion?.questionId).toBe('thermometer-0.5-miles')
    })

    it('abandons the staged question without asking it', async () => {
      const questions = useQuestionStore()
      seekerStaging()
      await nextTick()

      await fireEvent.click(screen.getByTestId('map-drop-near-pins'))
      await fireEvent.click(screen.getByTestId('thermo-cancel-btn'))
      await nextTick()

      expect(questions.hasPendingQuestion).toBe(false)
      expect(screen.queryByTestId('thermo-panel')).not.toBeInTheDocument()
    })
  })

  it('does not offer the panel once the answered question already has a vector', async () => {
    const questions = seekerWithPendingThermo()
    questions.setThermometerVector(
      'thermometer-0.5-miles',
      { lat: 36.12, lng: -97.07 },
      { lat: 36.1272408, lng: -97.07 },
    )
    questions.answerQuestion('thermometer-0.5-miles', 'Hotter')

    render(MapPanel)
    await nextTick()

    expect(screen.queryByTestId('thermo-panel')).not.toBeInTheDocument()
  })

  // THERMO-005: after a thermometer answer the seeker rules out one half of the
  // map. The geometry is already known — they submitted it with the question —
  // so making them re-tap both pins in a separate tool was pure re-entry. The
  // side choice stays explicit and manual: only the seeker knows which half the
  // answer eliminates, and guessing it wrong would silently corrupt the map.
  describe('prefilled rule-out after a thermometer answer (THERMO-005)', () => {
    const START = { lat: 36.12, lng: -97.07 }
    const END = { lat: 36.1272408, lng: -97.07 }

    function seekerWithAnsweredThermo(answer = 'Hotter') {
      const sync = useSync()
      sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
      const questions = useQuestionStore()
      questions.askQuestion('thermometer-0.5-miles', undefined, { start: START, end: END })
      questions.answerQuestion('thermometer-0.5-miles', answer)
      return questions
    }

    it('offers to rule out from the answered question', async () => {
      seekerWithAnsweredThermo()
      render(MapPanel)
      await nextTick()

      expect(screen.getByTestId('thermo-ruleout-prompt')).toBeInTheDocument()
    })

    it('names the answer so the seeker knows which half to exclude', async () => {
      seekerWithAnsweredThermo('Colder')
      render(MapPanel)
      await nextTick()

      expect(screen.getByTestId('thermo-ruleout-prompt')).toHaveTextContent(/colder/i)
    })

    it('opens the rule-out tool prefilled with the submitted points', async () => {
      seekerWithAnsweredThermo()
      render(MapPanel)
      await nextTick()

      await fireEvent.click(screen.getByTestId('thermo-ruleout-btn'))
      await nextTick()

      // The line panel is open and ready to apply — no re-tapping required.
      expect(screen.getByTestId('line-panel')).toBeInTheDocument()
      expect(screen.getByTestId('line-apply-btn')).toBeEnabled()
    })

    it('applies a shade using the submitted geometry, not re-tapped pins', async () => {
      seekerWithAnsweredThermo()
      const shades = useVectorShades()
      render(MapPanel)
      await nextTick()

      await fireEvent.click(screen.getByTestId('thermo-ruleout-btn'))
      await nextTick()
      await fireEvent.click(screen.getByTestId('line-apply-btn'))
      await nextTick()

      expect(shades.shades.value).toHaveLength(1)
      expect(shades.shades.value[0]).toMatchObject({
        kind: 'line',
        start: START,
        end: END,
      })
    })

    it('still requires the seeker to pick the side', async () => {
      seekerWithAnsweredThermo()
      const shades = useVectorShades()
      render(MapPanel)
      await nextTick()

      await fireEvent.click(screen.getByTestId('thermo-ruleout-btn'))
      await nextTick()
      // Choose the half the seeker judges excluded, then apply.
      await fireEvent.click(screen.getByTestId('line-side-toward'))
      await fireEvent.click(screen.getByTestId('line-apply-btn'))
      await nextTick()

      expect((shades.shades.value[0] as { side: string }).side).toBe('toward')
    })

    // The prompt used to stay on screen for the rest of the game once a
    // thermometer had been answered, overlapping the tool panels beneath it —
    // which made the radius tool's Apply button unclickable. Surfaced by the
    // full-flow multiplayer E2E.
    // The prompt used to stay on screen for the rest of the game once a
    // thermometer had been answered, sitting on top of the tool panels beneath
    // it — which made the radius tool's Apply button unclickable. Surfaced by
    // the full-flow multiplayer E2E.
    it('stops offering the rule-out once a shade has been applied for it', async () => {
      seekerWithAnsweredThermo()
      render(MapPanel)
      await nextTick()

      await fireEvent.click(screen.getByTestId('thermo-ruleout-btn'))
      await fireEvent.click(screen.getByTestId('line-apply-btn'))
      // Close the tool so the prompt's own v-if is no longer suppressed by it —
      // this is what makes the assertion about the SHADE, not the open panel.
      await fireEvent.click(screen.getByTestId('shade-line-btn'))
      await nextTick()

      expect(screen.queryByTestId('line-panel')).not.toBeInTheDocument()
      expect(screen.queryByTestId('thermo-ruleout-prompt')).not.toBeInTheDocument()
    })

    it('still offers it if the seeker opened the tool but applied nothing', async () => {
      seekerWithAnsweredThermo()
      render(MapPanel)
      await nextTick()

      // Opened, then abandoned without applying — the answer is still unhandled.
      await fireEvent.click(screen.getByTestId('thermo-ruleout-btn'))
      await fireEvent.click(screen.getByTestId('shade-line-btn'))
      await nextTick()

      expect(screen.getByTestId('thermo-ruleout-prompt')).toBeInTheDocument()
    })

    // The dismissal is derived from the persisted shades, so it survives the
    // reload that a PWA update forces — an in-memory flag would resurrect the
    // prompt every time.
    it('stays dismissed across a remount once the shade exists', async () => {
      const questions = seekerWithAnsweredThermo()
      const shades = useVectorShades()
      // As if applied in an earlier session and restored from storage.
      shades.addLineShade(START, END, 'away')
      expect(questions.askedQuestions).toHaveLength(1)

      render(MapPanel)
      await nextTick()

      expect(screen.queryByTestId('thermo-ruleout-prompt')).not.toBeInTheDocument()
    })

    it('offers it for a DIFFERENT question whose vector has no shade yet', async () => {
      seekerWithAnsweredThermo()
      const shades = useVectorShades()
      // A shade for unrelated geometry must not suppress this answer's prompt.
      shades.addLineShade({ lat: 35.0, lng: -98.0 }, { lat: 35.1, lng: -98.1 }, 'away')

      render(MapPanel)
      await nextTick()

      expect(screen.getByTestId('thermo-ruleout-prompt')).toBeInTheDocument()
    })

    it('does not offer a rule-out for an unanswered thermometer', async () => {
      const sync = useSync()
      sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
      const questions = useQuestionStore()
      questions.askQuestion('thermometer-0.5-miles', undefined, { start: START, end: END })

      render(MapPanel)
      await nextTick()

      expect(screen.queryByTestId('thermo-ruleout-prompt')).not.toBeInTheDocument()
    })

    it('does not offer a rule-out to the hider', async () => {
      const sync = useSync()
      sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
      const questions = useQuestionStore()
      questions.askQuestion('thermometer-0.5-miles', undefined, { start: START, end: END })
      questions.answerQuestion('thermometer-0.5-miles', 'Hotter')

      render(MapPanel)
      await nextTick()

      expect(screen.queryByTestId('thermo-ruleout-prompt')).not.toBeInTheDocument()
    })
  })

  // ── Radius shader (MAP-010) ──

  function asSeeker() {
    const sync = useSync()
    sync.self.value = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
  }

  it('shows a Radius tool button in the seeker toolbar', async () => {
    asSeeker()
    render(MapPanel)
    await nextTick()
    expect(screen.getByTestId('shade-radius-btn')).toHaveTextContent(/radius/i)
  })

  it('opens the radius control panel and enables placement mode when the tool is toggled', async () => {
    asSeeker()
    render(MapPanel)
    await nextTick()

    expect(screen.queryByTestId('radius-panel')).toBeNull()
    expect(screen.getByTestId('base-map-stub')).toHaveAttribute('data-placement', 'false')

    await fireEvent.click(screen.getByTestId('shade-radius-btn'))

    expect(screen.getByTestId('radius-panel')).toBeInTheDocument()
    expect(screen.getByTestId('base-map-stub')).toHaveAttribute('data-placement', 'true')
    expect(screen.getByTestId('base-map-stub')).toHaveAttribute('data-maxpins', '1')
  })

  it('commits an inside radius shade after placing a pin and applying', async () => {
    asSeeker()
    const v = useVectorShades()
    render(MapPanel)
    await nextTick()

    await fireEvent.click(screen.getByTestId('shade-radius-btn'))
    // Apply is disabled until a pin is placed.
    expect(screen.getByTestId('radius-apply-btn')).toBeDisabled()

    // Simulate BaseMap reporting a dropped pin, then apply.
    await fireEvent.click(screen.getByTestId('map-drop-pin'))
    await fireEvent.click(screen.getByTestId('radius-apply-btn'))

    expect(v.shades.value).toHaveLength(1)
    expect(v.shades.value[0]).toMatchObject({ kind: 'radius', mode: 'inside' })
    // Default unit is miles (issue #28), default value 0.5 mi → meters.
    expect((v.shades.value[0] as { radiusM: number }).radiusM).toBeCloseTo(0.5 * 1609.34, 1)
    // The committed shade is passed back down to the map.
    expect(screen.getByTestId('base-map-stub')).toHaveAttribute('data-vectorshades', '1')
  })

  it('defaults the radius unit to miles (issue #28)', async () => {
    asSeeker()
    render(MapPanel)
    await nextTick()
    await fireEvent.click(screen.getByTestId('shade-radius-btn'))

    const unit = screen.getByTestId('radius-unit') as HTMLSelectElement
    expect(unit.value).toBe('miles')
  })

  it('commits a radius entered in miles, including decimals like 0.25', async () => {
    asSeeker()
    const v = useVectorShades()
    render(MapPanel)
    await nextTick()

    await fireEvent.click(screen.getByTestId('shade-radius-btn'))
    // Unit is miles by default; enter a decimal value.
    await fireEvent.update(screen.getByTestId('radius-input'), '0.25')
    await fireEvent.click(screen.getByTestId('map-drop-pin'))
    await fireEvent.click(screen.getByTestId('radius-apply-btn'))

    expect((v.shades.value[0] as { radiusM: number }).radiusM).toBeCloseTo(0.25 * 1609.34, 1)
  })

  it('commits a radius entered in feet when the feet unit is chosen', async () => {
    asSeeker()
    const v = useVectorShades()
    render(MapPanel)
    await nextTick()

    await fireEvent.click(screen.getByTestId('shade-radius-btn'))
    await fireEvent.update(screen.getByTestId('radius-unit'), 'feet')
    await fireEvent.update(screen.getByTestId('radius-input'), '500')
    await fireEvent.click(screen.getByTestId('map-drop-pin'))
    await fireEvent.click(screen.getByTestId('radius-apply-btn'))

    expect((v.shades.value[0] as { radiusM: number }).radiusM).toBeCloseTo(500 * 0.3048, 1)
  })

  it('lets the seeker enter a large mileage like 25 miles easily', async () => {
    asSeeker()
    const v = useVectorShades()
    render(MapPanel)
    await nextTick()

    await fireEvent.click(screen.getByTestId('shade-radius-btn'))
    await fireEvent.update(screen.getByTestId('radius-input'), '25')
    await fireEvent.click(screen.getByTestId('map-drop-pin'))
    await fireEvent.click(screen.getByTestId('radius-apply-btn'))

    expect((v.shades.value[0] as { radiusM: number }).radiusM).toBeCloseTo(25 * 1609.34, 0)
  })

  it('commits an OUTSIDE shade when the outside mode is selected', async () => {
    asSeeker()
    const v = useVectorShades()
    render(MapPanel)
    await nextTick()

    await fireEvent.click(screen.getByTestId('shade-radius-btn'))
    await fireEvent.click(screen.getByTestId('radius-mode-outside'))
    await fireEvent.click(screen.getByTestId('map-drop-pin'))
    await fireEvent.click(screen.getByTestId('radius-apply-btn'))

    expect(v.shades.value[0]).toMatchObject({ mode: 'outside' })
    expect(screen.getByTestId('base-map-stub')).toHaveAttribute('data-vectormode', 'outside')
  })

  it('undoes and clears vector shades', async () => {
    asSeeker()
    const v = useVectorShades()
    render(MapPanel)
    await nextTick()
    await fireEvent.click(screen.getByTestId('shade-radius-btn'))

    // Commit two shades.
    await fireEvent.click(screen.getByTestId('map-drop-pin'))
    await fireEvent.click(screen.getByTestId('radius-apply-btn'))
    await fireEvent.click(screen.getByTestId('map-drop-pin'))
    await fireEvent.click(screen.getByTestId('radius-apply-btn'))
    expect(v.shades.value).toHaveLength(2)

    await fireEvent.click(screen.getByTestId('vector-undo-btn'))
    expect(v.shades.value).toHaveLength(1)

    await fireEvent.click(screen.getByTestId('vector-clear-btn'))
    expect(v.shades.value).toHaveLength(0)
  })

  it('does not show the radius tool for a hider', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    render(MapPanel)
    await nextTick()
    expect(screen.queryByTestId('shade-radius-btn')).toBeNull()
  })

  // ── Line (thermometer) shader (MAP-011) ──

  it('shows the rule-out shade tool in the seeker toolbar', async () => {
    asSeeker()
    render(MapPanel)
    await nextTick()
    expect(screen.getByTestId('shade-line-btn')).toHaveTextContent(/rule out/i)
  })

  // BUG-005 (issue #37): this tool is a private deduction aid, but its label and
  // tooltip both said "Thermometer" — indistinguishable from the send-to-hider
  // tool. The two must not read as the same action.
  it('does not present the rule-out tool as the thermometer send action', async () => {
    asSeeker()
    render(MapPanel)
    await nextTick()
    const btn = screen.getByTestId('shade-line-btn')
    expect(btn).not.toHaveTextContent(/thermometer/i)
    expect(btn.getAttribute('title') ?? '').toMatch(/not sent to the hider/i)
  })

  it('opens the line panel and requests TWO pins when the tool is toggled', async () => {
    asSeeker()
    render(MapPanel)
    await nextTick()

    await fireEvent.click(screen.getByTestId('shade-line-btn'))

    expect(screen.getByTestId('line-panel')).toBeInTheDocument()
    const stub = screen.getByTestId('base-map-stub')
    expect(stub).toHaveAttribute('data-placement', 'true')
    expect(stub).toHaveAttribute('data-maxpins', '2')
  })

  // BUG-003 (issue #36): both two-pin tools are directional, so the map must
  // label the pins rather than leaving the seeker to infer start/end from the
  // order they happened to tap.
  it('labels the two pins S/E for the line tool', async () => {
    asSeeker()
    render(MapPanel)
    await nextTick()

    await fireEvent.click(screen.getByTestId('shade-line-btn'))
    expect(screen.getByTestId('base-map-stub')).toHaveAttribute('data-pinlabels', 'S,E')
  })

  it('passes no pin labels for the single-pin radius tool', async () => {
    asSeeker()
    render(MapPanel)
    await nextTick()

    await fireEvent.click(screen.getByTestId('shade-radius-btn'))
    expect(screen.getByTestId('base-map-stub')).toHaveAttribute('data-pinlabels', '')
  })

  it('commits a line shade after placing start+end pins and applying', async () => {
    asSeeker()
    const v = useVectorShades()
    render(MapPanel)
    await nextTick()

    await fireEvent.click(screen.getByTestId('shade-line-btn'))
    // Apply disabled until BOTH pins exist.
    expect(screen.getByTestId('line-apply-btn')).toBeDisabled()

    await fireEvent.click(screen.getByTestId('map-drop-two-pins'))
    await fireEvent.click(screen.getByTestId('line-apply-btn'))

    expect(v.shades.value).toHaveLength(1)
    expect(v.shades.value[0]).toMatchObject({
      kind: 'line',
      side: 'away', // default: shade the half behind the start
      start: { lat: 36.12, lng: -97.07 },
      end: { lat: 36.13, lng: -97.07 },
    })
    expect(screen.getByTestId('base-map-stub')).toHaveAttribute('data-vectorshades', '1')
  })

  it('lets the seeker pick which half to shade', async () => {
    asSeeker()
    const v = useVectorShades()
    render(MapPanel)
    await nextTick()

    await fireEvent.click(screen.getByTestId('shade-line-btn'))
    await fireEvent.click(screen.getByTestId('line-side-toward'))
    await fireEvent.click(screen.getByTestId('map-drop-two-pins'))
    await fireEvent.click(screen.getByTestId('line-apply-btn'))

    expect(v.shades.value[0]).toMatchObject({ kind: 'line', side: 'toward' })
  })

  it('radius and line tools are mutually exclusive', async () => {
    asSeeker()
    render(MapPanel)
    await nextTick()

    await fireEvent.click(screen.getByTestId('shade-radius-btn'))
    expect(screen.getByTestId('radius-panel')).toBeInTheDocument()

    // Activating the line tool closes the radius panel.
    await fireEvent.click(screen.getByTestId('shade-line-btn'))
    expect(screen.queryByTestId('radius-panel')).toBeNull()
    expect(screen.getByTestId('line-panel')).toBeInTheDocument()
  })

  it('does not show the line tool for a hider', async () => {
    const sync = useSync()
    sync.self.value = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
    render(MapPanel)
    await nextTick()
    expect(screen.queryByTestId('shade-line-btn')).toBeNull()
  })
})
