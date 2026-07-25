import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { WebSocket } from 'ws'
import { buildApp } from '../../app.js'
import type { FastifyInstance } from 'fastify'
import type { ConnectionAuth } from '../gateway.js'
import type { ServerMessage } from '@jet-lag-stillwater/shared'

// Mock auth: maps rejoin tokens to players, no DB needed. This exercises the
// full WS gateway over a real socket. Runs as an integration test because it
// binds a port (not the offline unit env).
const PLAYERS: Record<
  string,
  { id: string; name: string; role: 'hider' | 'seeker'; isHost: boolean }
> = {
  'tok-hider': { id: 'h1', name: 'Hank', role: 'hider', isHost: true },
  'tok-seeker': { id: 's1', name: 'Sue', role: 'seeker', isHost: false },
  'tok-seeker2': { id: 's2', name: 'Sam', role: 'seeker', isHost: false },
}
// The durable roster the resolver reports for room ABCD (all known players).
const ROSTER = Object.values(PLAYERS).map((p) => ({ ...p, connected: true }))
const mockAuth: ConnectionAuth = {
  async resolve(code, token) {
    const p = PLAYERS[token]
    if (!p || code.toUpperCase() !== 'ABCD') return null
    return { player: { ...p, connected: true }, roster: ROSTER }
  },
}

function nextMessage(
  ws: WebSocket,
  predicate: (m: ServerMessage) => boolean,
): Promise<ServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for message')), 3000)
    function onMsg(data: Buffer) {
      const msg = JSON.parse(data.toString()) as ServerMessage
      if (predicate(msg)) {
        clearTimeout(timer)
        ws.off('message', onMsg)
        resolve(msg)
      }
    }
    ws.on('message', onMsg)
  })
}

function connect(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
  })
}

