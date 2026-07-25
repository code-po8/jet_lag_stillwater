import { describe, it, expect, beforeEach } from 'vitest'
import { RoomHub } from '../roomHub.js'
import type { Position, Zone } from '@jet-lag-stillwater/shared'

const hiderPlayer = { id: 'h1', name: 'Hank', role: 'hider' as const, isHost: true }
const seekerPlayer = { id: 's1', name: 'Sue', role: 'seeker' as const, isHost: false }
const seeker2 = { id: 's2', name: 'Sam', role: 'seeker' as const, isHost: false }

function pos(lat: number, lng: number): Position {
  return { lat, lng, ts: 1000 }
}

describe('RoomHub membership', () => {
  let hub: RoomHub
  beforeEach(() => {
    hub = new RoomHub('ABCD')
  })

  it('adds and lists members', () => {
    hub.addMember(hiderPlayer)
    hub.addMember(seekerPlayer)
    expect(
      hub
        .members()
        .map((m) => m.id)
        .sort(),
    ).toEqual(['h1', 's1'])
  })

  it('marks a member connected on add', () => {
    hub.addMember(seekerPlayer)
    expect(hub.members()[0]!.connected).toBe(true)
  })

  it('removes a member', () => {
    hub.addMember(seekerPlayer)
    hub.removeMember('s1')
    expect(hub.members()).toHaveLength(0)
  })

  it('reports emptiness', () => {
    expect(hub.isEmpty()).toBe(true)
    hub.addMember(seekerPlayer)
    expect(hub.isEmpty()).toBe(false)
  })
})

describe('RoomHub position coalescing', () => {
  let hub: RoomHub
  beforeEach(() => {
    hub = new RoomHub('ABCD')
    hub.addMember(hiderPlayer)
    hub.addMember(seekerPlayer)
  })

  it('keeps only the latest position per player', () => {
    hub.updatePosition('s1', pos(36.1, -97.0))
    hub.updatePosition('s1', pos(36.2, -97.1))
    const batch = hub.positionBatchFor('h1')
    const s1 = batch.find((b) => b.playerId === 's1')
    expect(s1!.pos.lat).toBe(36.2)
  })
})

describe('RoomHub hider-position withholding', () => {
  let hub: RoomHub
  beforeEach(() => {
    hub = new RoomHub('ABCD')
    hub.addMember(hiderPlayer)
    hub.addMember(seekerPlayer)
    hub.updatePosition('h1', pos(36.12, -97.07)) // hider location
    hub.updatePosition('s1', pos(36.1, -97.0)) // seeker location
  })

  it('a SEEKER never receives the hider position', () => {
    const batch = hub.positionBatchFor('s1')
    expect(batch.find((b) => b.playerId === 'h1')).toBeUndefined()
  })

  it('a SEEKER still receives other seekers', () => {
    hub.addMember(seeker2)
    hub.updatePosition('s2', pos(36.11, -97.01))
    const batch = hub.positionBatchFor('s1')
    expect(batch.find((b) => b.playerId === 's2')).toBeDefined()
  })

  it('the HIDER receives seeker positions', () => {
    const batch = hub.positionBatchFor('h1')
    expect(batch.find((b) => b.playerId === 's1')).toBeDefined()
  })

  it('the HIDER does not get their own position echoed', () => {
    const batch = hub.positionBatchFor('h1')
    expect(batch.find((b) => b.playerId === 'h1')).toBeUndefined()
  })
})

