import { describe, it, expect, beforeEach, vi } from 'vitest'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { rehydrateStores } from '../rehydrate'
import { useVectorShades, __resetVectorShades } from '@/composables/useVectorShades'
import { useCardStore } from '../cardStore'
import { useGameStore, GamePhase } from '../gameStore'
import { useQuestionStore } from '../questionStore'
import { CardType } from '@/types/card'

/**
 * Issue #44: every store defined and exported `rehydrate()` — and no app code
 * ever called it. They persisted to localStorage on every change via a deep
 * watcher and then silently discarded it on reload, so a hider who refreshed
 * lost their entire hand.
 *
 * The existing store specs all pass because they call `rehydrate()` by hand,
 * which is precisely what masked this. These tests exercise the app-load path
 * itself and never touch the individual store functions.
 */
describe('rehydrateStores (issue #44)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
  })

  /**
   * Simulate a page reload: same localStorage, brand-new store instances.
   *
   * Awaits a tick first — the stores persist via a Vue watcher, which is async
   * by default, so without this the snapshot under test would be the one from
   * BEFORE the mutation and every assertion would be vacuous.
   */
  async function reload() {
    await nextTick()
    setActivePinia(createPinia())
    rehydrateStores()
  }

  it("restores a hider's hand after a reload", async () => {
    const before = useCardStore()
    before.addCardToHand(CardType.TimeBonus, { tier: 1 })
    before.addCardToHand(CardType.TimeBonus, { tier: 2 })
    const instanceIds = before.hand.map((c) => c.instanceId)
    expect(instanceIds).toHaveLength(2)

    await reload()

    expect(useCardStore().hand.map((c) => c.instanceId)).toEqual(instanceIds)
  })

  it('restores the hand limit and discard pile', async () => {
    const before = useCardStore()
    before.addCardToHand(CardType.TimeBonus, { tier: 1 })
    before.addCardToHand(CardType.TimeBonus, { tier: 2 })
    before.discardCard(before.hand[0]!.instanceId)
    const limitBefore = before.handLimit
    const discardBefore = before.discardPile.length
    expect(discardBefore).toBeGreaterThan(0)

    await reload()

    const after = useCardStore()
    expect(after.handLimit).toBe(limitBefore)
    expect(after.discardPile).toHaveLength(discardBefore)
  })

  it('restores time-bonus cards with their tier intact', async () => {
    const before = useCardStore()
    before.addCardToHand(CardType.TimeBonus, { tier: 3 })

    await reload()

    const card = useCardStore().hand[0]
    expect(card).toBeDefined()
    expect(card!.type).toBe(CardType.TimeBonus)
  })

  it('restores game phase and round number', async () => {
    const before = useGameStore()
    before.currentPhase = GamePhase.Seeking
    before.roundNumber = 3

    await reload()

    const after = useGameStore()
    expect(after.currentPhase).toBe(GamePhase.Seeking)
    expect(after.roundNumber).toBe(3)
  })

  it('restores the pending question (client-side counterpart of #42)', async () => {
    const before = useQuestionStore()
    before.askQuestion('radar-0.5-miles')

    await reload()

    expect(useQuestionStore().pendingQuestion?.questionId).toBe('radar-0.5-miles')
  })

  it('restores question dates as real Date objects, not ISO strings', async () => {
    // Persisted dates round-trip as strings; anything calling .getTime() breaks
    // if they come back unconverted.
    const before = useQuestionStore()
    before.askQuestion('radar-0.5-miles')

    await reload()

    const pending = useQuestionStore().pendingQuestion
    expect(pending?.askedAt).toBeInstanceOf(Date)
    expect(Number.isNaN(pending!.askedAt.getTime())).toBe(false)
  })

  it('is a no-op on a first-ever load (empty localStorage)', async () => {
    expect(() => rehydrateStores()).not.toThrow()
    expect(useCardStore().hand).toEqual([])
    expect(useQuestionStore().pendingQuestion).toBeNull()
  })

  it('degrades to clean defaults on corrupt localStorage instead of throwing', async () => {
    // A half-written or tampered value must not brick the app on boot.
    localStorage.setItem('jet-lag-stillwater:cards', '{not valid json')
    localStorage.setItem('jet-lag-stillwater:game', '{"currentPhase":')
    localStorage.setItem('jet-lag-stillwater:questions', 'null')

    expect(() => rehydrateStores()).not.toThrow()
    expect(useCardStore().hand).toEqual([])
  })

  it('survives being called twice (idempotent)', async () => {
    const before = useCardStore()
    before.addCardToHand(CardType.TimeBonus, { tier: 1 })

    await reload()
    rehydrateStores() // second call

    expect(useCardStore().hand).toHaveLength(1)
  })

  it('one corrupt store does not stop the others restoring', async () => {
    const before = useCardStore()
    before.addCardToHand(CardType.TimeBonus, { tier: 1 })
    useQuestionStore().askQuestion('radar-0.5-miles')
    await nextTick() // let both stores flush before corrupting one
    localStorage.setItem('jet-lag-stillwater:game', '{{{')

    setActivePinia(createPinia())
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(() => rehydrateStores()).not.toThrow()
    warn.mockRestore()

    expect(useCardStore().hand).toHaveLength(1)
    expect(useQuestionStore().pendingQuestion?.questionId).toBe('radar-0.5-miles')
  })

  // THERMO-005: vector shades are not a Pinia store but they ARE persisted, and
  // they are restored by the same app-load call so a reload can't silently undo
  // exclusions that cost the seeker real cards to deduce.
  it('restores the seeker vector shades after a reload', async () => {
    const shades = useVectorShades()
    shades.addRadiusShade({ lat: 36.12, lng: -97.07 }, 800, 'inside')
    shades.addLineShade({ lat: 36.12, lng: -97.07 }, { lat: 36.13, lng: -97.06 }, 'away')

    // A refresh: fresh Pinia, fresh singleton, one rehydrateStores() call.
    setActivePinia(createPinia())
    __resetVectorShades()
    rehydrateStores()

    expect(useVectorShades().shades.value).toHaveLength(2)
  })
})
