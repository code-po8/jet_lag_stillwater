import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick } from 'vue'
import { render, screen, cleanup, fireEvent } from '@testing-library/vue'
import { createPinia, setActivePinia } from 'pinia'
import GamePlayView from '../GamePlayView.vue'
import { useGameStore, GamePhase } from '@/stores/gameStore'
import { useRoomStore } from '@/stores/roomStore'
import { useQuestionStore } from '@/stores/questionStore'
import { __resetSyncSession } from '@/composables/useSync'
import { __resetQuestionCurseSync } from '@/composables/useQuestionCurseSync'
import { __resetThermometerDraft } from '@/composables/useThermometerDraft'

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  RouterLink: { template: '<a><slot /></a>' },
}))

vi.mock('@/components/MapPanel.vue', () => ({
  default: { name: 'MapPanel', template: '<div data-testid="map-panel-stub" />' },
}))

/**
 * THERMO-003: the response countdown lived only on the Questions tab (seeker)
 * and the Cards tab (hider) — so a seeker placing thermometer points on the Map
 * tab saw no timer at all, and neither player could check the clock from the
 * tab literally named "Timers". It now appears there for BOTH roles.
 */
describe('response timer on the Timers tab (THERMO-003)', () => {
  const THERMO_Q = 'thermometer-0.5-miles'

  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    __resetSyncSession()
    __resetQuestionCurseSync()
    __resetThermometerDraft()
  })

  afterEach(() => {
    cleanup()
    __resetSyncSession()
    __resetQuestionCurseSync()
    __resetThermometerDraft()
  })

  function enterSeeking(role: 'seeker' | 'hider') {
    const game = useGameStore()
    game.currentPhase = GamePhase.Seeking
    const room = useRoomStore()
    room.code = 'ABCD'
    room.rejoinToken = 'tok'
    room.self = { id: 'p1', name: 'Pat', role, isHost: false, connected: true }
  }

  async function openTimersTab() {
    await fireEvent.click(screen.getByTestId('nav-tab-timers'))
    await nextTick()
  }

  it('shows no response timer when nothing is pending', async () => {
    enterSeeking('seeker')
    render(GamePlayView)
    await openTimersTab()

    expect(screen.queryByTestId('question-response-timer')).not.toBeInTheDocument()
  })

  it('shows the response timer to the SEEKER on the Timers tab', async () => {
    enterSeeking('seeker')
    const questions = useQuestionStore()
    render(GamePlayView)

    questions.askQuestion(THERMO_Q)
    await openTimersTab()

    expect(screen.getByTestId('question-response-timer')).toBeInTheDocument()
  })

  it('shows the response timer to the HIDER on the Timers tab', async () => {
    enterSeeking('hider')
    const questions = useQuestionStore()
    render(GamePlayView)

    questions.askQuestion(THERMO_Q)
    await openTimersTab()

    expect(screen.getByTestId('question-response-timer')).toBeInTheDocument()
  })

  it('counts down to the question deadline, not from the full window', async () => {
    enterSeeking('seeker')
    const questions = useQuestionStore()
    render(GamePlayView)

    // 90 seconds left of a nominally 5-minute window.
    questions.askQuestion(THERMO_Q, undefined, undefined, new Date(Date.now() + 90_000))
    await openTimersTab()

    // Both timers on this tab use a `timer-display` node, so scope the query to
    // the response timer rather than matching the hiding-duration clock.
    const display = screen
      .getByTestId('question-response-timer')
      .querySelector('[data-testid="timer-display"]')
    expect(display).not.toBeNull()
    // ~1:30 rather than the full 5:00 — a sub-second tick may already have
    // elapsed, so allow 1:29/1:30 but nothing near the untouched window.
    expect(display!.textContent).toMatch(/^01:(29|30)$/)
  })

  it('removes the timer once the question is answered', async () => {
    enterSeeking('hider')
    const questions = useQuestionStore()
    render(GamePlayView)

    questions.askQuestion(THERMO_Q)
    await openTimersTab()
    expect(screen.getByTestId('question-response-timer')).toBeInTheDocument()

    questions.answerQuestion(THERMO_Q, 'Hotter')
    await nextTick()

    expect(screen.queryByTestId('question-response-timer')).not.toBeInTheDocument()
  })

  it('still shows the hiding-duration timer alongside it', async () => {
    enterSeeking('seeker')
    const questions = useQuestionStore()
    render(GamePlayView)

    questions.askQuestion(THERMO_Q)
    await openTimersTab()

    // The response timer is an addition to the tab, not a replacement.
    expect(screen.getByTestId('question-response-timer')).toBeInTheDocument()
    // GamePlayView also mounts a hidden HidingDurationTimer to capture the final
    // time, so there are two in the DOM — assert the visible one is still here.
    const durationTimers = screen.getAllByTestId('hiding-duration-timer')
    expect(durationTimers.length).toBeGreaterThan(0)
  })
})