describe('RoomHub GPS presence (ADMIN-001, leak-free)', () => {
  let hub: RoomHub
  beforeEach(() => {
    hub = new RoomHub('ABCD')
    hub.addMember(hiderPlayer)
    hub.addMember(seekerPlayer)
  })

  it('lists connected members with a fresh position (ids only, no coordinates)', () => {
    hub.updatePosition('h1', pos(36.12, -97.07)) // ts 1000
    hub.updatePosition('s1', pos(36.1, -97.0)) // ts 1000
    // now=5000, staleness=10000 → both fresh (within 10s).
    expect(hub.gpsPresentIds(5000, 10_000).sort()).toEqual(['h1', 's1'])
  })

  it('includes the HIDER even though a seeker never gets the hider LOCATION', () => {
    hub.updatePosition('h1', pos(36.12, -97.07))
    // Presence carries the hider ID (safe) — the coordinate is only withheld in
    // positionBatchFor, not here.
    expect(hub.gpsPresentIds(2000, 10_000)).toContain('h1')
    expect(hub.positionBatchFor('s1').find((b) => b.playerId === 'h1')).toBeUndefined()
  })

  it('excludes players whose last fix is stale', () => {
    hub.updatePosition('s1', pos(36.1, -97.0)) // ts 1000
    // now=20000, staleness=10000 → 19s old, stale.
    expect(hub.gpsPresentIds(20_000, 10_000)).not.toContain('s1')
  })

  it('excludes players with no fix at all', () => {
    hub.updatePosition('s1', pos(36.1, -97.0))
    expect(hub.gpsPresentIds(2000, 10_000)).not.toContain('h1')
  })

  it('excludes disconnected members even with a fresh fix', () => {
    hub.updatePosition('s1', pos(36.1, -97.0))
    hub.setConnected('s1', false)
    expect(hub.gpsPresentIds(2000, 10_000)).not.toContain('s1')
  })
})

describe('RoomHub zone + breach', () => {
  let hub: RoomHub
  const zone: Zone = { lat: 36.12, lng: -97.07, radiusM: 402 }
  beforeEach(() => {
    hub = new RoomHub('ABCD')
    hub.addMember(hiderPlayer)
    hub.addMember(seekerPlayer)
    hub.setZone(zone)
  })

  it('stores and returns the zone', () => {
    expect(hub.getZone()).toEqual(zone)
  })

  it('detects a breach when a seeker is inside the zone radius', () => {
    // ~same point as the zone center → inside
    const breached = hub.updatePosition('s1', pos(36.12, -97.07))
    expect(breached).toBe(true)
    expect(hub.breachedSeekers()).toContain('s1')
  })

  it('does not breach when the seeker is far outside the radius', () => {
    const breached = hub.updatePosition('s1', pos(36.3, -97.3))
    expect(breached).toBe(false)
    expect(hub.breachedSeekers()).not.toContain('s1')
  })

  it('a hider inside their own zone is never a breach', () => {
    const breached = hub.updatePosition('h1', pos(36.12, -97.07))
    expect(breached).toBe(false)
  })

  it('reports breach only once per seeker (no duplicate events)', () => {
    expect(hub.updatePosition('s1', pos(36.12, -97.07))).toBe(true)
    // staying inside should not re-fire
    expect(hub.updatePosition('s1', pos(36.1201, -97.0701))).toBe(false)
  })
})

describe('RoomHub phase (host-authoritative)', () => {
  let hub: RoomHub
  beforeEach(() => {
    hub = new RoomHub('ABCD')
    hub.addMember(hiderPlayer) // isHost: true
    hub.addMember(seekerPlayer) // isHost: false
  })

  it('starts in setup', () => {
    expect(hub.getPhase()).toBe('setup')
  })

  it('lets the host transition the phase', () => {
    expect(hub.applyHostAction('h1', 'start-seeking')).toBe('seeking')
    expect(hub.getPhase()).toBe('seeking')
  })

  it('ignores a non-host actor (conflict resolution)', () => {
    expect(hub.applyHostAction('s1', 'start-seeking')).toBeNull()
    expect(hub.getPhase()).toBe('setup')
  })

  it('ignores an unknown action', () => {
    expect(hub.applyHostAction('h1', 'nonsense')).toBeNull()
    expect(hub.getPhase()).toBe('setup')
  })

  it('maps start-hiding and end-round', () => {
    expect(hub.applyHostAction('h1', 'start-hiding')).toBe('hiding-period')
    expect(hub.applyHostAction('h1', 'end-round')).toBe('round-complete')
  })

  it('records the phase start time (injectable now) for timer alignment', () => {
    expect(hub.getPhaseStartedAt()).toBeNull() // setup: no start
    hub.applyHostAction('h1', 'start-hiding', 1_000_000)
    expect(hub.getPhaseStartedAt()).toBe(1_000_000)
    hub.applyHostAction('h1', 'start-seeking', 1_050_000)
    expect(hub.getPhaseStartedAt()).toBe(1_050_000)
  })

  it('does not record a phase start for an ignored (non-host) action', () => {
    hub.applyHostAction('s1', 'start-hiding', 1_000_000)
    expect(hub.getPhaseStartedAt()).toBeNull()
  })

  it('does not treat pause/resume as a phase transition', () => {
    // pause/resume are control actions, not phases — applyHostAction must not
    // map them (the gateway routes them to applyHostPause instead).
    expect(hub.applyHostAction('h1', 'pause')).toBeNull()
    expect(hub.applyHostAction('h1', 'resume')).toBeNull()
    expect(hub.getPhase()).toBe('setup')
  })
})

