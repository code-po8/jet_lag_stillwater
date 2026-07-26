/**
 * Restore persisted store state on app load (issue #44).
 *
 * Every store already persisted to localStorage on every change and already
 * implemented `rehydrate()` — but nothing ever called it. State was written
 * faithfully and then discarded on reload, so a hider who refreshed lost their
 * entire hand, and the round's phase reset to setup. The store specs passed
 * throughout because they call `rehydrate()` by hand, which is exactly what
 * masked the gap.
 *
 * Ordering vs. the server: this runs at boot, BEFORE the WebSocket connects.
 * For anything the server owns (phase, roster, question log) the server wins as
 * soon as `welcome` lands — `useMultiplayerBridge` mirrors `sync.phase` into the
 * gameStore with `immediate: true`, and the question log rebuilds the question
 * store outright (#42). So this fills the offline gap and is then corrected,
 * rather than competing with the server.
 *
 * `roomStore` is deliberately absent: it self-rehydrates on construction (its
 * `persistedRole` keeps role-locked UI correct across a reload), so calling it
 * here would be redundant.
 *
 * Cards are the case with no server fallback at all. `RoomHub` holds no card
 * state by design — a hider's hand is private — and `card.drawn` is a no-op on
 * the receiving client, so localStorage is the ONLY copy that exists. Restoring
 * it here is the whole fix, not a nicety. Note the limitation this leaves: a
 * hider rejoining from a different device still cannot recover their hand.
 */
import { useCardStore } from './cardStore'
import { useGameStore } from './gameStore'
import { useQuestionStore } from './questionStore'
import { useVectorShades } from '@/composables/useVectorShades'

/**
 * Rehydrate one store, isolating failures.
 *
 * The individual `rehydrate()` implementations already swallow parse errors and
 * fall back to defaults, but this guards the call itself: one store failing
 * unexpectedly must not cost the player the other two, and must never prevent
 * the app from mounting.
 */
function safely(name: string, fn: () => void): void {
  try {
    fn()
  } catch (err) {
    console.warn(`[rehydrate] ${name} failed to restore; continuing with defaults`, err)
  }
}

/**
 * Restore all client-persisted stores. Call once, after Pinia is installed and
 * before the app mounts. Safe to call more than once (each store overwrites
 * from the same persisted snapshot).
 */
export function rehydrateStores(): void {
  safely('cardStore', () => useCardStore().rehydrate())
  safely('gameStore', () => useGameStore().rehydrate())
  safely('questionStore', () => useQuestionStore().rehydrate())
  // Not a Pinia store, but persisted the same way and restored here for the same
  // reason (THERMO-005): a reload must not silently undo map exclusions the
  // seeker paid cards to deduce.
  safely('vectorShades', () => useVectorShades().rehydrate())
}
