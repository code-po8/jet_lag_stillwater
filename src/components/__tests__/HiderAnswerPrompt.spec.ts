import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/vue'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import HiderAnswerPrompt from '../HiderAnswerPrompt.vue'
import { useQuestionStore } from '@/stores/questionStore'
import { useRoomStore } from '@/stores/roomStore'
import { useSync, __resetSyncSession } from '@/composables/useSync'
import { __resetQuestionCurseSync } from '@/composables/useQuestionCurseSync'
import { __resetGeolocation } from '@/composables/useGeolocation'

const RADAR_Q = 'radar-0.5-miles'

describe('HiderAnswerPrompt (QSYNC-005)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    __resetSyncSession()
    __resetQuestionCurseSync()
    __resetGeolocation()
  })
  afterEach(() => {
    cleanup()
    __resetSyncSession()
    __resetQuestionCurseSync()
    __resetGeolocation()
  })

  function enterRoom() {
    const room = useRoomStore()
    room.code = 'ABCD'
    room.rejoinToken = 'tok'
    room.self = { id: 'h1', name: 'Hank', role: 'hider', isHost: true, connected: true }
  }

  it('renders nothing when there is no pending question', () => {
    render(HiderAnswerPrompt)
    expect(screen.queryByTestId('hider-answer-prompt')).toBeNull()
  })

  it('shows the pending question text when one is pending', async () => {
    const questions = useQuestionStore()
    questions.askQuestion(RADAR_Q)

    render(HiderAnswerPrompt)
    await nextTick()

    expect(screen.getByTestId('hider-answer-prompt')).toBeInTheDocument()
    const q = questions.getQuestionById(RADAR_Q)!
    expect(screen.getByTestId('hider-answer-question')).toHaveTextContent(q.text)
  })

  it('answers "Yes" via the sync bridge, broadcasting question.answered in a room', async () => {
    enterRoom()
    const questions = useQuestionStore()
    questions.askQuestion(RADAR_Q)

    const sync = useSync()
    const sent: Array<{ kind: string; payload: unknown }> = []
    sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

    render(HiderAnswerPrompt)
    await nextTick()
    await fireEvent.click(screen.getByTestId('hider-answer-yes'))

    // Pending cleared locally and recorded.
    expect(questions.pendingQuestion).toBeNull()
    expect(questions.askedQuestions.find((a) => a.questionId === RADAR_Q)?.answer).toBe('Yes')
    // Broadcast to the seeker.
    expect(sent).toEqual([
      { kind: 'question.answered', payload: { questionId: RADAR_Q, answer: 'Yes' } },
    ])
  })

  it('answers "No" via the quick button', async () => {
    const questions = useQuestionStore()
    questions.askQuestion(RADAR_Q)

    render(HiderAnswerPrompt)
    await nextTick()
    await fireEvent.click(screen.getByTestId('hider-answer-no'))

    expect(questions.askedQuestions.find((a) => a.questionId === RADAR_Q)?.answer).toBe('No')
  })

  it('answers with free text and clears the input', async () => {
    const questions = useQuestionStore()
    questions.askQuestion(RADAR_Q)

    render(HiderAnswerPrompt)
    await nextTick()

    const input = screen.getByTestId('hider-answer-input') as HTMLInputElement
    await fireEvent.update(input, '1.2 miles')
    await fireEvent.click(screen.getByTestId('hider-answer-submit'))

    expect(questions.askedQuestions.find((a) => a.questionId === RADAR_Q)?.answer).toBe('1.2 miles')
  })

  it('disables the free-text submit until there is text', async () => {
    const questions = useQuestionStore()
    questions.askQuestion(RADAR_Q)
    render(HiderAnswerPrompt)
    await nextTick()
    expect(screen.getByTestId('hider-answer-submit')).toBeDisabled()
  })

  it('offline (no room) records the answer but does not broadcast', async () => {
    const questions = useQuestionStore()
    questions.askQuestion(RADAR_Q)

    const sync = useSync()
    const sent: unknown[] = []
    sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

    render(HiderAnswerPrompt)
    await nextTick()
    await fireEvent.click(screen.getByTestId('hider-answer-yes'))

    expect(questions.pendingQuestion).toBeNull()
    expect(sent).toHaveLength(0)
  })

  // THERMO-004: a thermometer question is answered "hotter" or "colder", never
  // yes/no. Offering Yes/No made the hider translate the answer themselves,
  // which is exactly the sort of ambiguity that ends up mis-shading the map.
  describe('thermometer answers (THERMO-004)', () => {
    const THERMO_Q = 'thermometer-0.5-miles'

    it('offers Hotter and Colder instead of Yes/No', async () => {
      const questions = useQuestionStore()
      questions.askQuestion(THERMO_Q)

      render(HiderAnswerPrompt)
      await nextTick()

      expect(screen.getByTestId('hider-answer-hotter')).toBeInTheDocument()
      expect(screen.getByTestId('hider-answer-colder')).toBeInTheDocument()
      expect(screen.queryByTestId('hider-answer-yes')).not.toBeInTheDocument()
      expect(screen.queryByTestId('hider-answer-no')).not.toBeInTheDocument()
    })

    it('keeps Yes/No for non-thermometer questions', async () => {
      const questions = useQuestionStore()
      questions.askQuestion(RADAR_Q)

      render(HiderAnswerPrompt)
      await nextTick()

      expect(screen.getByTestId('hider-answer-yes')).toBeInTheDocument()
      expect(screen.queryByTestId('hider-answer-hotter')).not.toBeInTheDocument()
    })

    it('records Hotter as the answer', async () => {
      const questions = useQuestionStore()
      questions.askQuestion(THERMO_Q)

      render(HiderAnswerPrompt)
      await nextTick()
      await fireEvent.click(screen.getByTestId('hider-answer-hotter'))

      expect(questions.pendingQuestion).toBeNull()
      const answered = questions.askedQuestions.find((q) => q.questionId === THERMO_Q)
      expect(answered?.answer).toBe('Hotter')
    })

    it('records Colder as the answer', async () => {
      const questions = useQuestionStore()
      questions.askQuestion(THERMO_Q)

      render(HiderAnswerPrompt)
      await nextTick()
      await fireEvent.click(screen.getByTestId('hider-answer-colder'))

      const answered = questions.askedQuestions.find((q) => q.questionId === THERMO_Q)
      expect(answered?.answer).toBe('Colder')
    })

    it('broadcasts the thermometer answer to the seeker', async () => {
      enterRoom()
      const questions = useQuestionStore()
      questions.askQuestion(THERMO_Q)
      const sync = useSync()
      const sent: Array<{ kind: string; payload: unknown }> = []
      sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

      render(HiderAnswerPrompt)
      await nextTick()
      await fireEvent.click(screen.getByTestId('hider-answer-colder'))

      expect(sent).toEqual([
        { kind: 'question.answered', payload: { questionId: THERMO_Q, answer: 'Colder' } },
      ])
    })

    it('clears the prompt once answered', async () => {
      const questions = useQuestionStore()
      questions.askQuestion(THERMO_Q)

      render(HiderAnswerPrompt)
      await nextTick()
      await fireEvent.click(screen.getByTestId('hider-answer-hotter'))
      await nextTick()

      expect(screen.queryByTestId('hider-answer-prompt')).not.toBeInTheDocument()
    })
  })
})
