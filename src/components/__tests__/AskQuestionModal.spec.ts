import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { nextTick } from 'vue'
import { render, screen, cleanup, fireEvent } from '@testing-library/vue'
import { createPinia, setActivePinia } from 'pinia'
import AskQuestionModal from '../AskQuestionModal.vue'
import { useQuestionStore } from '@/stores/questionStore'
import { useRoomStore } from '@/stores/roomStore'
import { useSync, __resetSyncSession } from '@/composables/useSync'
import { __resetQuestionCurseSync } from '@/composables/useQuestionCurseSync'
import { ALL_QUESTIONS } from '@/data/questions'
import { QUESTION_CATEGORIES, type Question } from '@/types/question'

describe('AskQuestionModal', () => {
  let testQuestion: Question

  beforeEach(() => {
    // Create a fresh Pinia instance before each test
    setActivePinia(createPinia())
    // The modal routes actions through the singleton sync bridge (QSYNC-004);
    // reset it (and the sync singleton it wraps) so each test gets a fresh
    // bridge bound to this test's stores. Offline (no room) → no broadcast.
    __resetSyncSession()
    __resetQuestionCurseSync()

    // Get a known question for testing
    testQuestion = ALL_QUESTIONS.find((q) => q.categoryId === 'matching')!
  })

  afterEach(() => {
    cleanup()
    __resetSyncSession()
    __resetQuestionCurseSync()
  })

  describe('modal display', () => {
    it('should not render when no question is provided', () => {
      render(AskQuestionModal, {
        props: {
          question: null,
        },
      })

      expect(screen.queryByTestId('ask-question-modal')).not.toBeInTheDocument()
    })

    it('should render modal when question is provided', () => {
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      expect(screen.getByTestId('ask-question-modal')).toBeInTheDocument()
    })

    it('should display question text', () => {
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      expect(screen.getByText(testQuestion.text)).toBeInTheDocument()
    })

    it('should display category name', () => {
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      const category = QUESTION_CATEGORIES.find((c) => c.id === testQuestion.categoryId)!
      expect(screen.getByText(category.name)).toBeInTheDocument()
    })

    it('should display draw/keep values', () => {
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      // Matching category has Draw 3, Keep 1
      expect(screen.getByText(/draw.*3/i)).toBeInTheDocument()
      expect(screen.getByText(/keep.*1/i)).toBeInTheDocument()
    })
  })

  describe('confirmation flow', () => {
    it('should show Ask and Cancel buttons', () => {
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      expect(screen.getByRole('button', { name: /ask/i })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /cancel/i })).toBeInTheDocument()
    })

    it('should emit cancel event when Cancel button is clicked', async () => {
      const onCancel = vi.fn()
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
          onCancel,
        },
      })

      await fireEvent.click(screen.getByRole('button', { name: /cancel/i }))

      expect(onCancel).toHaveBeenCalled()
    })

    // BUG-005 (issue #37) told the seeker, AFTER asking, that a travel line was
    // still needed on the Map tab. THERMO-002 removes the need for that nag: the
    // points are placed BEFORE the question is asked, so confirming here routes
    // to the map instead of asking and then explaining. A re-ask still goes
    // straight through, and still carries the hint.
    it('tells the seeker to set the line on the map after RE-asking a thermometer', async () => {
      const thermo = ALL_QUESTIONS.find((q) => q.categoryId === 'thermometer')!
      const store = useQuestionStore()
      // A re-ask requires the question to have been asked and answered already.
      store.askQuestion(thermo.id)
      store.answerQuestion(thermo.id, 'Hotter')

      render(AskQuestionModal, { props: { question: thermo, isReask: true } })

      await fireEvent.click(screen.getByTestId('ask-confirm-btn'))
      await nextTick()

      expect(screen.getByTestId('ask-confirmation')).toHaveTextContent(/map tab/i)
    })

    it('keeps the generic confirmation for non-thermometer questions', async () => {
      render(AskQuestionModal, { props: { question: testQuestion } })

      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))
      await nextTick()

      const confirmation = screen.getByTestId('ask-confirmation')
      expect(confirmation).toHaveTextContent(/waiting for hider/i)
      expect(confirmation).not.toHaveTextContent(/map tab/i)
    })

    // THERMO-001: the seeker has to know BEFORE committing that a thermometer
    // question requires placing a start/end pair on the map — the old modal only
    // said so afterwards, in the confirmation banner.
    describe('thermometer pre-ask briefing', () => {
      let thermo: Question

      beforeEach(() => {
        thermo = ALL_QUESTIONS.find((q) => q.id === 'thermometer-0.2-miles')!
      })

      it('explains the start/end requirement before the seeker commits', () => {
        render(AskQuestionModal, { props: { question: thermo } })

        const briefing = screen.getByTestId('thermo-briefing')
        expect(briefing).toBeInTheDocument()
        expect(briefing).toHaveTextContent(/start/i)
        expect(briefing).toHaveTextContent(/end/i)
      })

      it('states the target travel distance in the briefing', () => {
        render(AskQuestionModal, { props: { question: thermo } })

        expect(screen.getByTestId('thermo-briefing')).toHaveTextContent(/0\.2 mi/i)
      })

      it('does not show the briefing for non-thermometer questions', () => {
        render(AskQuestionModal, { props: { question: testQuestion } })

        expect(screen.queryByTestId('thermo-briefing')).not.toBeInTheDocument()
      })

      it('labels the confirm button so the map step is explicit', () => {
        render(AskQuestionModal, { props: { question: thermo } })

        expect(screen.getByTestId('ask-confirm-btn')).toHaveTextContent(/map/i)
      })

      it('still offers Cancel, and cancelling asks nothing', async () => {
        const store = useQuestionStore()
        render(AskQuestionModal, { props: { question: thermo } })

        await fireEvent.click(screen.getByRole('button', { name: /cancel/i }))

        expect(store.hasPendingQuestion).toBe(false)
      })

      it('emits placeVector with the question and target distance on confirm', async () => {
        const onPlaceVector = vi.fn()
        render(AskQuestionModal, { props: { question: thermo, onPlaceVector } })

        await fireEvent.click(screen.getByTestId('ask-confirm-btn'))
        await nextTick()

        expect(onPlaceVector).toHaveBeenCalledTimes(1)
        expect(onPlaceVector).toHaveBeenCalledWith({
          questionId: 'thermometer-0.2-miles',
          travelDistanceMeters: thermo.travelDistanceMeters,
        })
      })

      // THERMO-002: the vector is part of the question. Confirming here only
      // sends the seeker to the map to place points — the question is not asked
      // until they submit those points, so the hider is never alerted to a
      // thermometer question with nothing on it.
      it('does NOT ask the question yet — placing points comes first', async () => {
        const store = useQuestionStore()
        render(AskQuestionModal, { props: { question: thermo } })

        await fireEvent.click(screen.getByTestId('ask-confirm-btn'))
        await nextTick()

        expect(store.hasPendingQuestion).toBe(false)
        expect(store.pendingQuestion).toBeNull()
      })

      it('does not emit asked for a deferred thermometer confirm', async () => {
        const onAsked = vi.fn()
        render(AskQuestionModal, { props: { question: thermo, onAsked } })

        await fireEvent.click(screen.getByTestId('ask-confirm-btn'))
        await nextTick()

        expect(onAsked).not.toHaveBeenCalled()
      })

      it('asks a NON-thermometer question immediately, as before', async () => {
        const store = useQuestionStore()
        render(AskQuestionModal, { props: { question: testQuestion } })

        await fireEvent.click(screen.getByTestId('ask-confirm-btn'))
        await nextTick()

        expect(store.pendingQuestion?.questionId).toBe(testQuestion.id)
      })

      it('does not emit placeVector for a non-thermometer question', async () => {
        const onPlaceVector = vi.fn()
        render(AskQuestionModal, { props: { question: testQuestion, onPlaceVector } })

        await fireEvent.click(screen.getByTestId('ask-confirm-btn'))
        await nextTick()

        expect(onPlaceVector).not.toHaveBeenCalled()
      })
    })

    it('should mark question as pending when Ask button is clicked', async () => {
      const store = useQuestionStore()
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      expect(store.hasPendingQuestion).toBe(true)
      expect(store.pendingQuestion?.questionId).toBe(testQuestion.id)
    })

    it('should emit asked event with draw/keep values when Ask button is clicked', async () => {
      const onAsked = vi.fn()
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
          onAsked,
        },
      })

      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      expect(onAsked).toHaveBeenCalledWith({
        questionId: testQuestion.id,
        cardsDraw: 3,
        cardsKeep: 1,
      })
    })
  })

  describe('answer recording', () => {
    it('should show answer input after question is asked', async () => {
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      // Ask the question first
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      // Should now show answer section
      expect(screen.getByTestId('answer-section')).toBeInTheDocument()
    })

    it('should show Submit Answer button after question is asked', async () => {
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      expect(screen.getByRole('button', { name: /submit answer/i })).toBeInTheDocument()
    })

    it('should record answer when Submit Answer is clicked', async () => {
      const store = useQuestionStore()
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      // Ask the question
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      // Enter answer
      const answerInput = screen.getByPlaceholderText(/enter the hider's answer/i)
      await fireEvent.update(answerInput, 'Yes, same airport')

      // Submit answer
      await fireEvent.click(screen.getByRole('button', { name: /submit answer/i }))

      // Should have recorded the answer
      expect(store.hasPendingQuestion).toBe(false)
      expect(store.askedQuestions).toHaveLength(1)
      expect(store.askedQuestions[0]!.answer).toBe('Yes, same airport')
    })

    it('should emit answered event when answer is submitted', async () => {
      const onAnswered = vi.fn()
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
          onAnswered,
        },
      })

      // Ask the question
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      // Enter and submit answer
      const answerInput = screen.getByPlaceholderText(/enter the hider's answer/i)
      await fireEvent.update(answerInput, 'Yes')
      await fireEvent.click(screen.getByRole('button', { name: /submit answer/i }))

      expect(onAnswered).toHaveBeenCalledWith({
        questionId: testQuestion.id,
        answer: 'Yes',
      })
    })
  })

  describe('toast/notification', () => {
    it('should show confirmation message after question is asked', async () => {
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      // Should show confirmation that question was asked
      expect(screen.getByText(/question asked/i)).toBeInTheDocument()
    })
  })

  describe('sync broadcast (QSYNC-004)', () => {
    it('broadcasts question.asked over the wire when asking in a room', async () => {
      // In a room, the ask must go through the bridge and emit a game.event so
      // the hider sees it — this is the integration QSYNC-004 wires up.
      const room = useRoomStore()
      room.code = 'ABCD'
      room.rejoinToken = 'tok'
      room.self = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }

      const sync = useSync()
      const sent: Array<{ kind: string; payload: unknown }> = []
      sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

      render(AskQuestionModal, { props: { question: testQuestion } })
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({
        kind: 'question.asked',
        payload: { questionId: testQuestion.id },
      })
    })

    it('does NOT broadcast when offline (no room)', async () => {
      const sync = useSync()
      const sent: unknown[] = []
      sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

      render(AskQuestionModal, { props: { question: testQuestion } })
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      expect(sent).toHaveLength(0)
    })
  })

  describe('pending question state', () => {
    it('should show answer mode when question is already pending', async () => {
      const store = useQuestionStore()
      // Pre-mark question as pending
      store.askQuestion(testQuestion.id)

      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      // Should show answer section directly
      expect(screen.getByTestId('answer-section')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /^ask$/i })).not.toBeInTheDocument()
    })
  })

  describe('answer submission and card draw', () => {
    it('should emit cardDraw event when answer is submitted', async () => {
      const onCardDraw = vi.fn()
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
          onCardDraw,
        },
      })

      // Ask the question
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      // Enter and submit answer
      const answerInput = screen.getByPlaceholderText(/enter the hider's answer/i)
      await fireEvent.update(answerInput, 'Yes')
      await fireEvent.click(screen.getByRole('button', { name: /submit answer/i }))

      expect(onCardDraw).toHaveBeenCalledWith({
        cardsDraw: 3,
        cardsKeep: 1,
      })
    })

    it('should show confirmation toast when answer is recorded', async () => {
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      // Ask the question
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      // Enter and submit answer
      const answerInput = screen.getByPlaceholderText(/enter the hider's answer/i)
      await fireEvent.update(answerInput, 'Yes')
      await fireEvent.click(screen.getByRole('button', { name: /submit answer/i }))

      // Should show answer recorded confirmation
      expect(screen.getByText(/answer recorded/i)).toBeInTheDocument()
    })
  })

  describe('veto handling', () => {
    it('should show Veto button when question is pending', async () => {
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      // Ask the question
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      // Should show Veto button
      expect(screen.getByRole('button', { name: /veto/i })).toBeInTheDocument()
    })

    it('should return question to available when Veto is clicked', async () => {
      const store = useQuestionStore()
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      // Ask the question
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))
      expect(store.hasPendingQuestion).toBe(true)

      // Click Veto
      await fireEvent.click(screen.getByRole('button', { name: /veto/i }))

      // Question should no longer be pending
      expect(store.hasPendingQuestion).toBe(false)
      // Question should NOT be in asked questions (returned to available)
      expect(store.askedQuestions).toHaveLength(0)
    })

    it('should emit cardDraw event when Veto is clicked (hider still gets cards)', async () => {
      const onCardDraw = vi.fn()
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
          onCardDraw,
        },
      })

      // Ask the question
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      // Click Veto
      await fireEvent.click(screen.getByRole('button', { name: /veto/i }))

      expect(onCardDraw).toHaveBeenCalledWith({
        cardsDraw: 3,
        cardsKeep: 1,
      })
    })

    it('should emit vetoed event when Veto is clicked', async () => {
      const onVetoed = vi.fn()
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
          onVetoed,
        },
      })

      // Ask the question
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      // Click Veto
      await fireEvent.click(screen.getByRole('button', { name: /veto/i }))

      expect(onVetoed).toHaveBeenCalledWith({
        questionId: testQuestion.id,
      })
    })

    it('should show confirmation when question is vetoed', async () => {
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      // Ask the question
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      // Click Veto
      await fireEvent.click(screen.getByRole('button', { name: /veto/i }))

      expect(screen.getByText(/question vetoed/i)).toBeInTheDocument()
    })
  })

  describe('randomize handling', () => {
    it('should show Randomize button when question is pending', async () => {
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      // Ask the question
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      // Should show Randomize button
      expect(screen.getByRole('button', { name: /randomize/i })).toBeInTheDocument()
    })

    it('should replace question with random question from same category when Randomize is clicked', async () => {
      const store = useQuestionStore()
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      // Ask the question
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))
      const originalPendingId = store.pendingQuestion?.questionId

      // Click Randomize
      await fireEvent.click(screen.getByRole('button', { name: /randomize/i }))

      // Should have a different pending question from same category
      expect(store.hasPendingQuestion).toBe(true)
      expect(store.pendingQuestion?.questionId).not.toBe(originalPendingId)
      expect(store.pendingQuestion?.categoryId).toBe(testQuestion.categoryId)
    })

    it('should emit randomized event with new question when Randomize is clicked', async () => {
      const onRandomized = vi.fn()
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
          onRandomized,
        },
      })

      // Ask the question
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      // Click Randomize
      await fireEvent.click(screen.getByRole('button', { name: /randomize/i }))

      expect(onRandomized).toHaveBeenCalled()
      const calledWith = onRandomized.mock.calls[0]![0]
      expect(calledWith.originalQuestionId).toBe(testQuestion.id)
      expect(calledWith.newQuestionId).toBeDefined()
      expect(calledWith.newQuestionId).not.toBe(testQuestion.id)
    })

    it('should show the new question text after Randomize', async () => {
      const store = useQuestionStore()
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      // Ask the question
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      // Click Randomize
      await fireEvent.click(screen.getByRole('button', { name: /randomize/i }))

      // Should display the new question
      const newQuestion = store.getQuestionById(store.pendingQuestion!.questionId)
      expect(screen.getByText(newQuestion!.text)).toBeInTheDocument()
    })

    it('should show confirmation when question is randomized', async () => {
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
        },
      })

      // Ask the question
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      // Click Randomize
      await fireEvent.click(screen.getByRole('button', { name: /randomize/i }))

      expect(screen.getByText(/question randomized/i)).toBeInTheDocument()
    })
  })

  describe('re-ask mode (Q-006)', () => {
    it('should display doubled draw/keep values when isReask is true', () => {
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
          isReask: true,
        },
      })

      // Matching category normally has Draw 3, Keep 1
      // With 2x cost, should show Draw 6, Keep 2
      expect(screen.getByText(/draw.*6/i)).toBeInTheDocument()
      expect(screen.getByText(/keep.*2/i)).toBeInTheDocument()
    })

    it('should show re-ask indicator in header when isReask is true', () => {
      render(AskQuestionModal, {
        props: {
          question: testQuestion,
          isReask: true,
        },
      })

      // Should indicate this is a re-ask with doubled cost
      expect(screen.getByText(/re-?ask|2x.*cost|double/i)).toBeInTheDocument()
    })

    it('should use reaskQuestion action instead of askQuestion when isReask is true', async () => {
      const store = useQuestionStore()
      // Pre-ask and answer the question so it can be re-asked
      store.askQuestion(testQuestion.id)
      store.answerQuestion(testQuestion.id, 'First answer')

      render(AskQuestionModal, {
        props: {
          question: testQuestion,
          isReask: true,
        },
      })

      await fireEvent.click(screen.getByRole('button', { name: /ask|re-?ask/i }))

      // Should have marked as pending with isReask flag
      expect(store.hasPendingQuestion).toBe(true)
      expect(store.pendingQuestion?.isReask).toBe(true)
    })

    it('should emit asked event with doubled draw/keep values when isReask is true', async () => {
      const store = useQuestionStore()
      const onAsked = vi.fn()

      // Pre-ask and answer the question so it can be re-asked
      store.askQuestion(testQuestion.id)
      store.answerQuestion(testQuestion.id, 'First answer')

      render(AskQuestionModal, {
        props: {
          question: testQuestion,
          isReask: true,
          onAsked,
        },
      })

      await fireEvent.click(screen.getByRole('button', { name: /ask|re-?ask/i }))

      // Should emit doubled values (3*2=6 draw, 1*2=2 keep)
      expect(onAsked).toHaveBeenCalledWith({
        questionId: testQuestion.id,
        cardsDraw: 6,
        cardsKeep: 2,
      })
    })

    it('should emit cardDraw event with doubled values when answer is submitted for re-ask', async () => {
      const store = useQuestionStore()
      const onCardDraw = vi.fn()

      // Pre-ask and answer the question so it can be re-asked
      store.askQuestion(testQuestion.id)
      store.answerQuestion(testQuestion.id, 'First answer')

      render(AskQuestionModal, {
        props: {
          question: testQuestion,
          isReask: true,
          onCardDraw,
        },
      })

      // Ask the re-ask question
      await fireEvent.click(screen.getByRole('button', { name: /ask|re-?ask/i }))

      // Enter and submit answer
      const answerInput = screen.getByPlaceholderText(/enter the hider's answer/i)
      await fireEvent.update(answerInput, 'Updated answer')
      await fireEvent.click(screen.getByRole('button', { name: /submit answer/i }))

      // Should emit doubled values
      expect(onCardDraw).toHaveBeenCalledWith({
        cardsDraw: 6,
        cardsKeep: 2,
      })
    })
  })

  // Issue #25: Seeker doesn't see answered question
  describe('issue #25 - answer readability, submit, and remote answer sync', () => {
    /** Bug #2: the answer textbox rendered near-white text on a white card. */
    it('renders the answer input with an explicit dark text color (readable on white)', async () => {
      render(AskQuestionModal, { props: { question: testQuestion } })

      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))

      const answerInput = screen.getByPlaceholderText(/enter the hider's answer/i)
      // Must set an explicit dark text color so it does not inherit the near-white
      // body text (var(--color-ui-text-primary) = #f8fafc) on the white modal card.
      expect(answerInput.className).toMatch(/\btext-gray-900\b/)
    })

    /** Bug #3: submitting recorded the answer but never closed the modal. */
    // Submitting used to close the modal outright (issue #25, fixing a submit
    // that appeared to do nothing). THERMO-004 keeps the modal open just long
    // enough to show the recorded answer read-only; Done dismisses it.
    it('shows the recorded answer on submit, then closes on Done', async () => {
      const onClose = vi.fn()
      render(AskQuestionModal, { props: { question: testQuestion, onClose } })

      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))
      const answerInput = screen.getByPlaceholderText(/enter the hider/i)
      await fireEvent.update(answerInput, 'Yes')
      await fireEvent.click(screen.getByRole('button', { name: /submit answer/i }))
      await nextTick()

      expect(screen.getByTestId('answer-result')).toHaveTextContent('Yes')
      expect(onClose).not.toHaveBeenCalled()

      await fireEvent.click(screen.getByTestId('answer-result-done'))
      expect(onClose).toHaveBeenCalled()
    })

    /** Bug #3: an empty answer must not record or close — nothing silently lost. */
    it('does not record or close when submitting an empty answer', async () => {
      const store = useQuestionStore()
      const onClose = vi.fn()
      render(AskQuestionModal, { props: { question: testQuestion, onClose } })

      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))
      await fireEvent.click(screen.getByRole('button', { name: /submit answer/i }))

      expect(store.hasPendingQuestion).toBe(true)
      expect(store.askedQuestions).toHaveLength(0)
      expect(onClose).not.toHaveBeenCalled()
    })

    /**
     * Bug #1: while the seeker's modal is open awaiting the answer, the hider
     * answers (in-app, synced via the store clearing pendingQuestion + pushing to
     * askedQuestions). The modal must surface that answer instead of silently
     * reverting to the "Ask" prompt.
     *
     * THERMO-004 changed WHERE it surfaces: the modal used to emit close
     * immediately, yanking itself away before the seeker could read the answer.
     * It now shows the answer read-only and lets the seeker dismiss it.
     */
    it('surfaces a remotely-received answer without closing itself', async () => {
      const store = useQuestionStore()
      const onClose = vi.fn()
      render(AskQuestionModal, { props: { question: testQuestion, onClose } })

      // Seeker asks; modal is now in answer mode awaiting the hider.
      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))
      expect(screen.getByTestId('answer-section')).toBeInTheDocument()

      // Hider answers on their device — arrives as a store mutation on the seeker.
      store.answerQuestion(testQuestion.id, 'No')
      await nextTick()

      // The received answer is shown to the seeker, read-only...
      expect(screen.getByTestId('answer-result')).toHaveTextContent('No')
      // ...and the modal stays put rather than vanishing mid-read.
      expect(onClose).not.toHaveBeenCalled()
    })

    it('still notifies the parent that a remote answer arrived', async () => {
      const store = useQuestionStore()
      const onRemoteAnswered = vi.fn()
      render(AskQuestionModal, { props: { question: testQuestion, onRemoteAnswered } })

      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))
      store.answerQuestion(testQuestion.id, 'No')
      await nextTick()

      expect(onRemoteAnswered).toHaveBeenCalledWith({
        questionId: testQuestion.id,
        answer: 'No',
      })
    })
  })

  // THERMO-004: once answered — by the hider in-app or by the seeker entering an
  // out-of-band answer — the seeker sees the result read-only, and the answer
  // controls are gone so there is nothing left to submit.
  describe('read-only answer result (THERMO-004)', () => {
    it('replaces the answer controls with the result', async () => {
      const store = useQuestionStore()
      render(AskQuestionModal, { props: { question: testQuestion } })

      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))
      store.answerQuestion(testQuestion.id, 'Yes')
      await nextTick()

      expect(screen.getByTestId('answer-result')).toHaveTextContent('Yes')
      expect(screen.queryByTestId('answer-section')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /submit answer/i })).not.toBeInTheDocument()
    })

    it('offers a dismiss control that closes the modal', async () => {
      const store = useQuestionStore()
      const onClose = vi.fn()
      render(AskQuestionModal, { props: { question: testQuestion, onClose } })

      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))
      store.answerQuestion(testQuestion.id, 'Yes')
      await nextTick()

      await fireEvent.click(screen.getByTestId('answer-result-done'))
      expect(onClose).toHaveBeenCalled()
    })

    it('shows a thermometer answer read-only too', async () => {
      const thermo = ALL_QUESTIONS.find((q) => q.id === 'thermometer-0.5-miles')!
      const store = useQuestionStore()
      // Asked with its vector, as the THERMO-002 flow does.
      store.askQuestion(thermo.id, undefined, {
        start: { lat: 36.12, lng: -97.07 },
        end: { lat: 36.13, lng: -97.06 },
      })

      render(AskQuestionModal, { props: { question: thermo } })
      await nextTick()

      store.answerQuestion(thermo.id, 'Hotter')
      await nextTick()

      expect(screen.getByTestId('answer-result')).toHaveTextContent('Hotter')
    })

    it('shows the result after the seeker enters an out-of-band answer', async () => {
      render(AskQuestionModal, { props: { question: testQuestion } })

      await fireEvent.click(screen.getByRole('button', { name: /ask/i }))
      await fireEvent.update(screen.getByPlaceholderText(/enter the hider/i), 'Yes')
      await fireEvent.click(screen.getByRole('button', { name: /submit answer/i }))
      await nextTick()

      expect(screen.getByTestId('answer-result')).toHaveTextContent('Yes')
    })
  })
})
