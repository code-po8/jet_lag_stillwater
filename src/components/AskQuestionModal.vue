<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { useQuestionStore } from '@/stores/questionStore'
import { useQuestionCurseSync } from '@/composables/useQuestionCurseSync'
import { getCategoryById, QuestionCategoryId, GameSize, type Question } from '@/types/question'
import { formatMiles } from '@/utils/distanceUnits'

interface Props {
  question: Question | null
  isReask?: boolean
  /**
   * Play area size (THERMO-003). Only used to derive the response deadline —
   * some categories' answer windows scale with the play area, and a deadline
   * computed at the wrong size would make the timer count a 20-minute question
   * down to 10.
   */
  gameSize?: GameSize
}

const props = withDefaults(defineProps<Props>(), {
  isReask: false,
  gameSize: GameSize.Small,
})

const emit = defineEmits<{
  cancel: []
  close: []
  asked: [{ questionId: string; cardsDraw: number; cardsKeep: number }]
  answered: [{ questionId: string; answer: string }]
  remoteAnswered: [{ questionId: string; answer: string }]
  cardDraw: [{ cardsDraw: number; cardsKeep: number }]
  vetoed: [{ questionId: string }]
  randomized: [{ originalQuestionId: string; newQuestionId: string }]
  /**
   * A thermometer question was confirmed and now needs its travel vector
   * (THERMO-001). The parent routes the seeker to the Map tab with the placement
   * tool already armed for `questionId` — previously the seeker had to find the
   * Map tab and press "Place pins" themselves, so the vector often never got sent.
   */
  placeVector: [{ questionId: string; travelDistanceMeters: number | undefined }]
}>()

const questionStore = useQuestionStore()
// Route question actions through the sync bridge (QSYNC-004) so they broadcast
// to the room (ask/re-ask/randomize/answer/veto). The bridge wraps the same
// questionStore actions and only emits when in a room, so offline play is
// unchanged. `questionStore` is still used directly for read-only lookups
// (pendingQuestion / getQuestionById) below.
const questionSync = useQuestionCurseSync()

// State for answer input
const answerText = ref('')
const showConfirmation = ref(false)
const confirmationMessage = ref('')
// True once the seeker submits an answer from THIS modal, so the pendingQuestion
// watcher can distinguish a local answer from a remote one (issue #25).
const answeredLocally = ref(false)
/**
 * The recorded answer, once the question has been answered by either device
 * (THERMO-004). Its presence switches the modal to a read-only result view —
 * the answer controls are gone, so there is nothing left to submit, and the
 * seeker dismisses it when they've read it.
 */
const recordedAnswer = ref<string | null>(null)

// Get category info for the question
const category = computed(() => {
  if (!props.question) return null
  return getCategoryById(props.question.categoryId)
})

// Get draw/keep values, doubled if isReask
const cardsDraw = computed(() => {
  if (!category.value) return 0
  return props.isReask ? category.value.cardsDraw * 2 : category.value.cardsDraw
})

const cardsKeep = computed(() => {
  if (!category.value) return 0
  return props.isReask ? category.value.cardsKeep * 2 : category.value.cardsKeep
})

// Check if this question is already pending (to show answer mode directly)
const isAlreadyPending = computed(() => {
  return questionStore.pendingQuestion?.questionId === props.question?.id
})

// Get the currently displayed question (may differ from prop after randomize)
const displayedQuestion = computed(() => {
  // If there's a pending question in the store that matches our initial question's category,
  // use the pending question (it may have been randomized)
  if (
    questionStore.pendingQuestion &&
    props.question &&
    questionStore.pendingQuestion.categoryId === props.question.categoryId
  ) {
    return questionStore.getQuestionById(questionStore.pendingQuestion.questionId)
  }
  return props.question
})

// Show answer section when question is pending
const showAnswerSection = computed(() => {
  return isAlreadyPending.value || showConfirmation.value
})

// ── Thermometer briefing (THERMO-001) ────────────────────────────────────────
// A thermometer question isn't complete without a start→end travel vector, but
// the modal used to mention that only AFTER the seeker committed. Surface the
// requirement (and the target distance) up front, and label the confirm button
// so the map step reads as part of asking rather than a surprise follow-up.

const isThermometer = computed(
  () => displayedQuestion.value?.categoryId === QuestionCategoryId.Thermometer,
)

/** The question's target travel distance as a short label, e.g. "0.2 mi". */
const thermoDistanceLabel = computed(() => {
  const meters = displayedQuestion.value?.travelDistanceMeters
  return meters === undefined ? null : formatMiles(meters)
})

const confirmLabel = computed(() => (isThermometer.value ? 'Ask & open map' : 'Ask'))

// Reset state when question changes
watch(
  () => props.question,
  () => {
    answerText.value = ''
    showConfirmation.value = false
    confirmationMessage.value = ''
    answeredLocally.value = false
    recordedAnswer.value = null
  },
)

