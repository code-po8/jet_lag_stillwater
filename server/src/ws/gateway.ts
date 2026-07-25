import type { FastifyInstance } from 'fastify'
import type { WebSocket } from '@fastify/websocket'
import type { ClientMessage, ServerMessage, PublicPlayer } from '@jet-lag-stillwater/shared'
import { RoomHubRegistry } from './registry.js'
import type { RoomHub } from './roomHub.js'

/** How a connecting socket is authenticated + resolved to a player. */
export interface ConnectionAuth {
  /**
   * Verify a (code, rejoinToken) pair. Returns the player to attach plus the
   * FULL room roster (from the durable store), or null if the room/token is
   * invalid. The roster seeds the in-memory hub so a `welcome` always reflects
   * every member — even after a server restart or when peers haven't reconnected
   * yet (the in-memory hub only knows sockets connected this process-lifetime).
   */
  resolve(
    code: string,
    rejoinToken: string,
  ): Promise<{ player: PublicPlayer; roster: PublicPlayer[] } | null>
}

export interface GatewayOptions {
  registry: RoomHubRegistry
  auth: ConnectionAuth
  /**
   * Persist a hider assignment to the durable store (target → hider, rest →
   * seeker). Called after an in-memory set-hider so the role survives a refresh /
   * server restart (auth.resolve reads roles from the DB). Optional: omitted in
   * tests / a DB-less build, where roles live only in memory for the session.
   */
  persistHiderRole?: (code: string, hiderId: string) => Promise<void>
  /** Position broadcast tick (ms). Default 1000. */
  batchIntervalMs?: number
  /** Heartbeat ping interval (ms). Default 15000. */
  heartbeatMs?: number
  /**
   * Grace period before a disconnected player is fully dropped (removed from
   * the roster). Lets a flaky phone reconnect without losing its slot. Default
   * 60000 (1 min).
   */
  dropTimeoutMs?: number
  /**
   * How fresh a player's last GPS fix must be to count as "GPS connected" in the
   * leak-free `gps.presence` broadcast (ADMIN-001). Default 10000 (2× the client
   * throttle floor of ~2.5s plus slack), so a brief GPS gap doesn't flap the
   * host's status icons.
   */
  gpsStalenessMs?: number
}

interface SocketCtx {
  playerId: string
  code: string
  hub: RoomHub
  alive: boolean
}

function send(socket: WebSocket, msg: ServerMessage): void {
  if (socket.readyState === socket.OPEN) {
    socket.send(JSON.stringify(msg))
  }
}

/**
 * WebSocket gateway (INFRA-006). Registers the `/ws` route and wires sockets to
 * the in-memory RoomHubs: hello/welcome handshake, presence, position
 * coalescing/broadcast, hider-withholding (via RoomHub), and zone.breach.
 */
