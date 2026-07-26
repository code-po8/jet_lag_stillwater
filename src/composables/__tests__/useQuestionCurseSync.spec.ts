import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { useQuestionCurseSync, __resetQuestionCurseSync } from '../useQuestionCurseSync'
import { useRoomStore } from '@/stores/roomStore'
import { useQuestionStore } from '@/stores/questionStore'
import {
  useSync,
  createSyncSession,
  __resetSyncSession,
  __setSyncSession,
} from '@/composables/useSync'
import { useGeolocation, __resetGeolocation } from '@/composables/useGeolocation'
import type { SyncService, SyncStatus } from '@/services/sync/syncService'
import type { QuestionLogEntry, ServerMessage } from '@/services/sync/protocol'

// A real radar question id from the data set.
const RADAR_Q = 'radar-0.5-miles'

describe('useQuestionCurseSync (MULTI-003b-2)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    __resetSyncSession()
    __resetQuestionCurseSync()
    __resetGeolocation()
  })
  afterEach(() => {
    __resetSyncSession()
    __resetQuestionCurseSync()
    __resetGeolocation()
  })

  function enterRoom() {
    const room = useRoomStore()
    room.code = 'ABCD'
    room.rejoinToken = 'tok'
    room.self = { id: 's1', name: 'Sue', role: 'seeker', isHost: false, connected: true }
  }

  /** Seed the singleton tracker's live position (as if a GPS fix arrived). */
  function setOwnPosition(lat: number, lng: number) {
    useGeolocation().ownPosition.value = { lat, lng, accuracy: 5, ts: 1000 }
  }

  it('emits question.asked when a local ask succeeds in a room', () => {
    enterRoom()
    const sync = useSync()
    const sent: Array<{ kind: string; payload: unknown }> = []
    sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

    const bridge = useQuestionCurseSync()
    bridge.askQuestion(RADAR_Q)

    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      kind: 'question.asked',
      payload: { questionId: RADAR_Q },
    })
  })

  it('does NOT emit when offline (no room)', () => {
    const sync = useSync()
    const sent: unknown[] = []
    sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

    const bridge = useQuestionCurseSync()
    bridge.askQuestion(RADAR_Q)
    expect(sent).toHaveLength(0)
  })

  it('applies an inbound question.asked to the local store', () => {
    enterRoom()
    const questions = useQuestionStore()
    const bridge = useQuestionCurseSync()

    bridge.applyRemoteEvent('question.asked', { questionId: RADAR_Q })
    expect(questions.pendingQuestion?.questionId).toBe(RADAR_Q)
  })

  it('applying a remote event does NOT re-emit (echo guard)', () => {
    enterRoom()
    const sync = useSync()
    const sent: unknown[] = []
    sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

    const bridge = useQuestionCurseSync()
    bridge.applyRemoteEvent('question.asked', { questionId: RADAR_Q })
    expect(sent).toHaveLength(0)
  })

  it('applying a remote time-trap event does not re-emit (echo guard)', () => {
    enterRoom()
    const sync = useSync()
    const sent: unknown[] = []
    sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

    const bridge = useQuestionCurseSync()
    // Unknown trap id is a no-op in the store, but the echo guard must still
    // prevent any outbound emit while applying a remote event.
    bridge.applyRemoteEvent('timetrap.triggered', { trapInstanceId: 'nope' })
    expect(sent).toHaveLength(0)
  })

  it('does not apply card.drawn for seekers (cards withheld)', () => {
    enterRoom()
    const bridge = useQuestionCurseSync()
    // Should be a no-op and not throw.
    expect(() => bridge.applyRemoteEvent('card.drawn', { cardId: 'x' })).not.toThrow()
  })

  it('warns when a remote event fails to apply locally (silent divergence)', () => {
    enterRoom()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const bridge = useQuestionCurseSync()

    // First ask succeeds and leaves a pending question; a second remote ask
    // (different id) fails its precondition ("a question is already pending").
    // The relay replays an action, so the failure would otherwise be silent —
    // assert it is surfaced so divergence is diagnosable.
    bridge.applyRemoteEvent('question.asked', { questionId: RADAR_Q })
    bridge.applyRemoteEvent('question.asked', { questionId: 'radar-1-mile' })

    expect(warn).toHaveBeenCalled()
    expect(warn.mock.calls.some((c) => String(c[0]).includes('question.asked'))).toBe(true)
    warn.mockRestore()
  })

  it('round-trips ask then answer through the bridge', () => {
    enterRoom()
    const questions = useQuestionStore()
    const bridge = useQuestionCurseSync()

    bridge.applyRemoteEvent('question.asked', { questionId: RADAR_Q })
    bridge.applyRemoteEvent('question.answered', { questionId: RADAR_Q, answer: 'yes' })
    expect(questions.pendingQuestion).toBeNull()
    expect(questions.askedQuestions.some((q) => q.questionId === RADAR_Q)).toBe(true)
  })

  // ── QSYNC-005: both devices may answer; the second answer is a safe no-op ──

  it('a stale second answer (both devices answered) is a safe no-op', () => {
    // The hider answers in-app AND the seeker manually enters an answer: whoever
    // is first clears the pending question; the second answer must not throw,
    // double-record, or re-broadcast (nothing pending → answerQuestion no-ops).
    enterRoom()
    const questions = useQuestionStore()
    const sync = useSync()
    const sent: unknown[] = []
    const bridge = useQuestionCurseSync()

    bridge.askQuestion(RADAR_Q)
    bridge.answerQuestion(RADAR_Q, 'Yes') // first answer wins
    // Start counting emits AFTER the first (legitimate) answer.
    sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

    const res = bridge.answerQuestion(RADAR_Q, 'No') // stale second answer
    expect(res.success).toBe(false)
    expect(sent).toHaveLength(0)
    // The recorded answer is the FIRST one; not overwritten or duplicated.
    const recorded = questions.askedQuestions.filter((q) => q.questionId === RADAR_Q)
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.answer).toBe('Yes')
  })

  it('an inbound remote answer with nothing pending is a safe no-op', () => {
    enterRoom()
    const questions = useQuestionStore()
    const bridge = useQuestionCurseSync()
    // No pending question locally (e.g. already answered) — applying a relayed
    // answer must not throw or create a phantom asked-question.
    expect(() =>
      bridge.applyRemoteEvent('question.answered', { questionId: RADAR_Q, answer: 'Yes' }),
    ).not.toThrow()
    expect(questions.askedQuestions).toHaveLength(0)
  })

  // ── QSYNC-004: singleton + reask/randomize wrappers ──

  it('useQuestionCurseSync returns the SAME instance (app-singleton)', () => {
    const a = useQuestionCurseSync()
    const b = useQuestionCurseSync()
    expect(a).toBe(b)
  })

  it('__resetQuestionCurseSync clears the singleton', () => {
    const a = useQuestionCurseSync()
    __resetQuestionCurseSync()
    const b = useQuestionCurseSync()
    expect(a).not.toBe(b)
  })

  it('emits question.asked when a re-ask succeeds in a room', () => {
    enterRoom()
    const sync = useSync()
    const sent: Array<{ kind: string; payload: unknown }> = []
    sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

    const bridge = useQuestionCurseSync()
    // Re-ask requires the question to have been asked AND answered before, so
    // establish that precondition first, then clear the sent log.
    bridge.askQuestion(RADAR_Q)
    bridge.answerQuestion(RADAR_Q, 'yes')
    sent.length = 0

    // A re-ask replays the ask (2x cost handled in the store); on the wire it is
    // the same question.asked event so the hider sees the pending question.
    const res = bridge.reaskQuestion(RADAR_Q)
    expect(res.success).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      kind: 'question.asked',
      payload: { questionId: RADAR_Q },
    })
  })

  it('emits question.asked with the NEW id when a randomize succeeds in a room', () => {
    enterRoom()
    const questions = useQuestionStore()
    const sync = useSync()
    const sent: Array<{ kind: string; payload: Record<string, unknown> }> = []
    sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

    const bridge = useQuestionCurseSync()
    // Randomize needs a pending question first.
    bridge.askQuestion(RADAR_Q)
    sent.length = 0

    const res = bridge.randomizeQuestion(RADAR_Q)
    expect(res.success).toBe(true)
    // The pending question is now a different radar question, broadcast so the
    // hider's pending question tracks the swap.
    expect(sent).toHaveLength(1)
    expect(sent[0]!.kind).toBe('question.asked')
    const newId = questions.pendingQuestion!.questionId
    expect(sent[0]!.payload).toMatchObject({ questionId: newId })
    expect(newId).not.toBe(RADAR_Q)
  })

  // ── MAP-009: ask-time position (askedFrom) ──

  it('includes askedFrom in the emit payload and on the pending question', () => {
    enterRoom()
    setOwnPosition(36.12, -97.07)
    const sync = useSync()
    const questions = useQuestionStore()
    const sent: Array<{ kind: string; payload: Record<string, unknown> }> = []
    sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

    const bridge = useQuestionCurseSync()
    bridge.askQuestion(RADAR_Q)

    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      kind: 'question.asked',
      payload: { questionId: RADAR_Q, askedFrom: { lat: 36.12, lng: -97.07 } },
    })
    expect(questions.pendingQuestion?.askedFrom).toEqual({ lat: 36.12, lng: -97.07 })
  })

  it('omits askedFrom when there is no GPS fix', () => {
    enterRoom()
    // No setOwnPosition — ownPosition is null.
    const sync = useSync()
    const sent: Array<{ kind: string; payload: Record<string, unknown> }> = []
    sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

    const bridge = useQuestionCurseSync()
    bridge.askQuestion(RADAR_Q)

    expect(sent).toHaveLength(1)
    expect(sent[0]!.payload.questionId).toBe(RADAR_Q)
    expect(sent[0]!.payload).not.toHaveProperty('askedFrom')
  })

  it('applies an inbound askedFrom to the local (hider) store', () => {
    enterRoom()
    const questions = useQuestionStore()
    const bridge = useQuestionCurseSync()

    bridge.applyRemoteEvent('question.asked', {
      questionId: RADAR_Q,
      askedFrom: { lat: 36.5, lng: -97.5 },
    })

    expect(questions.pendingQuestion?.askedFrom).toEqual({ lat: 36.5, lng: -97.5 })
  })

  it('a hider applying a remote ask does NOT stamp its OWN position over the wire value', () => {
    enterRoom()
    // This device (the hider) has its own GPS fix, which must be ignored when
    // applying a remote ask — the ask-time position is the SEEKER's, from the wire.
    setOwnPosition(1, 1)
    const questions = useQuestionStore()
    const bridge = useQuestionCurseSync()

    bridge.applyRemoteEvent('question.asked', {
      questionId: RADAR_Q,
      askedFrom: { lat: 36.5, lng: -97.5 },
    })

    expect(questions.pendingQuestion?.askedFrom).toEqual({ lat: 36.5, lng: -97.5 })
  })

  it('ignores a malformed inbound askedFrom (ask still applies)', () => {
    enterRoom()
    const questions = useQuestionStore()
    const bridge = useQuestionCurseSync()

    bridge.applyRemoteEvent('question.asked', {
      questionId: RADAR_Q,
      askedFrom: { lat: 'nope' },
    })

    expect(questions.pendingQuestion?.questionId).toBe(RADAR_Q)
    expect(questions.pendingQuestion?.askedFrom).toBeUndefined()
  })

  // ── THERMO-003: shared response deadline ──
  // Each device used to start its own countdown when its store saw the question,
  // so the two drifted by the WS round-trip. The ASKING device's deadline is
  // authoritative and rides along on question.asked.
  describe('response deadline (THERMO-003)', () => {
    it('broadcasts the deadline the asking device chose', () => {
      enterRoom()
      const sync = useSync()
      const sent: Array<{ kind: string; payload: Record<string, unknown> }> = []
      sync.sendGameEvent = (kind, payload) =>
        sent.push({ kind, payload: payload as Record<string, unknown> })

      const questions = useQuestionStore()
      const bridge = useQuestionCurseSync()
      bridge.askQuestion(RADAR_Q)

      const local = questions.pendingQuestion!.responseDeadline!.getTime()
      expect(sent[0]!.payload.responseDeadline).toBe(new Date(local).toISOString())
    })

    it('adopts the remote deadline instead of re-anchoring on arrival', () => {
      const questions = useQuestionStore()
      const bridge = useQuestionCurseSync()
      // A deadline well away from "now + category default" so a re-anchor is
      // unmistakable.
      const remote = new Date(Date.now() + 42_000)

      bridge.applyRemoteEvent('question.asked', {
        questionId: RADAR_Q,
        responseDeadline: remote.toISOString(),
      })

      expect(questions.pendingQuestion?.responseDeadline?.getTime()).toBe(remote.getTime())
    })

    it('falls back to a locally-derived deadline when the wire omits one', () => {
      const questions = useQuestionStore()
      const bridge = useQuestionCurseSync()

      bridge.applyRemoteEvent('question.asked', { questionId: RADAR_Q })

      // Backward compatible with pre-THERMO-003 senders: still counts down.
      expect(questions.pendingQuestion?.responseDeadline).toBeInstanceOf(Date)
    })

    it('ignores a malformed deadline rather than producing an Invalid Date', () => {
      const questions = useQuestionStore()
      const bridge = useQuestionCurseSync()

      bridge.applyRemoteEvent('question.asked', {
        questionId: RADAR_Q,
        responseDeadline: 'not-a-date',
      })

      const deadline = questions.pendingQuestion?.responseDeadline
      expect(deadline).toBeInstanceOf(Date)
      expect(Number.isNaN(deadline!.getTime())).toBe(false)
    })

    it('does not re-anchor the deadline when the log is replayed on reconnect', () => {
      const questions = useQuestionStore()
      const bridge = useQuestionCurseSync()
      const remote = new Date(Date.now() + 42_000)

      bridge.applyQuestionLog([
        {
          kind: 'question.asked',
          payload: { questionId: RADAR_Q, responseDeadline: remote.toISOString() },
        },
      ])

      expect(questions.pendingQuestion?.responseDeadline?.getTime()).toBe(remote.getTime())
    })
  })

  // ── issue #29: thermometer travel vector (start/end pins) ──
  const THERMO_Q = 'thermometer-0.5-miles'
  const start = { lat: 36.12, lng: -97.07 }
  const end = { lat: 36.13, lng: -97.06 }

  it('emits question.vector with start/end and stamps the pending question', () => {
    enterRoom()
    const sync = useSync()
    const sent: Array<{ kind: string; payload: unknown }> = []
    sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

    const questions = useQuestionStore()
    const bridge = useQuestionCurseSync()
    questions.askQuestion(THERMO_Q)
    bridge.setThermometerVector(THERMO_Q, start, end)

    expect(sent).toEqual([
      { kind: 'question.vector', payload: { questionId: THERMO_Q, start, end } },
    ])
    expect(questions.pendingQuestion?.thermometerVector).toEqual({ start, end })
  })

  // THERMO-002: asking with the vector attached. On the wire this stays two
  // existing events (question.asked + question.vector) rather than a new message
  // shape — the server's replay list and the hider's inbound handling are
  // unchanged. What matters is that the vector goes out in the SAME turn as the
  // ask, so the hider never sees a thermometer question they can't answer.
  it('emits the ask and the vector together when asking with a vector', () => {
    enterRoom()
    const sync = useSync()
    const sent: Array<{ kind: string; payload: unknown }> = []
    sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

    const questions = useQuestionStore()
    const bridge = useQuestionCurseSync()
    bridge.askQuestion(THERMO_Q, { start, end })

    expect(sent).toHaveLength(2)
    expect(sent[0]).toMatchObject({
      kind: 'question.asked',
      payload: { questionId: THERMO_Q },
    })
    // The vector event carries exactly the endpoints, nothing more.
    expect(sent[1]).toEqual({
      kind: 'question.vector',
      payload: { questionId: THERMO_Q, start, end },
    })
    expect(questions.pendingQuestion?.thermometerVector).toEqual({ start, end })
  })

  it('emits the vector after the ask, so the hider has the question to stamp', () => {
    enterRoom()
    const sync = useSync()
    const sent: string[] = []
    sync.sendGameEvent = (kind) => sent.push(kind)

    const bridge = useQuestionCurseSync()
    bridge.askQuestion(THERMO_Q, { start, end })

    // Order is load-bearing: a vector for an unknown question is dropped.
    expect(sent).toEqual(['question.asked', 'question.vector'])
  })

  it('emits only the ask when no vector is supplied', () => {
    enterRoom()
    const sync = useSync()
    const sent: string[] = []
    sync.sendGameEvent = (kind) => sent.push(kind)

    const bridge = useQuestionCurseSync()
    bridge.askQuestion(THERMO_Q)

    expect(sent).toEqual(['question.asked'])
  })

  it('emits nothing when an ask-with-vector is rejected by the store', () => {
    enterRoom()
    const sync = useSync()
    const sent: string[] = []
    sync.sendGameEvent = (kind) => sent.push(kind)

    const questions = useQuestionStore()
    const bridge = useQuestionCurseSync()
    questions.askQuestion(RADAR_Q) // occupies the single pending slot
    sent.length = 0

    const res = bridge.askQuestion(THERMO_Q, { start, end })

    expect(res.success).toBe(false)
    expect(sent).toEqual([])
  })

  it('round-trips an ask-with-vector to the remote (hider) store', () => {
    const questions = useQuestionStore()
    const bridge = useQuestionCurseSync()

    // As the hider would receive them, in wire order.
    bridge.applyRemoteEvent('question.asked', { questionId: THERMO_Q })
    bridge.applyRemoteEvent('question.vector', { questionId: THERMO_Q, start, end })

    expect(questions.pendingQuestion?.questionId).toBe(THERMO_Q)
    expect(questions.pendingQuestion?.thermometerVector).toEqual({ start, end })
  })

  it('does NOT emit the vector when offline (no room)', () => {
    const sync = useSync()
    const sent: unknown[] = []
    sync.sendGameEvent = (kind, payload) => sent.push({ kind, payload })

    const questions = useQuestionStore()
    const bridge = useQuestionCurseSync()
    questions.askQuestion(THERMO_Q)
    bridge.setThermometerVector(THERMO_Q, start, end)

    expect(sent).toHaveLength(0)
    // still applied locally
    expect(questions.pendingQuestion?.thermometerVector).toEqual({ start, end })
  })

  it('applies an inbound question.vector to the local (hider) store', () => {
    enterRoom()
    const questions = useQuestionStore()
    const bridge = useQuestionCurseSync()
    // The hider already has the thermometer question pending (relayed earlier).
    questions.askQuestion(THERMO_Q)

    bridge.applyRemoteEvent('question.vector', { questionId: THERMO_Q, start, end })

    expect(questions.pendingQuestion?.thermometerVector).toEqual({ start, end })
  })

  it('ignores a malformed inbound question.vector', () => {
    enterRoom()
    const questions = useQuestionStore()
    const bridge = useQuestionCurseSync()
    questions.askQuestion(THERMO_Q)

    bridge.applyRemoteEvent('question.vector', { questionId: THERMO_Q, start, end: { lat: 'x' } })

    expect(questions.pendingQuestion?.thermometerVector).toBeUndefined()
  })
})