describe('WS gateway (integration)', () => {
  let app: FastifyInstance
  let url: string

  beforeEach(async () => {
    app = buildApp({ logger: false, ws: { auth: mockAuth, batchIntervalMs: 100 } })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const addr = app.server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    url = `ws://127.0.0.1:${port}/ws`
  })

  afterEach(async () => {
    await app.close()
  })

  async function helloAs(token: string) {
    const ws = await connect(url)
    ws.send(JSON.stringify({ t: 'hello', code: 'ABCD', rejoinToken: token }))
    const welcome = await nextMessage(ws, (m) => m.t === 'welcome')
    return { ws, welcome }
  }

  it('completes the hello/welcome handshake', async () => {
    const { ws, welcome } = await helloAs('tok-hider')
    expect(welcome.t).toBe('welcome')
    if (welcome.t === 'welcome') expect(welcome.you.id).toBe('h1')
    ws.close()
  })

  it('seeds welcome from the durable roster (peers not yet reconnected)', async () => {
    // A single client connects to a FRESH hub (as after a server restart, or
    // when peers haven't reconnected). Its welcome must still list every roster
    // member — otherwise the UI loses the other players' names.
    const { ws, welcome } = await helloAs('tok-hider')
    expect(welcome.t).toBe('welcome')
    if (welcome.t === 'welcome') {
      const ids = welcome.players.map((p) => p.id).sort()
      expect(ids).toEqual(['h1', 's1', 's2'])
      // The connecting player is present; unseen peers are marked disconnected.
      const self = welcome.players.find((p) => p.id === 'h1')
      const peer = welcome.players.find((p) => p.id === 's1')
      expect(self?.connected).toBe(true)
      expect(peer?.connected).toBe(false)
    }
    ws.close()
  })

  it('treats a first-time connect as a new join, not a reconnect', async () => {
    // Even though the seeker is seeded into the hub from the roster, its FIRST
    // hello is a genuine join → existing members get player.joined (not presence).
    const { ws: hider } = await helloAs('tok-hider')
    const joinedPromise = nextMessage(hider, (m) => m.t === 'player.joined')
    const { ws: seeker } = await helloAs('tok-seeker')
    const joined = await joinedPromise
    expect(joined.t === 'player.joined' && joined.player.id).toBe('s1')
    hider.close()
    seeker.close()
  })

  it('rejects an invalid token', async () => {
    const ws = await connect(url)
    ws.send(JSON.stringify({ t: 'hello', code: 'ABCD', rejoinToken: 'nope' }))
    const err = await nextMessage(ws, (m) => m.t === 'error')
    expect(err.t === 'error' && err.code).toBe('bad_token')
    ws.close()
  })

  it('broadcasts player.joined to existing members', async () => {
    const { ws: hider } = await helloAs('tok-hider')
    const joinedPromise = nextMessage(hider, (m) => m.t === 'player.joined')
    const { ws: seeker } = await helloAs('tok-seeker')
    const joined = await joinedPromise
    expect(joined.t === 'player.joined' && joined.player.id).toBe('s1')
    hider.close()
    seeker.close()
  })

  it('withholds the hider position from a seeker but delivers other seekers', async () => {
    const { ws: hider } = await helloAs('tok-hider')
    const { ws: seeker } = await helloAs('tok-seeker')
    const { ws: seeker2 } = await helloAs('tok-seeker2')

    hider.send(JSON.stringify({ t: 'pos', pos: { lat: 36.12, lng: -97.07, ts: 1 } }))
    seeker2.send(JSON.stringify({ t: 'pos', pos: { lat: 36.1, lng: -97.0, ts: 1 } }))

    const batch = await nextMessage(seeker, (m) => m.t === 'pos.batch')
    if (batch.t === 'pos.batch') {
      const ids = batch.positions.map((p) => p.playerId)
      expect(ids).toContain('s2') // other seeker visible
      expect(ids).not.toContain('h1') // hider withheld
    }
    hider.close()
    seeker.close()
    seeker2.close()
  })

  it('emits zone.breach when a seeker enters the hider zone', async () => {
    const { ws: hider } = await helloAs('tok-hider')
    const { ws: seeker } = await helloAs('tok-seeker')

    hider.send(JSON.stringify({ t: 'zone.set', zone: { lat: 36.12, lng: -97.07, radiusM: 402 } }))
    const breachPromise = nextMessage(hider, (m) => m.t === 'zone.breach')
    // seeker moves into the zone center
    seeker.send(JSON.stringify({ t: 'pos', pos: { lat: 36.12, lng: -97.07, ts: 2 } }))

    const breach = await breachPromise
    expect(breach.t === 'zone.breach' && breach.playerId).toBe('s1')
    hider.close()
    seeker.close()
  })

  it('sends the declared zone to the hider but withholds it from seekers', async () => {
    // The zone is the hider's secret — seekers must deduce it from answers, so
    // they must never receive its coordinates over the wire.
    const { ws: hider } = await helloAs('tok-hider')
    const { ws: seeker } = await helloAs('tok-seeker')

    const hiderZonePromise = nextMessage(hider, (m) => m.t === 'zone')
    const seekerZonePromise = nextMessage(seeker, (m) => m.t === 'zone')
    hider.send(JSON.stringify({ t: 'zone.set', zone: { lat: 36.12, lng: -97.07, radiusM: 402 } }))

    const hiderZone = await hiderZonePromise
    const seekerZone = await seekerZonePromise
    expect(hiderZone.t === 'zone' && hiderZone.zone?.lat).toBe(36.12)
    expect(seekerZone.t === 'zone' && seekerZone.zone).toBeNull()
    hider.close()
    seeker.close()
  })

  it('withholds the zone from a seeker in the welcome snapshot', async () => {
    // A seeker joining AFTER the zone is set must not learn it via `welcome`.
    const { ws: hider } = await helloAs('tok-hider')
    const zoneAck = nextMessage(hider, (m) => m.t === 'zone')
    hider.send(JSON.stringify({ t: 'zone.set', zone: { lat: 36.12, lng: -97.07, radiusM: 402 } }))
    await zoneAck // ensure the hub has the zone before the seeker connects

    const { ws: seeker, welcome: seekerWelcome } = await helloAs('tok-seeker')
    expect(seekerWelcome.t === 'welcome' && seekerWelcome.zone).toBeNull()

    // A (re)connecting hider still gets it.
    const { ws: hider2, welcome: hiderWelcome } = await helloAs('tok-hider')
    expect(hiderWelcome.t === 'welcome' && hiderWelcome.zone?.lat).toBe(36.12)

    hider.close()
    seeker.close()
    hider2.close()
  })

  it('broadcasts ruled-out cells as a union', async () => {
    const { ws: seeker } = await helloAs('tok-seeker')
    seeker.send(JSON.stringify({ t: 'ruledout.add', cells: ['a', 'b'] }))
    const ruled = await nextMessage(seeker, (m) => m.t === 'ruledout')
    if (ruled.t === 'ruledout') expect(ruled.cells.sort()).toEqual(['a', 'b'])
    seeker.close()
  })

  it('broadcasts a phase change when the HOST sends host.action', async () => {
    const { ws: hider } = await helloAs('tok-hider') // host
    const { ws: seeker } = await helloAs('tok-seeker')

    const phasePromise = nextMessage(seeker, (m) => m.t === 'phase')
    hider.send(JSON.stringify({ t: 'host.action', action: 'start-seeking' }))

    const phase = await phasePromise
    expect(phase.t === 'phase' && phase.phase).toBe('seeking')
    // Carries the server phase-start instant for cross-device timer alignment.
    expect(phase.t === 'phase' && typeof phase.startedAt).toBe('number')
    hider.close()
    seeker.close()
  })

  it('broadcasts a paused message when the HOST pauses/resumes', async () => {
    const { ws: hider } = await helloAs('tok-hider') // host
    const { ws: seeker } = await helloAs('tok-seeker')

    const pausedPromise = nextMessage(seeker, (m) => m.t === 'paused')
    hider.send(JSON.stringify({ t: 'host.action', action: 'pause' }))
    const paused = await pausedPromise
    expect(paused.t === 'paused' && paused.paused).toBe(true)

    const resumedPromise = nextMessage(seeker, (m) => m.t === 'paused')
    hider.send(JSON.stringify({ t: 'host.action', action: 'resume' }))
    const resumed = await resumedPromise
    expect(resumed.t === 'paused' && resumed.paused).toBe(false)

    hider.close()
    seeker.close()
  })

  it('broadcasts a roster with updated roles when the HOST sets the hider', async () => {
    const { ws: hider } = await helloAs('tok-hider') // host, starts as hider
    const { ws: seeker } = await helloAs('tok-seeker') // s1

    // Host picks s1 as the hider → s1 becomes hider, host becomes seeker.
    const rosterPromise = nextMessage(seeker, (m) => m.t === 'roster')
    hider.send(JSON.stringify({ t: 'set-hider', playerId: 's1' }))
    const roster = await rosterPromise

    if (roster.t === 'roster') {
      const s1 = roster.players.find((p) => p.id === 's1')
      const h1 = roster.players.find((p) => p.id === 'h1')
      expect(s1?.role).toBe('hider')
      expect(h1?.role).toBe('seeker')
    }
    hider.close()
    seeker.close()
  })

  it('ignores set-hider from a NON-host (no roster broadcast)', async () => {
    const { ws: hider } = await helloAs('tok-hider')
    const { ws: seeker } = await helloAs('tok-seeker')

    let got = false
    hider.on('message', (d: Buffer) => {
      if ((JSON.parse(d.toString()) as ServerMessage).t === 'roster') got = true
    })
    seeker.send(JSON.stringify({ t: 'set-hider', playerId: 'h1' }))
    await new Promise((r) => setTimeout(r, 200))
    expect(got).toBe(false)
    hider.close()
    seeker.close()
  })

  it('ignores host.action from a NON-host (no phase broadcast)', async () => {
    const { ws: hider } = await helloAs('tok-hider')
    const { ws: seeker } = await helloAs('tok-seeker')

    let got = false
    seeker.on('message', (d: Buffer) => {
      if ((JSON.parse(d.toString()) as ServerMessage).t === 'phase') got = true
    })
    seeker.send(JSON.stringify({ t: 'host.action', action: 'end-round' }))
    await new Promise((r) => setTimeout(r, 200))
    expect(got).toBe(false)
    hider.close()
    seeker.close()
  })

  it('relays a game.event to OTHERS tagged with the sender, not back to itself', async () => {
    const { ws: hider } = await helloAs('tok-hider')
    const { ws: seeker } = await helloAs('tok-seeker')

    // Sender should NOT receive its own event back.
    let echoed = false
    seeker.on('message', (d: Buffer) => {
      if ((JSON.parse(d.toString()) as ServerMessage).t === 'game.event') echoed = true
    })

    const relayPromise = nextMessage(hider, (m) => m.t === 'game.event')
    seeker.send(
      JSON.stringify({ t: 'game.event', kind: 'question.asked', payload: { questionId: 'q1' } }),
    )

    const relay = await relayPromise
    if (relay.t === 'game.event') {
      expect(relay.kind).toBe('question.asked')
      expect(relay.from).toBe('s1')
      expect(relay.payload).toMatchObject({ questionId: 'q1' })
    }
    await new Promise((r) => setTimeout(r, 100))
    expect(echoed).toBe(false)
    hider.close()
    seeker.close()
  })

  it('broadcasts presence(connected:false) when a player drops, not player.left', async () => {
    const { ws: hider } = await helloAs('tok-hider')
    const { ws: seeker } = await helloAs('tok-seeker')

    let gotLeft = false
    const presencePromise = nextMessage(hider, (m) => m.t === 'player.presence')
    hider.on('message', (d: Buffer) => {
      if ((JSON.parse(d.toString()) as ServerMessage).t === 'player.left') gotLeft = true
    })
    seeker.close() // drop

    const presence = await presencePromise
    if (presence.t === 'player.presence') {
      expect(presence.playerId).toBe('s1')
      expect(presence.connected).toBe(false)
    }
    expect(gotLeft).toBe(false) // not immediately dropped (grace period)
    hider.close()
  })

  it('replies to a time.sync probe with the server time', async () => {
    const { ws: seeker } = await helloAs('tok-seeker')
    const t1 = 123456
    const replyPromise = nextMessage(seeker, (m) => m.t === 'time.reply')
    seeker.send(JSON.stringify({ t: 'time.sync', t1 }))
    const reply = await replyPromise
    if (reply.t === 'time.reply') {
      expect(reply.t1).toBe(t1)
      expect(typeof reply.t2).toBe('number')
    }
    seeker.close()
  })

  /**
   * Issue #42: a hider who refreshed lost the pending question entirely. The
   * client persisted to localStorage but never rehydrated, and `game.event` was
   * a pure relay with no server-side record — so a reconnecting socket had
   * nothing to catch up from. `welcome` now carries the round's question log.
   */
  describe('question state survives a reconnect (issue #42)', () => {
    it('replays a pending question to a reconnecting client', async () => {
      const { ws: seeker } = await helloAs('tok-seeker')
      const { ws: hider } = await helloAs('tok-hider')

      // The seeker asks; the hider receives the live relay.
      const relayed = nextMessage(hider, (m) => m.t === 'game.event')
      seeker.send(
        JSON.stringify({
          t: 'game.event',
          kind: 'question.asked',
          payload: { questionId: 'radar-0.5-miles' },
        }),
      )
      await relayed

      // The hider refreshes: socket closes, a new one completes the handshake.
      hider.close()
      const { ws: hider2, welcome } = await helloAs('tok-hider')

      expect(welcome.t).toBe('welcome')
      if (welcome.t === 'welcome') {
        expect(welcome.questionLog).toEqual([
          { kind: 'question.asked', payload: { questionId: 'radar-0.5-miles' } },
        ])
      }
      seeker.close()
      hider2.close()
    })

    it('replays a thermometer vector so the hider still sees the arrow', async () => {
      const { ws: seeker } = await helloAs('tok-seeker')
      const { ws: hider } = await helloAs('tok-hider')

      const asked = nextMessage(hider, (m) => m.t === 'game.event')
      seeker.send(
        JSON.stringify({
          t: 'game.event',
          kind: 'question.asked',
          payload: { questionId: 'thermometer-0.5-miles' },
        }),
      )
      await asked
      const vectored = nextMessage(hider, (m) => m.t === 'game.event')
      seeker.send(
        JSON.stringify({
          t: 'game.event',
          kind: 'question.vector',
          payload: {
            questionId: 'thermometer-0.5-miles',
            start: { lat: 36.12, lng: -97.07 },
            end: { lat: 36.13, lng: -97.06 },
          },
        }),
      )
      await vectored

      hider.close()
      const { ws: hider2, welcome } = await helloAs('tok-hider')
      if (welcome.t === 'welcome') {
        expect(welcome.questionLog).toHaveLength(2)
        expect(welcome.questionLog[1]!.kind).toBe('question.vector')
      }
      seeker.close()
      hider2.close()
    })

    it('replays to a brand-new device that has no localStorage at all', async () => {
      // The whole point of server-authoritative state: a player rejoining from a
      // different phone has nothing cached locally, so client-side rehydration
      // alone could never fix this.
      const { ws: seeker } = await helloAs('tok-seeker')
      const { ws: hider } = await helloAs('tok-hider')
      const relayed = nextMessage(hider, (m) => m.t === 'game.event')
      seeker.send(
        JSON.stringify({
          t: 'game.event',
          kind: 'question.asked',
          payload: { questionId: 'radar-0.5-miles' },
        }),
      )
      await relayed
      hider.close()

      // A different socket for the same player == a different device.
      const { ws: fresh, welcome } = await helloAs('tok-hider')
      if (welcome.t === 'welcome') expect(welcome.questionLog).toHaveLength(1)
      seeker.close()
      fresh.close()
    })

    it('sends an empty log when nothing has been asked', async () => {
      const { ws, welcome } = await helloAs('tok-hider')
      if (welcome.t === 'welcome') expect(welcome.questionLog).toEqual([])
      ws.close()
    })

    it('does not record card/curse events (they stay client-local)', async () => {
      const { ws: seeker } = await helloAs('tok-seeker')
      const { ws: hider } = await helloAs('tok-hider')
      const relayed = nextMessage(hider, (m) => m.t === 'game.event')
      seeker.send(
        JSON.stringify({ t: 'game.event', kind: 'curse.activated', payload: { curseId: 'c1' } }),
      )
      await relayed

      hider.close()
      const { ws: hider2, welcome } = await helloAs('tok-hider')
      if (welcome.t === 'welcome') expect(welcome.questionLog).toEqual([])
      seeker.close()
      hider2.close()
    })
  })
})