export async function registerWsGateway(app: FastifyInstance, opts: GatewayOptions): Promise<void> {
  const { registry, auth } = opts
  const batchIntervalMs = opts.batchIntervalMs ?? 1000
  const heartbeatMs = opts.heartbeatMs ?? 15_000
  const dropTimeoutMs = opts.dropTimeoutMs ?? 60_000
  const gpsStalenessMs = opts.gpsStalenessMs ?? 10_000

  // Pending full-removal timers, keyed by `${code}:${playerId}`.
  const dropTimers = new Map<string, ReturnType<typeof setTimeout>>()

  // Track the sockets per room so we can broadcast.
  const socketsByCode = new Map<string, Map<string, WebSocket>>()

  function roomSockets(code: string): Map<string, WebSocket> {
    let m = socketsByCode.get(code)
    if (!m) {
      m = new Map()
      socketsByCode.set(code, m)
    }
    return m
  }

  function broadcast(code: string, msg: ServerMessage, exceptPlayerId?: string): void {
    for (const [pid, sock] of roomSockets(code)) {
      if (pid === exceptPlayerId) continue
      send(sock, msg)
    }
  }

  /**
   * Broadcast a per-recipient message: `build(pid)` computes what that player
   * should receive (or null to send them nothing). Used for viewer-specific
   * withholding, e.g. the hiding zone is sent to the hider but null to seekers.
   */
  function broadcastEach(code: string, build: (pid: string) => ServerMessage | null): void {
    for (const [pid, sock] of roomSockets(code)) {
      const msg = build(pid)
      if (msg) send(sock, msg)
    }
  }

  app.get('/ws', { websocket: true }, (socket) => {
    let ctx: SocketCtx | null = null

    socket.on('message', async (raw: Buffer) => {
      let msg: ClientMessage
      try {
        msg = JSON.parse(raw.toString()) as ClientMessage
      } catch {
        send(socket, { t: 'error', code: 'bad_message', message: 'invalid JSON' })
        return
      }

      // First message must be the hello handshake.
      if (!ctx) {
        if (msg.t !== 'hello') {
          send(socket, { t: 'error', code: 'bad_message', message: 'expected hello' })
          socket.close()
          return
        }
        const resolved = await auth.resolve(msg.code, msg.rejoinToken)
        if (!resolved) {
          send(socket, { t: 'error', code: 'bad_token', message: 'invalid room or token' })
          socket.close()
          return
        }
        const code = msg.code.toUpperCase()
        const hub = registry.getOrCreate(code)
        // "Returning" means this player had a live presence this process-lifetime:
        // an open socket (rapid reconnect) or a pending grace-period drop. Hub
        // membership alone no longer implies it — we now seed absent members from
        // the durable roster below (as disconnected), so a first-time joiner would
        // otherwise be misread as returning.
        const dropKey = `${code}:${resolved.player.id}`
        const wasMember = roomSockets(code).has(resolved.player.id) || dropTimers.has(dropKey)
        // Seed the hub from the durable roster for any members it doesn't already
        // know (e.g. this hub was just created after a server restart, or peers
        // haven't reconnected yet). They start `connected: false` — their real
        // presence flips true when their own socket sends `hello`. Without this,
        // a reconnecting client's `welcome` would list only itself and the UI
        // would lose the other players' names.
        for (const member of resolved.roster) {
          if (!hub.members().some((m) => m.id === member.id)) {
            hub.addMember({
              id: member.id,
              name: member.name,
              role: member.role,
              isHost: member.isHost,
            })
            hub.setConnected(member.id, false)
          }
        }
        // The connecting player is authoritatively present.
        hub.addMember({
          id: resolved.player.id,
          name: resolved.player.name,
          role: resolved.player.role,
          isHost: resolved.player.isHost,
        })
        ctx = { playerId: resolved.player.id, code, hub, alive: true }
        roomSockets(code).set(resolved.player.id, socket)

        // Reconnect: cancel any pending drop timer for this player.
        const pendingDrop = dropTimers.get(dropKey)
        if (pendingDrop) {
          clearTimeout(pendingDrop)
          dropTimers.delete(dropKey)
        }

        // Fresh welcome reconciles the reconnecting client's state.
        send(socket, {
          t: 'welcome',
          you: resolved.player,
          players: hub.publicMembers(),
          phase: hub.getPhase(),
          phaseStartedAt: hub.getPhaseStartedAt(),
          // Withheld from seekers — the zone is the hider's secret (see zoneFor).
          zone: hub.zoneFor(resolved.player.id),
          // Reconcile pause state on (re)connect so a client that joined mid-pause
          // doesn't miss the edge-triggered `paused` broadcast it never saw.
          paused: hub.isPaused(),
          pausedAccumMs: hub.getPausedAccumMs(),
          pausedAt: hub.getPausedAt(),
          // Question state for the round, so a refreshing / reconnecting client
          // rebuilds it instead of losing it (issue #42).
          questionLog: hub.questionLog(),
        })
        // New player → joined; returning player → presence reconnected.
        if (wasMember) {
          broadcast(
            code,
            { t: 'player.presence', playerId: resolved.player.id, connected: true },
            resolved.player.id,
          )
        } else {
          broadcast(code, { t: 'player.joined', player: resolved.player }, resolved.player.id)
        }
        return
      }

      // Authenticated message handling.
      handleMessage(ctx, socket, msg, broadcast, broadcastEach, opts.persistHiderRole)
    })

    socket.on('pong', () => {
      if (ctx) ctx.alive = true
    })

    socket.on('close', () => {
      if (!ctx) return
      const { code, playerId, hub } = ctx
      roomSockets(code).delete(playerId)

      // Don't drop immediately: mark disconnected (presence) and give the player
      // a grace period to reconnect with their rejoin token (MULTI-004).
      hub.setConnected(playerId, false)
      broadcast(code, { t: 'player.presence', playerId, connected: false })

      const key = `${code}:${playerId}`
      const existing = dropTimers.get(key)
      if (existing) clearTimeout(existing)
      const timer = setTimeout(() => {
        dropTimers.delete(key)
        // Only fully drop if they never reconnected (no live socket).
        if (!roomSockets(code).has(playerId)) {
          hub.removeMember(playerId)
          broadcast(code, { t: 'player.left', playerId })
          registry.disposeIfEmpty(code)
          if (roomSockets(code).size === 0) socketsByCode.delete(code)
        }
      }, dropTimeoutMs)
      timer.unref?.()
      dropTimers.set(key, timer)
    })
  })

  // Position broadcast tick: coalesced latest-per-player, withholding applied
  // per-viewer by the RoomHub.
  const batchTimer = setInterval(() => {
    const now = Date.now()
    for (const [code, sockets] of socketsByCode) {
      const hub = registry.get(code)
      if (!hub) continue
      // Per-viewer positions (hider withheld from seekers).
      for (const [pid, sock] of sockets) {
        const positions = hub.positionBatchFor(pid)
        if (positions.length > 0) send(sock, { t: 'pos.batch', positions })
      }
      // Leak-free GPS presence (ADMIN-001): same list for everyone (IDs only, no
      // coordinates), so a seeker host learns the hider has GPS without seeing
      // where. Broadcast every tick so the host's status icons stay live.
      const online = hub.gpsPresentIds(now, gpsStalenessMs)
      broadcast(code, { t: 'gps.presence', online })
    }
  }, batchIntervalMs)
  batchTimer.unref?.()

  // Heartbeat: ping all sockets; mark presence on pong.
  const heartbeatTimer = setInterval(() => {
    for (const sockets of socketsByCode.values()) {
      for (const sock of sockets.values()) {
        try {
          sock.ping()
        } catch {
          // ignore
        }
      }
    }
  }, heartbeatMs)
  heartbeatTimer.unref?.()

  app.addHook('onClose', async () => {
    clearInterval(batchTimer)
    clearInterval(heartbeatTimer)
  })
}

