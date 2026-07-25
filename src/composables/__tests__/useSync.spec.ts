import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ref } from 'vue'
import { createSyncSession } from '../useSync'
import type { SyncService, SyncStatus } from '@/services/sync/syncService'
import type { ClientMessage, ServerMessage } from '@/services/sync/protocol'

/** A controllable fake SyncService. */
function fakeService() {
  const handlers = new Set<(m: ServerMessage) => void>()
  const status = ref<SyncStatus>('disconnected')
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

/** Build a welcome message, defaulting the pause-accounting fields. */
function makeWelcome(
  over: Partial<Extract<ServerMessage, { t: 'welcome' }>> = {},
): Extract<ServerMessage, { t: 'welcome' }> {
  return {
    t: 'welcome',
    you: { id: 'p1', name: 'A', role: 'hider', isHost: true, connected: true },
    players: [{ id: 'p1', name: 'A', role: 'hider', isHost: true, connected: true }],
    phase: 'setup',
    phaseStartedAt: null,
    zone: null,
    paused: false,
    pausedAccumMs: 0,
    pausedAt: null,
    questionLog: [],
    ...over,
  }
}

describe('createSyncSession', () => {
  let f: ReturnType<typeof fakeService>

  beforeEach(() => {
    f = fakeService()
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('connects with the given url/code/token', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x/ws', code: 'ABCD', rejoinToken: 'tok' })
    expect(f.svc.connect).toHaveBeenCalledWith({
      url: 'ws://x/ws',
      code: 'ABCD',
      rejoinToken: 'tok',
    })
    expect(session.status.value).toBe('connected')
  })

  it('applies an inbound roster (welcome) to local state', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    f.emit(makeWelcome())
    expect(session.players.value.map((p) => p.id)).toEqual(['p1'])
    expect(session.self.value?.id).toBe('p1')
  })

  it('derives role from the server self (not a local toggle)', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    f.emit(
      makeWelcome({
        you: { id: 's1', name: 'S', role: 'seeker', isHost: false, connected: true },
        players: [],
      }),
    )
    expect(session.role.value).toBe('seeker')
  })

  it('updates roster on player.joined / player.left', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    f.emit({
      t: 'player.joined',
      player: { id: 'p2', name: 'B', role: 'seeker', isHost: false, connected: true },
    })
    expect(session.players.value.map((p) => p.id)).toContain('p2')
    f.emit({ t: 'player.left', playerId: 'p2' })
    expect(session.players.value.map((p) => p.id)).not.toContain('p2')
  })

  it('applies phase and zone updates', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    f.emit({ t: 'phase', phase: 'seeking', startedAt: 1_000_000 })
    expect(session.phase.value).toBe('seeking')
    f.emit({ t: 'zone', zone: { lat: 1, lng: 2, radiusM: 402 } })
    expect(session.zone.value).toMatchObject({ radiusM: 402 })
  })

  it('tracks position batches and breach', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    f.emit({ t: 'pos.batch', positions: [{ playerId: 'p2', pos: { lat: 1, lng: 2, ts: 5 } }] })
    expect(session.positions.value.get('p2')?.lat).toBe(1)
    f.emit({ t: 'zone.breach', playerId: 's1' })
    expect(session.breachedSeekers.value).toContain('s1')
  })

  it('does NOT echo remote-applied changes back to the server', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    // Applying an inbound zone must not trigger an outbound zone.set.
    f.emit({ t: 'zone', zone: { lat: 1, lng: 2, radiusM: 402 } })
    expect(f.sent.find((m) => m.t === 'zone.set')).toBeUndefined()
  })

  it('sends local actions via the service', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    session.sendPosition({ lat: 3, lng: 4, ts: 9 })
    expect(f.sent.find((m) => m.t === 'pos')).toBeTruthy()
  })

  it('disconnect() tears down the service', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    session.disconnect()
    expect(f.svc.disconnect).toHaveBeenCalled()
  })

  it('updates clockOffset from a time.reply matching an in-flight probe', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    // A probe must be sent first; the reply echoes its t1.
    session.syncClock()
    const probe = f.sent.at(-1) as Extract<ClientMessage, { t: 'time.sync' }>
    // Server claims a large time vs the local clock → positive offset.
    f.emit({ t: 'time.reply', t1: probe.t1, t2: probe.t1 + 100000 })
    expect(session.clockOffset.value).toBeGreaterThan(50000)
  })

  it('ignores a stale time.reply whose t1 does not match the in-flight probe', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    session.syncClock()
    const probe = f.sent.at(-1) as Extract<ClientMessage, { t: 'time.sync' }>
    // A reply for a DIFFERENT (older) probe must not corrupt the offset — NTP
    // offset is only valid for a matched round-trip pair.
    f.emit({ t: 'time.reply', t1: probe.t1 - 999999, t2: probe.t1 + 100000 })
    expect(session.clockOffset.value).toBe(0)
  })

  it('applies a host paused broadcast', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    expect(session.paused.value).toBe(false)
    f.emit({ t: 'paused', paused: true, pausedAccumMs: 0, pausedAt: 5_000 })
    expect(session.paused.value).toBe(true)
    f.emit({ t: 'paused', paused: false, pausedAccumMs: 1_200, pausedAt: null })
    expect(session.paused.value).toBe(false)
  })

  it('applies a roster broadcast, updating players and own role', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    f.emit(
      makeWelcome({
        you: { id: 'h1', name: 'Host', role: 'hider', isHost: true, connected: true },
        players: [{ id: 'h1', name: 'Host', role: 'hider', isHost: true, connected: true }],
      }),
    )
    expect(session.role.value).toBe('hider')

    // Host picked s1 as hider → host is now a seeker.
    f.emit({
      t: 'roster',
      players: [
        { id: 'h1', name: 'Host', role: 'seeker', isHost: true, connected: true },
        { id: 's1', name: 'Sam', role: 'hider', isHost: false, connected: true },
      ],
    })
    expect(session.players.value.map((p) => p.id)).toEqual(['h1', 's1'])
    expect(session.role.value).toBe('seeker') // own role updated from the roster
  })

  it('setHider sends a set-hider frame', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    session.setHider('s1')
    expect(f.sent.at(-1)).toEqual({ t: 'set-hider', playerId: 's1' })
  })

  it('records phaseStartedAt from a phase message', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    f.emit({ t: 'phase', phase: 'hiding-period', startedAt: 1_700_000_000_000 })
    expect(session.phaseStartedAt.value).toBe(1_700_000_000_000)
  })

  it('does NOT probe the clock until welcome (avoids racing the hello handshake)', async () => {
    vi.useFakeTimers()
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    // No probe before welcome: a time.sync here races hello → server closes the
    // socket ("expected hello").
    expect(f.sent.filter((m) => m.t === 'time.sync')).toHaveLength(0)

    // welcome acknowledges the handshake → first probe fires, then periodically.
    f.emit(
      makeWelcome({
        you: { id: 'p1', name: 'A', role: 'seeker', isHost: false, connected: true },
        players: [],
      }),
    )
    expect(f.sent.filter((m) => m.t === 'time.sync')).toHaveLength(1)
    vi.advanceTimersByTime(30_000)
    expect(f.sent.filter((m) => m.t === 'time.sync')).toHaveLength(2)
    session.disconnect()
    vi.advanceTimersByTime(60_000)
    // No more probes after disconnect (interval cleared).
    expect(f.sent.filter((m) => m.t === 'time.sync')).toHaveLength(2)
    vi.useRealTimers()
  })

  it('serverNow applies the clock offset to local time', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    session.syncClock()
    const probe = f.sent.at(-1) as Extract<ClientMessage, { t: 'time.sync' }>
    f.emit({ t: 'time.reply', t1: probe.t1, t2: probe.t1 + 100_000 })
    // Offset ≈ +100000; serverNow should be well ahead of local Date.now().
    expect(session.serverNow()).toBeGreaterThan(Date.now() + 50_000)
  })

  it('relays game events to subscribers', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    const events: string[] = []
    session.onGameEvent((e) => events.push(e.kind))
    f.emit({ t: 'game.event', kind: 'question.asked', from: 'p9', payload: { questionId: 'q' } })
    expect(events).toEqual(['question.asked'])
  })

  // Issue #42: a refresh used to lose the pending question entirely. The server
  // now records the round's question events and `welcome` carries them. The log
  // is delivered whole (not replayed event-by-event) so the applier can reset and
  // treat the server as authoritative — replaying onto existing state would warn
  // "state diverged" for every already-applied event on a brief reconnect.
  describe('question log delivery on welcome (issue #42)', () => {
    it('delivers the logged question events to subscribers', async () => {
      const session = createSyncSession({ service: f.svc })
      await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
      const logs: unknown[][] = []
      session.onQuestionLog((log) => logs.push(log))

      f.emit(
        makeWelcome({
          questionLog: [
            { kind: 'question.asked', payload: { questionId: 'radar-0.5-miles' } },
            {
              kind: 'question.answered',
              payload: { questionId: 'radar-0.5-miles', answer: 'yes' },
            },
          ],
        }),
      )

      expect(logs).toHaveLength(1)
      expect(logs[0]).toEqual([
        { kind: 'question.asked', payload: { questionId: 'radar-0.5-miles' } },
        { kind: 'question.answered', payload: { questionId: 'radar-0.5-miles', answer: 'yes' } },
      ])
    })

    it('preserves log order so an answer never lands before its ask', async () => {
      const session = createSyncSession({ service: f.svc })
      await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
      let received: Array<{ kind: string }> = []
      session.onQuestionLog((log) => (received = log))

      f.emit(
        makeWelcome({
          questionLog: [
            { kind: 'question.asked', payload: { questionId: 'thermometer-0.5-miles' } },
            { kind: 'question.vector', payload: { questionId: 'thermometer-0.5-miles' } },
            { kind: 'question.answered', payload: { questionId: 'thermometer-0.5-miles' } },
          ],
        }),
      )

      expect(received.map((e) => e.kind)).toEqual([
        'question.asked',
        'question.vector',
        'question.answered',
      ])
    })

    it('delivers an EMPTY log too (a meaningful "nothing asked" signal)', async () => {
      // Must still fire: the applier clears stale local state from it.
      const session = createSyncSession({ service: f.svc })
      await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
      const logs: unknown[][] = []
      session.onQuestionLog((log) => logs.push(log))
      f.emit(makeWelcome({ questionLog: [] }))
      expect(logs).toEqual([[]])
    })

    it('tolerates a welcome with no questionLog (older server)', async () => {
      const session = createSyncSession({ service: f.svc })
      await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
      const logs: unknown[][] = []
      session.onQuestionLog((log) => logs.push(log))
      const w = makeWelcome()
      delete (w as Partial<typeof w>).questionLog
      expect(() => f.emit(w)).not.toThrow()
      expect(logs).toEqual([[]])
    })

    it('fires again on a RECONNECT welcome, not just the first one', async () => {
      const session = createSyncSession({ service: f.svc })
      await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
      const logs: unknown[][] = []
      session.onQuestionLog((log) => logs.push(log))
      f.emit(makeWelcome({ questionLog: [] }))
      f.emit(
        makeWelcome({ questionLog: [{ kind: 'question.asked', payload: { questionId: 'q' } }] }),
      )
      expect(logs).toHaveLength(2)
      expect(logs[1]).toHaveLength(1)
    })

    it('still applies the rest of welcome alongside the log', async () => {
      const session = createSyncSession({ service: f.svc })
      await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
      f.emit(
        makeWelcome({
          phase: 'seeking',
          questionLog: [{ kind: 'question.asked', payload: { questionId: 'q' } }],
        }),
      )
      expect(session.phase.value).toBe('seeking')
    })

    it('unsubscribes cleanly', async () => {
      const session = createSyncSession({ service: f.svc })
      await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
      const logs: unknown[][] = []
      const off = session.onQuestionLog((log) => logs.push(log))
      off()
      f.emit(makeWelcome({ questionLog: [] }))
      expect(logs).toEqual([])
    })
  })

  it('reconciles paused state from welcome (mid-pause (re)connect)', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    // Connect while the room is already paused.
    f.emit(makeWelcome({ phase: 'hiding-period', paused: true, pausedAccumMs: 0, pausedAt: 9_000 }))
    expect(session.paused.value).toBe(true)
  })

  it('effectiveElapsedMs subtracts completed + live paused time', async () => {
    vi.useFakeTimers()
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    // Pin a known clock offset so serverNow == a fixed value.
    session.syncClock()
    const probe = f.sent.at(-1) as Extract<ClientMessage, { t: 'time.sync' }>
    // Make serverNow() == 100_000 regardless of local time: offset = 100_000 − now.
    f.emit({ t: 'time.reply', t1: probe.t1, t2: probe.t1 })
    const now = Date.now()
    // phase started at server 40_000; 100_000 − 40_000 = 60_000 raw elapsed.
    f.emit({ t: 'phase', phase: 'hiding-period', startedAt: now - 60_000 })
    // Running: full raw elapsed (allow tick slack).
    expect(session.effectiveElapsedMs()!).toBeGreaterThanOrEqual(59_900)
    // 10s of completed pause → elapsed drops by ~10_000.
    f.emit({ t: 'paused', paused: true, pausedAccumMs: 10_000, pausedAt: now })
    // While paused, the reference freezes at pausedAt → elapsed = pausedAt−start−accum.
    const frozen = session.effectiveElapsedMs()!
    vi.advanceTimersByTime(5_000)
    expect(session.effectiveElapsedMs()).toBe(frozen) // frozen while paused
    expect(frozen).toBeLessThan(59_900) // less than the running value
    vi.useRealTimers()
  })

  it('a phase message resets pause accounting', async () => {
    const session = createSyncSession({ service: f.svc })
    await session.connect({ url: 'ws://x', code: 'ABCD', rejoinToken: 't' })
    f.emit({ t: 'paused', paused: true, pausedAccumMs: 5_000, pausedAt: 1_000 })
    expect(session.paused.value).toBe(true)
    f.emit({ t: 'phase', phase: 'seeking', startedAt: 2_000 })
    expect(session.paused.value).toBe(false)
  })
})
