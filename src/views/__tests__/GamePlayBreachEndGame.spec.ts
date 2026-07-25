import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { ref, nextTick } from 'vue'
import { render, screen, cleanup, fireEvent } from '@testing-library/vue'
import { createPinia, setActivePinia } from 'pinia'
import GamePlayView from '../GamePlayView.vue'
import { useGameStore, GamePhase } from '@/stores/gameStore'
import { useRoomStore } from '@/stores/roomStore'
import { useSync, createSyncSession, __resetSyncSession, __setSyncSession } from '@/composables/useSync'
import { __resetQuestionCurseSync } from '@/composables/useQuestionCurseSync'
import type { SyncService, SyncStatus } from '@/services/sync/syncService'
import type { ClientMessage, ServerMessage } from '@/services/sync/protocol'

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  RouterLink: { template: '<a><slot /></a>' },
}))

// MapPanel drags in Leaflet; stub it so this spec exercises only the view-level
// wiring. Stubbing it ALSO models the bug: the real MapPanel is where the
// transition used to live, so if the stub can still reach end-game, the logic
// is genuinely tab-independent.
vi.mock('@/components/MapPanel.vue', () => ({
  default: { name: 'MapPanel', template: '<div data-testid="map-panel-stub" />' },
}))

function fakeService() {
  const handlers = new Set<(m: ServerMessage) => void>()
  const status = ref<SyncStatus>('connected')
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

/**
 * BUG-006 (issue #38): the breach → end-game transition lived in MapPanel, which
 * GamePlayView's v-else-if chain only mounts on the Map tab. If nobody had the
 * map open when a seeker breached, the watcher didn't exist and the round never
 * ended. Opening the map later didn't help either: `watch` without
 * `immediate: true` only fires on CHANGE, and `isBreached` was already true.
 */
describe('breach advances to end-game regardless of tab (BUG-006)', () => {
  let f: ReturnType<typeof fakeService>

  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    __resetSyncSession()
    __resetQuestionCurseSync()
    f = fakeService()
    const session = createSyncSession({ service: f.svc })
    __setSyncSession(session)
    void session.connect({ url: 'ws://x/ws', code: 'ABCD', rejoinToken: 'tok' })
  })
  afterEach(() => {
    cleanup()
    __resetSyncSession()
    __resetQuestionCurseSync()
  })

  function enterRoomSeeking(role: 'seeker' | 'hider') {
    const game = useGameStore()
    game.currentPhase = GamePhase.Seeking
    const room = useRoomStore()
    room.code = 'ABCD'
    room.rejoinToken = 'tok'
    room.self = { id: 'p1', name: 'Pat', role, isHost: false, connected: true }
  }

  it('advances to end-game while the hider sits on the default Questions tab', async () => {
    enterRoomSeeking('hider')
    const game = useGameStore()
    const sync = useSync()
    render(GamePlayView)
    await nextTick()
    // Default tab is Questions — MapPanel is not mounted at all.
    expect(screen.queryByTestId('map-tab')).toBeNull()

    sync.breachedSeekers.value = ['s2']
    await nextTick()

    expect(game.currentPhase).toBe(GamePhase.EndGame)
  })

  it('advances to end-game for a seeker on a non-map tab too', async () => {
    enterRoomSeeking('seeker')
    const game = useGameStore()
    const sync = useSync()
    render(GamePlayView)
    await nextTick()

    sync.breachedSeekers.value = ['s1']
    await nextTick()

    expect(game.currentPhase).toBe(GamePhase.EndGame)
  })

  it('acts on a breach that arrived BEFORE the view mounted', async () => {
    // The regression that made the old bug unrecoverable: a plain watch() only
    // fires on change, so a breach already present at mount was ignored forever.
    enterRoomSeeking('hider')
    const game = useGameStore()
    const sync = useSync()
    sync.breachedSeekers.value = ['s2'] // breach lands first...

    render(GamePlayView) // ...then the view mounts
    await nextTick()

    expect(game.currentPhase).toBe(GamePhase.EndGame)
  })

  it('still advances when the player navigates to the Map tab', async () => {
    // Guard against fixing the mount dependency by accidentally moving the
    // trigger somewhere the map tab breaks it.
    enterRoomSeeking('hider')
    const game = useGameStore()
    const sync = useSync()
    render(GamePlayView)
    await nextTick()

    await fireEvent.click(screen.getByTestId('nav-tab-map'))
    await nextTick()
    sync.breachedSeekers.value = ['s2']
    await nextTick()

    expect(game.currentPhase).toBe(GamePhase.EndGame)
  })

  it('does not advance the phase outside the seeking phase', async () => {
    enterRoomSeeking('hider')
    const game = useGameStore()
    game.currentPhase = GamePhase.HidingPeriod
    const sync = useSync()
    render(GamePlayView)
    await nextTick()

    sync.breachedSeekers.value = ['s2']
    await nextTick()

    expect(game.currentPhase).toBe(GamePhase.HidingPeriod)
  })

  it('advances only once when more seekers breach', async () => {
    enterRoomSeeking('hider')
    const game = useGameStore()
    const sync = useSync()
    render(GamePlayView)
    await nextTick()

    sync.breachedSeekers.value = ['s1']
    await nextTick()
    const spy = vi.spyOn(game, 'enterHidingZone')

    sync.breachedSeekers.value = ['s1', 's2'] // a second seeker walks in
    await nextTick()

    expect(spy).not.toHaveBeenCalled()
    expect(game.currentPhase).toBe(GamePhase.EndGame)
  })
})
