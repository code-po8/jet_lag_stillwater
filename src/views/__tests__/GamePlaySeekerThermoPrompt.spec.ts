import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { ref, nextTick } from 'vue'
import { render, screen, cleanup, fireEvent } from '@testing-library/vue'
import { createPinia, setActivePinia } from 'pinia'
import GamePlayView from '../GamePlayView.vue'
import { useGameStore, GamePhase } from '@/stores/gameStore'
import { useRoomStore } from '@/stores/roomStore'
import { useQuestionStore } from '@/stores/questionStore'
import { createSyncSession, __resetSyncSession, __setSyncSession } from '@/composables/useSync'
import { __resetQuestionCurseSync } from '@/composables/useQuestionCurseSync'
import type { SyncService, SyncStatus } from '@/services/sync/syncService'
import type { ClientMessage, ServerMessage } from '@/services/sync/protocol'

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  RouterLink: { template: '<a><slot /></a>' },
}))

// The map tab pulls in Leaflet; stub it so this spec stays a view-level test.
// `autoPlaceVector` is surfaced as a data attribute so THERMO-001 can assert the
// placement tool is armed on arrival, not just that the tab switched.
vi.mock('@/components/MapPanel.vue', () => ({
  default: {
    name: 'MapPanel',
    props: { autoPlaceVector: { type: String, default: null } },
    template: '<div data-testid="map-panel-stub" :data-auto-place="autoPlaceVector ?? \'\'" />',
  },
}))

const THERMO_Q = 'thermometer-0.5-miles'
const RADAR_Q = 'radar-0.5-miles'

function fakeService() {
  const handlers = new Set<(m: ServerMessage) => void>()
  const status = ref<SyncStatus>('connected')
  const sent: ClientMessage[] = []
  const svc: SyncService = {
    status,
    connect: vi.fn(async () => {
      status.value = 'connected'
    }),
    disconnect: vi.fn(() => {
      status.value = 'disconnected'
    }),
    send: vi.fn((m: ClientMessage) => sent.push(m)),
    onMessage: vi.fn((h) => {
      handlers.add(h)
      return () => handlers.delete(h)
    }),
  }
  return { svc, sent, emit: (m: ServerMessage) => handlers.forEach((h) => h(m)) }
}

/**
 * BUG-005 (issue #37): asking a thermometer question and drawing its line were
 * two disjointed actions. Nothing told the seeker that a follow-up on the Map
 * tab was required, so the vector often never got sent — which is also why the
 * hider ended up seeing only the "?" ask pin (issue #34).
 *
 * This mirrors the hider-side discoverability fix already shipped as QSYNC-006.
 */
