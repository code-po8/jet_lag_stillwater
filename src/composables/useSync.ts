/**
 * useSync (SYNC-002): owns the active SyncService and applies inbound server
 * messages to local reactive state. Outbound local actions go through this too.
 *
 * Echo-loop safety: inbound (remote) messages are applied directly to the
 * reactive refs here and NEVER trigger an outbound message. Only the explicit
 * `send*` helpers emit to the server. So a remote `zone` update does not bounce
 * back as a `zone.set`.
 *
 * Role is derived from the SERVER (`self.role`), not a local toggle — this is
 * the foundation the anti-cheat lock (SYNC-003) builds on.
 */
import { computed, ref, type Ref } from 'vue'
import {
  createSyncService,
  type ConnectOptions,
  type SyncService,
  type SyncStatus,
} from '@/services/sync/syncService'
import { computeClockOffset } from '@/services/sync/protocol'
import type {
  GameEventKind,
  GamePhase,
  Position,
  PublicPlayer,
  QuestionLogEntry,
  Role,
  ServerMessage,
  Zone,
} from '@/services/sync/protocol'

export interface SyncSessionOptions {
  /** Inject a service (tests). Defaults to a real WsSyncService. */
  service?: SyncService
}

export interface SyncSession {
  status: Ref<SyncStatus>
  self: Ref<PublicPlayer | null>
  players: Ref<PublicPlayer[]>
  phase: Ref<GamePhase>
  /** Server epoch ms when the current phase began (null in setup). */
  phaseStartedAt: Ref<number | null>
  zone: Ref<Zone | null>
  positions: Ref<Map<string, Position>>
  /** Player IDs with a fresh server-side GPS fix (leak-free; drives ADMIN-001). */
  gpsOnline: Ref<Set<string>>
  breachedSeekers: Ref<string[]>
  ruledOutCells: Ref<string[]>
  role: Ref<Role | null>
  /** Whether the host has paused the game (synced across devices). */
  paused: Ref<boolean>
  /** Estimated server−client clock offset (ms). Add to a client clock for server time. */
  clockOffset: Ref<number>
  /**
   * Server-authoritative elapsed time (ms) in the current phase, EXCLUDING all
   * paused spans, or null offline / before the phase start is known. Derived
   * every call from serverNow so it self-corrects as the clock offset refines —
   * timers should recompute from this each tick rather than free-run locally.
   */
  effectiveElapsedMs(): number | null
  connect(options: ConnectOptions): Promise<void>
  disconnect(): void
  sendPosition(pos: Position): void
  setZone(zone: Zone): void
  addRuledOutCells(cells: string[]): void
  sendHostAction(action: HostAction): void
  /** Host-only: pick which player is the hider. */
  setHider(playerId: string): void
  sendGameEvent(kind: GameEventKind, payload: Record<string, unknown>): void
  /** Subscribe to inbound relayed game events. Returns an unsubscribe fn. */
  onGameEvent(handler: GameEventHandler): () => void
  /** Subscribe to the server's question log, delivered on every `welcome`. */
  onQuestionLog(handler: QuestionLogHandler): () => void
  /** Send a clock-sync probe; the reply updates `clockOffset`. */
  syncClock(): void
  /** Best estimate of the server's current epoch ms (local time + offset). */
  serverNow(): number
}

/** Host-only phase/control actions (MULTI-003b-1). */
export type HostAction = 'start-hiding' | 'start-seeking' | 'end-round' | 'pause' | 'resume'

export type GameEventHandler = (e: {
  kind: GameEventKind
  from: string
  payload: Record<string, unknown>
}) => void

/**
 * Receives the server's question log on every `welcome` (issue #42) — i.e. on
 * first connect AND on every reconnect. The log is the authoritative state of
 * the round, so the handler should rebuild from it rather than merge into what
 * it already has. An empty array is a meaningful value: nothing asked yet.
 */
export type QuestionLogHandler = (log: QuestionLogEntry[]) => void

