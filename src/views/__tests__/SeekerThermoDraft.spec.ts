import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { nextTick } from 'vue'
import { render, screen, cleanup, fireEvent } from '@testing-library/vue'
import { createPinia, setActivePinia } from 'pinia'
import SeekerView from '../SeekerView.vue'
import { useGameStore } from '@/stores/gameStore'
import { useQuestionStore } from '@/stores/questionStore'
import { __resetSyncSession } from '@/composables/useSync'
import { __resetQuestionCurseSync } from '@/composables/useQuestionCurseSync'
import { useThermometerDraft, __resetThermometerDraft } from '@/composables/useThermometerDraft'
import { GameSize } from '@/types/question'

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  RouterLink: { template: '<a><slot /></a>' },
}))

/**
 * THERMO-002: the seeker selects a thermometer question, places its start/end
 * points on the Map tab, then comes BACK to the Questions tab to submit. The
 * map can submit too, but the questions tab is the surface the seeker is most
 * likely to return to, so it has to show the draft and be able to send it.
 */
describe('seeker thermometer draft on the Questions tab (THERMO-002)', () => {
  const THERMO_Q = 'thermometer-0.5-miles'
  const START = { lat: 36.12, lng: -97.07 }
  const END = { lat: 36.1272408, lng: -97.07 }

  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    __resetSyncSession()
    __resetQuestionCurseSync()
    __resetThermometerDraft()
    const game = useGameStore()
    const player = game.addPlayer('Test Player')
    game.startRound(player.id)
    game.startSeeking()
  })

  afterEach(() => {
    cleanup()
    __resetSyncSession()
    __resetQuestionCurseSync()
    __resetThermometerDraft()
  })

  function renderSeeker() {
    return render(SeekerView, { props: { gameSize: GameSize.Small } })
  }

  it('shows nothing when no thermometer question is staged', () => {
    renderSeeker()
    expect(screen.queryByTestId('thermo-draft-panel')).not.toBeInTheDocument()
  })

  it('shows the staged question once one is selected', async () => {
    const draft = useThermometerDraft()
    draft.stage(THERMO_Q)
    renderSeeker()
    await nextTick()

    const panel = screen.getByTestId('thermo-draft-panel')
    expect(panel).toBeInTheDocument()
    expect(panel).toHaveTextContent('0.5 mi')
  })

  it('tells the seeker to place points while the draft is incomplete', async () => {
    useThermometerDraft().stage(THERMO_Q)
    renderSeeker()
    await nextTick()

    expect(screen.getByTestId('thermo-draft-panel')).toHaveTextContent(/map/i)
    expect(screen.getByTestId('thermo-draft-submit')).toBeDisabled()
  })

  it('enables submit once both points are placed', async () => {
    const draft = useThermometerDraft()
    draft.stage(THERMO_Q)
    draft.setPoints(START, END)
    renderSeeker()
    await nextTick()

    expect(screen.getByTestId('thermo-draft-submit')).toBeEnabled()
  })

  it('stays disabled with only a start point', async () => {
    const draft = useThermometerDraft()
    draft.stage(THERMO_Q)
    draft.setPoints(START, null)
    renderSeeker()
    await nextTick()

    expect(screen.getByTestId('thermo-draft-submit')).toBeDisabled()
  })

  it('asks the question with its vector attached on submit', async () => {
    const questions = useQuestionStore()
    const draft = useThermometerDraft()
    draft.stage(THERMO_Q)
    draft.setPoints(START, END)
    renderSeeker()
    await nextTick()

    await fireEvent.click(screen.getByTestId('thermo-draft-submit'))
    await nextTick()

    expect(questions.pendingQuestion?.questionId).toBe(THERMO_Q)
    expect(questions.pendingQuestion?.thermometerVector).toEqual({ start: START, end: END })
  })

  it('clears the draft after a successful submit', async () => {
    const draft = useThermometerDraft()
    draft.stage(THERMO_Q)
    draft.setPoints(START, END)
    renderSeeker()
    await nextTick()

    await fireEvent.click(screen.getByTestId('thermo-draft-submit'))
    await nextTick()

    expect(draft.questionId.value).toBeNull()
    expect(screen.queryByTestId('thermo-draft-panel')).not.toBeInTheDocument()
  })

  it('abandons the draft without asking anything', async () => {
    const questions = useQuestionStore()
    const draft = useThermometerDraft()
    draft.stage(THERMO_Q)
    draft.setPoints(START, END)
    renderSeeker()
    await nextTick()

    await fireEvent.click(screen.getByTestId('thermo-draft-cancel'))
    await nextTick()

    expect(questions.hasPendingQuestion).toBe(false)
    expect(draft.questionId.value).toBeNull()
    expect(screen.queryByTestId('thermo-draft-panel')).not.toBeInTheDocument()
  })

  it('reports the placed distance against the target', async () => {
    const draft = useThermometerDraft()
    draft.stage(THERMO_Q)
    draft.setPoints(START, END)
    renderSeeker()
    await nextTick()

    // ~804 m ≈ 0.5 mi — matches this question's target.
    expect(screen.getByTestId('thermo-draft-measured')).toHaveTextContent('0.5 mi')
  })

  it('warns when the placed span is far off target, without blocking submit', async () => {
    const draft = useThermometerDraft()
    draft.stage(THERMO_Q)
    draft.setPoints(START, { lat: 36.2, lng: -97.07 }) // ~8.9 km
    renderSeeker()
    await nextTick()

    expect(screen.getByTestId('thermo-draft-warning')).toBeInTheDocument()
    expect(screen.getByTestId('thermo-draft-submit')).toBeEnabled()
  })
})