/**
 * Issue #42: question state was lost on refresh. The server now records the
 * round's question events and delivers them in `welcome`; the bridge rebuilds
 * from that log, treating the server as authoritative.
 */
describe('question log replay (issue #42)', () => {
  /** A fake service whose `emit` delivers inbound server messages. */
  function fakeService() {
    const handlers = new Set<(m: ServerMessage) => void>()
    const status = ref<SyncStatus>('connected')
    const svc: SyncService = {
      status,
      connect: vi.fn(async () => {
        status.value = 'connected'
      }),
      disconnect: vi.fn(),
      send: vi.fn(),
      onMessage: vi.fn((h) => {
        handlers.add(h)
        return () => handlers.delete(h)
      }),
    }
    return { svc, emit: (m: ServerMessage) => handlers.forEach((h) => h(m)) }
  }

  /** Deliver a `welcome` carrying `log`, exactly as the server would. */
  function emitWelcome(f: ReturnType<typeof fakeService>, log: QuestionLogEntry[]) {
    f.emit({
      t: 'welcome',
      you: { id: 'h1', name: 'Hank', role: 'hider', isHost: false, connected: true },
      players: [{ id: 'h1', name: 'Hank', role: 'hider', isHost: false, connected: true }],
      phase: 'seeking',
      phaseStartedAt: null,
      zone: null,
      paused: false,
      pausedAccumMs: 0,
      pausedAt: null,
      questionLog: log,
    })
  }

  let f: ReturnType<typeof fakeService>

  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    __resetSyncSession()
    __resetQuestionCurseSync()
    __resetGeolocation()
    // Install a sync singleton wired to a controllable fake service, then open
    // the connection so its onMessage handler is registered.
    f = fakeService()
    const session = createSyncSession({ service: f.svc })
    __setSyncSession(session)
    void session.connect({ url: 'ws://x/ws', code: 'ABCD', rejoinToken: 'tok' })
  })
  afterEach(() => {
    __resetSyncSession()
    __resetQuestionCurseSync()
    __resetGeolocation()
  })

  function enterRoom() {
    const room = useRoomStore()
    room.code = 'ABCD'
    room.rejoinToken = 'tok'
    room.self = { id: 'h1', name: 'Hank', role: 'hider', isHost: false, connected: true }
  }

  it('rebuilds a pending question from the log (the refresh case)', () => {
    enterRoom()
    const questions = useQuestionStore()
    useQuestionCurseSync() // subscribes
    expect(questions.pendingQuestion).toBeNull()

    emitWelcome(f, [{ kind: 'question.asked', payload: { questionId: RADAR_Q } }])

    expect(questions.pendingQuestion?.questionId).toBe(RADAR_Q)
  })

  it('rebuilds an answered question with its thermometer vector', () => {
    enterRoom()
    const questions = useQuestionStore()
    useQuestionCurseSync()
    const THERMO = 'thermometer-0.5-miles'

    emitWelcome(f, [
      { kind: 'question.asked', payload: { questionId: THERMO } },
      {
        kind: 'question.vector',
        payload: {
          questionId: THERMO,
          start: { lat: 36.12, lng: -97.07 },
          end: { lat: 36.13, lng: -97.06 },
        },
      },
    ])

    expect(questions.pendingQuestion?.thermometerVector).toEqual({
      start: { lat: 36.12, lng: -97.07 },
      end: { lat: 36.13, lng: -97.06 },
    })
  })

  it('is idempotent — replaying the same log twice does not duplicate state', () => {
    // A brief WS drop re-delivers `welcome` while local state is already correct.
    // Without a reset-first rebuild, the second replay would be rejected by the
    // store's duplicate guards and log "state diverged" warnings.
    enterRoom()
    const questions = useQuestionStore()
    useQuestionCurseSync()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const log = [
      { kind: 'question.asked' as const, payload: { questionId: RADAR_Q } },
      { kind: 'question.answered' as const, payload: { questionId: RADAR_Q, answer: 'yes' } },
    ]
    emitWelcome(f, log)
    emitWelcome(f, log)

    expect(questions.askedQuestions.filter((q) => q.questionId === RADAR_Q)).toHaveLength(1)
    expect(questions.pendingQuestion).toBeNull()
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('drops local question state the server does not know about', () => {
    // The server is authoritative. A stale local question (e.g. from a previous
    // round left in localStorage) must not survive a reconnect.
    enterRoom()
    const questions = useQuestionStore()
    useQuestionCurseSync()
    questions.askQuestion(RADAR_Q)
    expect(questions.pendingQuestion).not.toBeNull()

    emitWelcome(f, []) // server says: nothing asked this round

    expect(questions.pendingQuestion).toBeNull()
    expect(questions.askedQuestions).toEqual([])
  })

  it('does not re-broadcast the replayed events (no echo storm)', () => {
    enterRoom()
    const sync = useSync()
    const spy = vi.spyOn(sync, 'sendGameEvent')
    useQuestionCurseSync()

    emitWelcome(f, [{ kind: 'question.asked', payload: { questionId: RADAR_Q } }])

    expect(spy).not.toHaveBeenCalled()
  })
})