// Remote-answer sync (issue #25): while the seeker's modal is open awaiting the
// answer, the hider may answer on their device. That arrives as a store mutation
// (pendingQuestion cleared, answer pushed to askedQuestions). Detect the pending
// question for THIS modal disappearing without a local submit, surface the
// received answer, and ask the parent to close — instead of silently reverting
// to the "Ask" prompt.
watch(
  () => questionStore.pendingQuestion,
  (pending, prev) => {
    // Only react to a pending question being CLEARED (not asked/randomized).
    if (pending !== null || prev === null) return
    // Ignore our own local submit — handleSubmitAnswer already closed the modal.
    if (answeredLocally.value) return
    // Only if the question that cleared is the one this modal is showing.
    if (!props.question || prev.questionId !== props.question.id) return

    // Only treat this as a remote ANSWER if the question actually landed in
    // askedQuestions with an answer. A local veto also clears pendingQuestion but
    // records no answer — leave its existing in-modal confirmation flow alone.
    const answered = questionStore.askedQuestions.find(
      (q) => q.questionId === prev.questionId && !q.vetoed,
    )
    if (!answered) return

    // THERMO-004: show the answer read-only rather than emitting close. The
    // modal used to yank itself away the instant the hider answered, so the
    // seeker often never saw what was said — the whole point of waiting here.
    recordedAnswer.value = answered.answer
    emit('remoteAnswered', { questionId: prev.questionId, answer: answered.answer })
  },
)

function handleCancel() {
  emit('cancel')
}

function handleAsk() {
  if (!props.question || !category.value) return

  // THERMO-002: a thermometer question is incomplete without its travel vector,
  // so confirming here does NOT ask it. Stage it instead and route the seeker to
  // the map; the question is asked (with the points attached) when they submit
  // there. This is what stops the hider being alerted to a thermometer question
  // that has no points on it and therefore cannot be answered.
  //
  // A re-ask is excluded: the question is already in the asked list and the
  // seeker is paying double for a repeat, so it follows the normal ask path.
  if (props.question.categoryId === QuestionCategoryId.Thermometer && !props.isReask) {
    emit('placeVector', {
      questionId: props.question.id,
      travelDistanceMeters: props.question.travelDistanceMeters,
    })
    return
  }

  // Use reaskQuestion for re-asks, askQuestion for normal asks. Routed through
  // the sync bridge so the ask broadcasts to the room (QSYNC-004).
  const result = props.isReask
    ? questionSync.reaskQuestion(props.question.id)
    : questionSync.askQuestion(props.question.id, undefined, props.gameSize)

  if (result.success) {
    showConfirmation.value = true
    const base = props.isReask
      ? "Question re-asked (2x cost)! Waiting for hider's response."
      : "Question asked! Waiting for hider's response."
    // A thermometer question isn't answerable until the seeker sets the travel
    // line on the Map tab (BUG-005) — say so here rather than leaving them to
    // discover the map panel on their own.
    confirmationMessage.value =
      props.question.categoryId === QuestionCategoryId.Thermometer
        ? `${base} Next: set your start and end points on the Map tab.`
        : base
    emit('asked', {
      questionId: props.question.id,
      cardsDraw: result.cardsDraw!,
      cardsKeep: result.cardsKeep!,
    })
    // A thermometer RE-ask still needs its points set (the normal ask path above
    // stages them before asking, but a re-ask goes straight through).
    if (props.question.categoryId === QuestionCategoryId.Thermometer) {
      emit('placeVector', {
        questionId: props.question.id,
        travelDistanceMeters: props.question.travelDistanceMeters,
      })
    }
  }
}

function handleSubmitAnswer() {
  if (!displayedQuestion.value || !category.value) return

  // Guard empty answers: recording a blank answer silently loses the question
  // (issue #25). Do nothing until the seeker types something.
  const answer = answerText.value.trim()
  if (!answer) return

  const result = questionSync.answerQuestion(displayedQuestion.value.id, answer)
  if (result.success) {
    // Mark this as a locally-driven answer so the pendingQuestion watcher does
    // not also treat the resulting clear as a remote answer.
    answeredLocally.value = true
    confirmationMessage.value = 'Answer recorded! Hider draws cards.'
    // Show the same read-only result as a remotely-received answer (THERMO-004),
    // so an out-of-band answer the seeker transcribed and one the hider sent
    // in-app end up looking identical.
    recordedAnswer.value = answer
    emit('answered', {
      questionId: displayedQuestion.value.id,
      answer,
    })
    emit('cardDraw', {
      cardsDraw: cardsDraw.value,
      cardsKeep: cardsKeep.value,
    })
  }
}

function handleVeto() {
  if (!displayedQuestion.value || !category.value) return

  const result = questionSync.vetoQuestion(displayedQuestion.value.id)
  if (result.success) {
    confirmationMessage.value = 'Question vetoed! Returned to available.'
    emit('vetoed', {
      questionId: displayedQuestion.value.id,
    })
    emit('cardDraw', {
      cardsDraw: result.cardsDraw!,
      cardsKeep: result.cardsKeep!,
    })
  }
}

function handleRandomize() {
  if (!displayedQuestion.value) return

  const originalId = displayedQuestion.value.id
  const result = questionSync.randomizeQuestion(originalId)
  if (result.success) {
    confirmationMessage.value = 'Question randomized! Answer the new question.'
    emit('randomized', {
      originalQuestionId: originalId,
      newQuestionId: result.newQuestionId!,
    })
  }
}
</script>