export function createSyncSession(options: SyncSessionOptions = {}): SyncSession {
  const service = options.service ?? createSyncService('ws')

  const self = ref<PublicPlayer | null>(null)
  const players = ref<PublicPlayer[]>([])
  const phase = ref<GamePhase>('setup')
  // Server epoch ms when the current phase began — timers align to this shared
  // instant (converted to local time via clockOffset) rather than each device's
  // own start moment.
  const phaseStartedAt = ref<number | null>(null)
  const zone = ref<Zone | null>(null)
  const positions = ref<Map<string, Position>>(new Map())
  const gpsOnline = ref<Set<string>>(new Set())
  const breachedSeekers = ref<string[]>([])
  const ruledOutCells = ref<string[]>([])

  const role = computed<Role | null>(() => self.value?.role ?? null)
  const clockOffset = ref(0)
  const paused = ref(false)
  // Server-authoritative pause accounting for the current phase (see protocol).
  // pausedAccumMs = completed paused spans; pausedAt = start of the live pause.
  const pausedAccumMs = ref(0)
  const pausedAt = ref<number | null>(null)
  // t1 of the most recent in-flight clock probe; replies must echo it, so a
  // stale/out-of-order reply can't corrupt the offset (no matched round trip).
  let pendingProbeT1: number | null = null
  // Periodic clock-sync probe while connected, so clockOffset stays fresh for
  // timer alignment. Cleared on disconnect.
  let clockTimer: ReturnType<typeof setInterval> | null = null

  const gameEventHandlers = new Set<GameEventHandler>()
  const questionLogHandlers = new Set<QuestionLogHandler>()
  let unsubscribe: (() => void) | null = null

  /** Apply an inbound server message to local state (never echoes outbound). */
  function applyRemote(msg: ServerMessage): void {
    switch (msg.t) {
      case 'welcome':
        self.value = msg.you
        players.value = msg.players
        phase.value = msg.phase
        phaseStartedAt.value = msg.phaseStartedAt
        zone.value = msg.zone
        // Reconcile pause on (re)connect — a client joining mid-pause otherwise
        // never sees the edge-triggered `paused` broadcast.
        paused.value = msg.paused
        pausedAccumMs.value = msg.pausedAccumMs
        pausedAt.value = msg.pausedAt
        // Start clock-sync only AFTER the handshake is acknowledged. Probing
        // before `welcome` sends a time.sync that races the `hello` — the server
        // sees a non-hello first message, rejects it ("expected hello") and
        // CLOSES the socket, forcing a reconnect that can miss room broadcasts
        // (e.g. the set-hider roster). `welcome` also arrives after every
        // reconnect, so this re-arms the probe correctly.
        startClockSync()
        // Rebuild question state from the server's round log (issue #42). A
        // refresh used to drop the pending question permanently: the client
        // persisted to localStorage but never rehydrated, and `game.event` was a
        // pure relay with nothing recorded to catch up from.
        //
        // Handed to subscribers as a whole log rather than replayed as individual
        // events, so the applier can reset first and treat the server as
        // authoritative. Replaying event-by-event onto existing state would warn
        // "state diverged" for every already-applied event on a brief reconnect.
        // `?? []` tolerates a server predating the field.
        for (const handler of questionLogHandlers) {
          handler(msg.questionLog ?? [])
        }
        break
      case 'player.joined':
        if (!players.value.some((p) => p.id === msg.player.id)) {
          players.value = [...players.value, msg.player]
        }
        break
      case 'roster':
        // Full roster re-broadcast after a role change (host picked the hider).
        players.value = msg.players
        // Keep our own player (and thus `role`) in sync with the new roster.
        if (self.value) {
          const me = msg.players.find((p) => p.id === self.value!.id)
          if (me) self.value = me
        }
        break
      case 'player.left':
        players.value = players.value.filter((p) => p.id !== msg.playerId)
        break
      case 'player.presence':
        players.value = players.value.map((p) =>
          p.id === msg.playerId ? { ...p, connected: msg.connected } : p,
        )
        break
      case 'phase':
        phase.value = msg.phase
        phaseStartedAt.value = msg.startedAt
        // A new phase starts un-paused with a fresh clock (server does the same).
        paused.value = false
        pausedAccumMs.value = 0
        pausedAt.value = null
        break
      case 'paused':
        paused.value = msg.paused
        pausedAccumMs.value = msg.pausedAccumMs
        pausedAt.value = msg.pausedAt
        break
      case 'zone':
        zone.value = msg.zone
        break
      case 'ruledout':
        ruledOutCells.value = msg.cells
        break
      case 'zone.breach':
        if (!breachedSeekers.value.includes(msg.playerId)) {
          breachedSeekers.value = [...breachedSeekers.value, msg.playerId]
        }
        break
      case 'pos.batch': {
        const next = new Map(positions.value)
        for (const { playerId, pos } of msg.positions) next.set(playerId, pos)
        positions.value = next
        break
      }
      case 'gps.presence':
        // Leak-free presence set (IDs only) — drives the host Admin GPS icons.
        gpsOnline.value = new Set(msg.online)
        break
      case 'game.event':
        for (const h of gameEventHandlers) {
          h({ kind: msg.kind, from: msg.from, payload: msg.payload })
        }
        break
      case 'time.reply':
        // Only accept the reply for the probe currently in flight — a stale or
        // out-of-order reply has a mismatched round trip and a wrong offset.
        if (msg.t1 === pendingProbeT1) {
          clockOffset.value = computeClockOffset(msg.t1, msg.t2, Date.now())
          pendingProbeT1 = null
        }
        break
      case 'error':
        // Surfaced via status/logging later; ignore for state purposes.
        break
    }
  }

  /** Clock-sync probe cadence (ms) — keeps clockOffset fresh for timers. */
  const CLOCK_SYNC_INTERVAL_MS = 30_000

  /**
   * Begin (or restart) periodic clock-sync. Called on `welcome` — i.e. once the
   * hello handshake is acknowledged — never before, or the probe races hello.
   */
  function startClockSync(): void {
    syncClock()
    if (clockTimer) clearInterval(clockTimer)
    clockTimer = setInterval(syncClock, CLOCK_SYNC_INTERVAL_MS)
  }

  async function connect(opts: ConnectOptions): Promise<void> {
    unsubscribe?.()
    unsubscribe = service.onMessage(applyRemote)
    await service.connect(opts)
    // Clock-sync is started from the `welcome` handler (after the handshake),
    // not here — see the note in applyRemote's 'welcome' case.
  }

  function disconnect(): void {
    unsubscribe?.()
    unsubscribe = null
    if (clockTimer) {
      clearInterval(clockTimer)
      clockTimer = null
    }
    service.disconnect()
    self.value = null
    players.value = []
    positions.value = new Map()
    gpsOnline.value = new Set()
    breachedSeekers.value = []
    ruledOutCells.value = []
    paused.value = false
    pausedAccumMs.value = 0
    pausedAt.value = null
    phaseStartedAt.value = null
    pendingProbeT1 = null
  }

  // Outbound local actions — the ONLY things that emit to the server.
  function sendPosition(pos: Position): void {
    service.send({ t: 'pos', pos })
  }
  function setZone(z: Zone): void {
    service.send({ t: 'zone.set', zone: z })
  }
  function addRuledOutCells(cells: string[]): void {
    service.send({ t: 'ruledout.add', cells })
  }
  function sendHostAction(action: HostAction): void {
    service.send({ t: 'host.action', action })
  }
  /** Host picks the hider; the server re-broadcasts the roster with new roles. */
  function setHider(playerId: string): void {
    service.send({ t: 'set-hider', playerId })
  }
  function sendGameEvent(kind: GameEventKind, payload: Record<string, unknown>): void {
    service.send({ t: 'game.event', kind, payload })
  }
  function onGameEvent(handler: GameEventHandler): () => void {
    gameEventHandlers.add(handler)
    return () => gameEventHandlers.delete(handler)
  }
  function onQuestionLog(handler: QuestionLogHandler): () => void {
    questionLogHandlers.add(handler)
    return () => questionLogHandlers.delete(handler)
  }
  function syncClock(): void {
    const t1 = Date.now()
    pendingProbeT1 = t1
    service.send({ t: 'time.sync', t1 })
  }
  /** Best estimate of the server's current epoch ms (local time + offset). */
  function serverNow(): number {
    return Date.now() + clockOffset.value
  }
  /**
   * Server-authoritative in-phase elapsed ms, minus all paused time. Recomputed
   * on every call from serverNow(), so a timer that reads this each tick stays
   * aligned across devices and self-corrects as clockOffset refines. Returns null
   * when there's nothing shared to align to (offline, or phase start unknown).
   */
  function effectiveElapsedMs(): number | null {
    if (phaseStartedAt.value === null) return null
    // Freeze the "now" reference at the pause instant while paused, so the timer
    // holds; on resume, pausedAt clears and the completed span lives in accum.
    const nowRef = pausedAt.value ?? serverNow()
    return Math.max(0, nowRef - phaseStartedAt.value - pausedAccumMs.value)
  }

  return {
    status: service.status,
    self,
    players,
    phase,
    phaseStartedAt,
    zone,
    positions,
    gpsOnline,
    breachedSeekers,
    ruledOutCells,
    role,
    paused,
    connect,
    disconnect,
    sendPosition,
    setZone,
    addRuledOutCells,
    sendHostAction,
    setHider,
    sendGameEvent,
    onGameEvent,
    onQuestionLog,
    syncClock,
    serverNow,
    effectiveElapsedMs,
    clockOffset,
  }
}

// App-wide singleton session (one connection per device).
let singleton: SyncSession | null = null

export function useSync(): SyncSession {
  if (!singleton) singleton = createSyncSession()
  return singleton
}

/** Test/teardown helper to reset the singleton. */
export function __resetSyncSession(): void {
  singleton = null
}

/**
 * Test-only seam: install a pre-built session (e.g. one wired to a fake
 * SyncService) as the app singleton, so integration tests can drive the real
 * inbound dispatch path. Mirrors `__resetSyncSession`; not used in production.
 */
export function __setSyncSession(session: SyncSession): void {
  singleton = session
}