describe('RoomHub pause (host-authoritative)', () => {
  let hub: RoomHub
  beforeEach(() => {
    hub = new RoomHub('ABCD')
    hub.addMember(hiderPlayer) // isHost: true
    hub.addMember(seekerPlayer) // isHost: false
  })

  it('starts unpaused', () => {
    expect(hub.isPaused()).toBe(false)
  })

  it('lets the host pause and resume, returning the new state', () => {
    expect(hub.applyHostPause('h1', true)).toBe(true)
    expect(hub.isPaused()).toBe(true)
    expect(hub.applyHostPause('h1', false)).toBe(false)
    expect(hub.isPaused()).toBe(false)
  })

  it('ignores a non-host actor', () => {
    expect(hub.applyHostPause('s1', true)).toBeNull()
    expect(hub.isPaused()).toBe(false)
  })

  it('returns null (no broadcast) when the state does not change', () => {
    expect(hub.applyHostPause('h1', false)).toBeNull() // already unpaused
    hub.applyHostPause('h1', true)
    expect(hub.applyHostPause('h1', true)).toBeNull() // already paused
  })

  it('tracks pausedAt on pause and folds the span into pausedAccumMs on resume', () => {
    expect(hub.getPausedAccumMs()).toBe(0)
    expect(hub.getPausedAt()).toBeNull()

    hub.applyHostPause('h1', true, 1_000)
    expect(hub.getPausedAt()).toBe(1_000)
    expect(hub.getPausedAccumMs()).toBe(0) // live span not yet folded in

    hub.applyHostPause('h1', false, 4_000)
    expect(hub.getPausedAt()).toBeNull()
    expect(hub.getPausedAccumMs()).toBe(3_000) // 4_000 − 1_000

    // A second pause accumulates on top of the first.
    hub.applyHostPause('h1', true, 10_000)
    hub.applyHostPause('h1', false, 12_500)
    expect(hub.getPausedAccumMs()).toBe(5_500) // 3_000 + 2_500
  })

  it('resets pause accounting on a new phase', () => {
    hub.applyHostPause('h1', true, 1_000)
    hub.applyHostPause('h1', false, 3_000)
    expect(hub.getPausedAccumMs()).toBe(2_000)

    hub.applyHostAction('h1', 'start-seeking', 5_000)
    expect(hub.isPaused()).toBe(false)
    expect(hub.getPausedAccumMs()).toBe(0)
    expect(hub.getPausedAt()).toBeNull()
  })
})

describe('RoomHub setHider (host-authoritative)', () => {
  let hub: RoomHub
  beforeEach(() => {
    hub = new RoomHub('ABCD')
    hub.addMember(hiderPlayer) // h1, isHost, starts as hider
    hub.addMember(seekerPlayer) // s1
    hub.addMember(seeker2) // s2
  })

  function roleOf(id: string): string | undefined {
    return hub.members().find((m) => m.id === id)?.role
  }

  it('sets the chosen player to hider and everyone else to seeker', () => {
    const players = hub.setHider('h1', 's1')
    expect(players).not.toBeNull()
    expect(roleOf('s1')).toBe('hider')
    expect(roleOf('h1')).toBe('seeker') // host reassigned to seeker
    expect(roleOf('s2')).toBe('seeker')
    // exactly one hider
    expect(hub.members().filter((m) => m.role === 'hider')).toHaveLength(1)
  })

  it('returns the updated public roster', () => {
    const players = hub.setHider('h1', 's1')
    const s1 = players?.find((p) => p.id === 's1')
    expect(s1?.role).toBe('hider')
    expect(players?.map((p) => p.id).sort()).toEqual(['h1', 's1', 's2'])
  })

  it('ignores a non-host actor', () => {
    expect(hub.setHider('s1', 's2')).toBeNull()
    expect(roleOf('s2')).toBe('seeker') // unchanged
  })

  it('ignores an unknown target', () => {
    expect(hub.setHider('h1', 'nobody')).toBeNull()
  })
})