describe('seeker thermometer prompt (BUG-005)', () => {
  let f: ReturnType<typeof fakeService>

  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    __resetSyncSession()
    __resetQuestionCurseSync()
    f = fakeService()
    const session = createSyncSession({ service: f.svc })
    __setSyncSession(session)
    void session.connect({ url: 'ws://x/ws', code: 'ABCD', rejoinToken: 'tok' })
  })
  afterEach(() => {
    cleanup()
    __resetSyncSession()
    __resetQuestionCurseSync()
  })

  function enterRoomSeeking(role: 'seeker' | 'hider') {
    const game = useGameStore()
    game.currentPhase = GamePhase.Seeking
    const room = useRoomStore()
    room.code = 'ABCD'
    room.rejoinToken = 'tok'
    room.self = { id: 'p1', name: 'Pat', role, isHost: false, connected: true }
  }

  it('prompts the seeker to set the line after asking a thermometer question', async () => {
    enterRoomSeeking('seeker')
    const questions = useQuestionStore()
    render(GamePlayView)
    expect(screen.queryByTestId('thermo-line-prompt')).toBeNull()

    questions.askQuestion(THERMO_Q)
    await nextTick()

    const prompt = screen.getByTestId('thermo-line-prompt')
    expect(prompt).toBeInTheDocument()
    expect(prompt.textContent ?? '').toMatch(/map/i)
  })

  it('badges the Map tab while the vector is unsent', async () => {
    enterRoomSeeking('seeker')
    const questions = useQuestionStore()
    render(GamePlayView)

    questions.askQuestion(THERMO_Q)
    await nextTick()

    expect(screen.queryByTestId('nav-badge-map')).not.toBeNull()
  })

  it('takes the seeker straight to the Map tab from the prompt', async () => {
    enterRoomSeeking('seeker')
    const questions = useQuestionStore()
    render(GamePlayView)

    questions.askQuestion(THERMO_Q)
    await nextTick()
    await fireEvent.click(screen.getByTestId('thermo-line-prompt-go'))
    await nextTick()

    expect(screen.getByTestId('map-tab')).toBeInTheDocument()
  })

  // THERMO-001: arriving on the Map tab is not enough — the seeker previously had
  // to find and press "Place pins" before a tap did anything. The prompt must arm
  // the placement tool for the specific question it is nagging about.
  it('arms the placement tool for the pending question when the prompt is used', async () => {
    enterRoomSeeking('seeker')
    const questions = useQuestionStore()
    render(GamePlayView)

    questions.askQuestion(THERMO_Q)
    await nextTick()
    await fireEvent.click(screen.getByTestId('thermo-line-prompt-go'))
    await nextTick()

    expect(screen.getByTestId('map-panel-stub')).toHaveAttribute('data-auto-place', THERMO_Q)
  })

  it('does not arm the placement tool when the map is opened directly', async () => {
    enterRoomSeeking('seeker')
    const questions = useQuestionStore()
    render(GamePlayView)

    questions.askQuestion(THERMO_Q)
    await nextTick()
    await fireEvent.click(screen.getByTestId('nav-tab-map'))
    await nextTick()

    expect(screen.getByTestId('map-panel-stub')).toHaveAttribute('data-auto-place', '')
  })

  // THERMO-002: confirming a thermometer question in the modal stages it and
  // routes to the map WITHOUT asking. Nothing is pending yet, so the prompt —
  // which nags about a question already sent to the hider — must stay quiet.
  it('does not prompt for a staged question that has not been asked', async () => {
    enterRoomSeeking('seeker')
    const questions = useQuestionStore()
    render(GamePlayView)

    // Simulate the modal's placeVector: routed to the map, nothing asked.
    await fireEvent.click(screen.getByTestId('nav-tab-map'))
    await nextTick()

    expect(questions.hasPendingQuestion).toBe(false)
    expect(screen.queryByTestId('thermo-line-prompt')).toBeNull()
    expect(screen.queryByTestId('nav-badge-map')).toBeNull()
  })

  // A question asked WITH its vector attached (the THERMO-002 path) is complete
  // on arrival, so it must never trigger the "set your points" prompt.
  it('never prompts for a question asked with its vector attached', async () => {
    enterRoomSeeking('seeker')
    const questions = useQuestionStore()
    render(GamePlayView)

    questions.askQuestion(THERMO_Q, undefined, {
      start: { lat: 36.12, lng: -97.07 },
      end: { lat: 36.13, lng: -97.06 },
    })
    await nextTick()

    expect(screen.queryByTestId('thermo-line-prompt')).toBeNull()
    expect(screen.queryByTestId('nav-badge-map')).toBeNull()
  })

  it('clears the prompt and the badge once the vector is sent', async () => {
    enterRoomSeeking('seeker')
    const questions = useQuestionStore()
    render(GamePlayView)

    questions.askQuestion(THERMO_Q)
    await nextTick()
    expect(screen.getByTestId('thermo-line-prompt')).toBeInTheDocument()

    questions.setThermometerVector(
      THERMO_Q,
      { lat: 36.12, lng: -97.07 },
      { lat: 36.13, lng: -97.06 },
    )
    await nextTick()

    expect(screen.queryByTestId('thermo-line-prompt')).toBeNull()
    expect(screen.queryByTestId('nav-badge-map')).toBeNull()
  })

  it('keeps prompting after the hider answers, while the vector is still missing', async () => {
    // The vector can be attached to an ALREADY-ANSWERED question, so the answer
    // arriving must not silently drop the outstanding request.
    enterRoomSeeking('seeker')
    const questions = useQuestionStore()
    render(GamePlayView)

    questions.askQuestion(THERMO_Q)
    await nextTick()
    questions.answerQuestion(THERMO_Q, 'colder')
    await nextTick()

    expect(screen.getByTestId('thermo-line-prompt')).toBeInTheDocument()
  })

  it('does not resurrect the prompt for an older skipped thermometer', async () => {
    // A thermometer the seeker never sent a vector for stays in askedQuestions
    // forever. Scanning the whole history would pin the prompt open for the rest
    // of the game; only the LATEST thermometer should drive it.
    enterRoomSeeking('seeker')
    const questions = useQuestionStore()
    render(GamePlayView)

    // First thermometer: asked, answered, vector never sent (seeker skipped it).
    questions.askQuestion(THERMO_Q)
    questions.answerQuestion(THERMO_Q, 'colder')
    await nextTick()
    expect(screen.getByTestId('thermo-line-prompt')).toBeInTheDocument()

    // A later thermometer IS completed — the outstanding request is resolved.
    const second = 'thermometer-3-miles'
    questions.askQuestion(second)
    questions.setThermometerVector(second, { lat: 36.12, lng: -97.07 }, { lat: 36.13, lng: -97.06 })
    questions.answerQuestion(second, 'hotter')
    await nextTick()

    expect(screen.queryByTestId('thermo-line-prompt')).toBeNull()
    expect(screen.queryByTestId('nav-badge-map')).toBeNull()
  })

  it('does not prompt for non-thermometer questions', async () => {
    enterRoomSeeking('seeker')
    const questions = useQuestionStore()
    render(GamePlayView)

    questions.askQuestion(RADAR_Q)
    await nextTick()

    expect(screen.queryByTestId('thermo-line-prompt')).toBeNull()
    expect(screen.queryByTestId('nav-badge-map')).toBeNull()
  })

  it('does not prompt the hider — setting the line is the seeker’s job', async () => {
    enterRoomSeeking('hider')
    const questions = useQuestionStore()
    render(GamePlayView)

    questions.askQuestion(THERMO_Q)
    await nextTick()

    expect(screen.queryByTestId('thermo-line-prompt')).toBeNull()
  })
})