<template>
  <div
    v-if="displayedQuestion && category"
    data-testid="ask-question-modal"
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
  >
    <div class="w-full max-w-md rounded-lg bg-white shadow-xl">
      <!-- Header -->
      <div class="border-b border-gray-200 px-6 py-4">
        <div class="flex items-center justify-between">
          <div>
            <span class="text-lg font-semibold">{{ category.name }}</span>
            <span
              v-if="isReask"
              class="ml-2 rounded bg-blue-100 px-2 py-0.5 text-xs font-medium text-blue-700"
            >
              Re-ask (2x cost)
            </span>
          </div>
          <div class="text-right text-sm text-gray-600">
            <div>Draw {{ cardsDraw }}</div>
            <div>Keep {{ cardsKeep }}</div>
          </div>
        </div>
      </div>

      <!-- Content -->
      <div class="px-6 py-4">
        <p class="mb-4 text-gray-800">{{ displayedQuestion.text }}</p>

        <!--
          Thermometer briefing (THERMO-001): explain the start/end requirement
          and the target distance BEFORE the seeker commits, so the map step
          isn't a surprise discovered after the question is already sent.
        -->
        <div
          v-if="isThermometer && !showAnswerSection"
          data-testid="thermo-briefing"
          class="mb-4 rounded-md bg-amber-50 p-3 text-sm text-amber-900"
        >
          <p v-if="displayedQuestion.instructions" class="mb-2">
            {{ displayedQuestion.instructions }}
          </p>
          <p v-if="thermoDistanceLabel" class="font-medium">
            Target travel distance: {{ thermoDistanceLabel }}
          </p>
          <p class="mt-2">
            Next you'll place a <strong>start</strong> and an <strong>end</strong> point on the map,
            then send them to the hider.
          </p>
        </div>

        <!-- Confirmation message -->
        <div
          v-if="confirmationMessage"
          data-testid="ask-confirmation"
          class="mb-4 rounded-md bg-green-50 p-3 text-sm text-green-800"
        >
          {{ confirmationMessage }}
        </div>

        <!--
          Read-only result (THERMO-004): once answered — by the hider in-app or
          by the seeker transcribing an out-of-band answer — show what was said
          and stop offering controls that would submit it again.
        -->
        <div
          v-if="recordedAnswer !== null"
          data-testid="answer-result"
          class="rounded-md bg-blue-50 p-4 text-center"
        >
          <p class="text-xs font-medium uppercase tracking-wide text-blue-700">Hider answered</p>
          <p class="mt-1 text-2xl font-semibold text-blue-900">{{ recordedAnswer }}</p>
        </div>

        <!-- Answer section (shown after question is asked, before it's answered) -->
        <div v-else-if="showAnswerSection" data-testid="answer-section" class="space-y-3">
          <label class="block text-sm font-medium text-gray-700">
            Answered out of the app? Record it here:
          </label>
          <input
            v-model="answerText"
            type="text"
            placeholder="Enter the hider's answer..."
            class="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 placeholder-gray-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
        </div>
      </div>

      <!-- Footer / Actions -->
      <div
        class="flex flex-col gap-3 border-t border-gray-200 px-6 py-4 sm:flex-row sm:flex-wrap sm:justify-end"
      >
        <!-- Answered (THERMO-004): nothing left to do but dismiss. -->
        <template v-if="recordedAnswer !== null">
          <button
            type="button"
            data-testid="answer-result-done"
            class="min-h-11 rounded-md bg-blue-600 px-4 py-3 text-sm font-medium text-white hover:bg-blue-700"
            @click="emit('close')"
          >
            Done
          </button>
        </template>
        <template v-else-if="!showAnswerSection">
          <button
            type="button"
            class="min-h-11 rounded-md border border-gray-300 bg-white px-4 py-3 text-sm font-medium text-gray-700 hover:bg-gray-50"
            @click="handleCancel"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="ask-confirm-btn"
            class="min-h-11 rounded-md bg-blue-600 px-4 py-3 text-sm font-medium text-white hover:bg-blue-700"
            @click="handleAsk"
          >
            {{ confirmLabel }}
          </button>
        </template>
        <template v-else>
          <button
            type="button"
            class="min-h-11 rounded-md border border-orange-300 bg-orange-50 px-4 py-3 text-sm font-medium text-orange-700 hover:bg-orange-100"
            @click="handleVeto"
          >
            Veto
          </button>
          <button
            type="button"
            class="min-h-11 rounded-md border border-purple-300 bg-purple-50 px-4 py-3 text-sm font-medium text-purple-700 hover:bg-purple-100"
            @click="handleRandomize"
          >
            Randomize
          </button>
          <button
            type="button"
            class="min-h-11 rounded-md bg-blue-600 px-4 py-3 text-sm font-medium text-white hover:bg-blue-700"
            @click="handleSubmitAnswer"
          >
            Submit Answer
          </button>
        </template>
      </div>
    </div>
  </div>
</template>