describe('RoomHub ruled-out cells (set union)', () => {
  let hub: RoomHub
  beforeEach(() => {
    hub = new RoomHub('ABCD')
  })

  it('unions added cells with no duplicates', () => {
    hub.addRuledOutCells(['a', 'b'])
    hub.addRuledOutCells(['b', 'c'])
    expect(hub.ruledOutCells().sort()).toEqual(['a', 'b', 'c'])
  })
})

/**
 * Issue #42: question state was lost on refresh. The client persisted to
 * localStorage but never rehydrated, and the server kept NO question state at
 * all — `game.event` was a fire-and-forget relay — so there was nothing to
 * re-sync from either. The hub now records question events so `welcome` can
 * replay them to a (re)connecting client.
 *
 * The log is deliberately opaque: the server records ordered events and does not
 * model game rules. Replaying through the client's existing `applyRemoteEvent`
 * path means one implementation of the rules, not two that can disagree.
 */
describe('RoomHub question event log (issue #42)', () => {
  let hub: RoomHub
  beforeEach(() => {
    hub = new RoomHub('ABCD')
  })

  it('starts empty', () => {
    expect(hub.questionLog()).toEqual([])
  })

  it('records question events in order', () => {
    hub.recordGameEvent('question.asked', { questionId: 'radar-0.5-miles' })
    hub.recordGameEvent('question.answered', { questionId: 'radar-0.5-miles', answer: 'yes' })

    expect(hub.questionLog()).toEqual([
      { kind: 'question.asked', payload: { questionId: 'radar-0.5-miles' } },
      { kind: 'question.answered', payload: { questionId: 'radar-0.5-miles', answer: 'yes' } },
    ])
  })

  it('records a thermometer vector so it survives a refresh', () => {
    hub.recordGameEvent('question.asked', { questionId: 'thermometer-0.5-miles' })
    hub.recordGameEvent('question.vector', {
      questionId: 'thermometer-0.5-miles',
      start: { lat: 36.12, lng: -97.07 },
      end: { lat: 36.13, lng: -97.06 },
    })

    const log = hub.questionLog()
    expect(log).toHaveLength(2)
    expect(log[1]!.kind).toBe('question.vector')
  })

  it('ignores non-question event kinds (cards/curses stay client-local)', () => {
    hub.recordGameEvent('curse.activated', { curseId: 'c1' })
    hub.recordGameEvent('card.drawn', { cardId: 'x' })
    hub.recordGameEvent('timer.sync', {})

    expect(hub.questionLog()).toEqual([])
  })

  it('clears the log when a new round starts so a finished round does not replay', () => {
    hub.addMember(hiderPlayer) // host
    hub.recordGameEvent('question.asked', { questionId: 'radar-0.5-miles' })
    expect(hub.questionLog()).toHaveLength(1)

    hub.applyHostAction(hiderPlayer.id, 'start-hiding')

    expect(hub.questionLog()).toEqual([])
  })

  it('keeps the log across a seeking transition (same round, questions still live)', () => {
    hub.addMember(hiderPlayer)
    hub.applyHostAction(hiderPlayer.id, 'start-hiding')
    hub.recordGameEvent('question.asked', { questionId: 'radar-0.5-miles' })

    hub.applyHostAction(hiderPlayer.id, 'start-seeking')

    expect(hub.questionLog()).toHaveLength(1)
  })

  it('bounds the log so a long game cannot grow it without limit', () => {
    for (let i = 0; i < 600; i++) {
      hub.recordGameEvent('question.asked', { questionId: `q${i}` })
    }
    const log = hub.questionLog()
    expect(log.length).toBeLessThanOrEqual(500)
    // The most recent events are the ones kept.
    expect(log[log.length - 1]!.payload).toEqual({ questionId: 'q599' })
  })

  it('returns a copy so callers cannot mutate the hub state', () => {
    hub.recordGameEvent('question.asked', { questionId: 'radar-0.5-miles' })
    hub.questionLog().push({ kind: 'question.asked', payload: { questionId: 'injected' } })
    expect(hub.questionLog()).toHaveLength(1)
  })
})