/** Handle an authenticated (post-hello) client message. */
function handleMessage(
  ctx: SocketCtx,
  socket: WebSocket,
  msg: ClientMessage,
  broadcast: (code: string, msg: ServerMessage, exceptPlayerId?: string) => void,
  broadcastEach: (code: string, build: (pid: string) => ServerMessage | null) => void,
  persistHiderRole?: (code: string, hiderId: string) => Promise<void>,
): void {
  const { hub, code, playerId } = ctx
  switch (msg.t) {
    case 'pos': {
      const breached = hub.updatePosition(playerId, msg.pos)
      if (breached) broadcast(code, { t: 'zone.breach', playerId })
      break
    }
    case 'zone.set': {
      hub.setZone(msg.zone)
      // The zone is the hider's secret — seekers must deduce it from answers.
      // Send the real zone to non-seekers; seekers get null (the server still
      // holds it for breach detection). Withholding decided by zoneFor.
      broadcastEach(code, (pid) => ({ t: 'zone', zone: hub.zoneFor(pid) }))
      break
    }
    case 'ruledout.add': {
      hub.addRuledOutCells(msg.cells)
      broadcast(code, { t: 'ruledout', cells: hub.ruledOutCells() })
      break
    }
    case 'host.action': {
      // Host-authoritative control (MULTI-003b-1). Non-host and unknown actions
      // are ignored by the hub. pause/resume are orthogonal to the phase machine,
      // so they route to applyHostPause and broadcast a `paused` message.
      if (msg.action === 'pause' || msg.action === 'resume') {
        const paused = hub.applyHostPause(playerId, msg.action === 'pause')
        if (paused !== null) {
          broadcast(code, {
            t: 'paused',
            paused,
            pausedAccumMs: hub.getPausedAccumMs(),
            pausedAt: hub.getPausedAt(),
          })
        }
      } else {
        const phase = hub.applyHostAction(playerId, msg.action)
        if (phase) broadcast(code, { t: 'phase', phase, startedAt: hub.getPhaseStartedAt()! })
      }
      break
    }
    case 'set-hider': {
      // Host picks the hider. The hub reassigns roles (single hider) and returns
      // the updated roster; broadcast it to EVERYONE (incl. the host) so all
      // clients reconcile roles from the authoritative result.
      const players = hub.setHider(playerId, msg.playerId)
      if (players) {
        broadcast(code, { t: 'roster', players })
        // Persist the assignment so a reconnecting client (auth.resolve reads the
        // DB) keeps its role across a refresh / server restart — otherwise the
        // hider comes back as a seeker. Fire-and-forget; a DB hiccup only loses
        // durability of the role, not the live in-memory assignment.
        void persistHiderRole?.(code, msg.playerId)?.catch((err) => {
          console.error('[set-hider] failed to persist role', err)
        })
      }
      break
    }
    case 'game.event': {
      // Record question events BEFORE relaying so a client that reconnects can
      // replay them (issue #42) — without this, a refresh dropped the pending
      // question permanently. Non-question kinds are ignored by the hub.
      hub.recordGameEvent(msg.kind, msg.payload)
      // Relay question/curse/card/trap events to everyone else, tagged with the
      // sender so clients can suppress their own echo (MULTI-003b-2/3).
      broadcast(
        code,
        { t: 'game.event', kind: msg.kind, from: playerId, payload: msg.payload },
        playerId,
      )
      break
    }
    case 'time.sync': {
      // Clock-sync reply for timer alignment (MULTI-003b-3). Reply only to the
      // requester with the server's current time.
      send(socket, { t: 'time.reply', t1: msg.t1, t2: Date.now() })
      break
    }
    case 'hello':
      // Already authenticated — ignore a duplicate hello.
      break
    default: {
      send(socket, { t: 'error', code: 'bad_message', message: 'unknown message' })
    }
  }
}
