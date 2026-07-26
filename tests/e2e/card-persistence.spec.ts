import { test, expect } from '@playwright/test'

/**
 * Issue #44: the stores persisted to localStorage on every change but nothing
 * ever read it back, so a hider who refreshed lost their whole hand.
 *
 * This asserts the restored state is visible in the UI, not merely still sitting
 * in localStorage — checking storage alone would pass even with the fix removed,
 * since writing was never the broken half.
 */
test('a persisted hand is restored into the UI after a reload', async ({ page }) => {
  await page.goto('/')

  // Seed a hand as a previous session would have left it.
  await page.evaluate(() => {
    localStorage.setItem(
      'jet-lag-stillwater:cards',
      JSON.stringify({
        hand: [
          {
            id: 'time-bonus-tier-1',
            instanceId: 'persisted-instance-1',
            type: 'time-bonus',
            name: 'Time Bonus (Tier 1)',
            description: 'Seeded by the persistence test',
            tier: 1,
            bonusMinutes: { small: 2, medium: 3, large: 5 },
          },
        ],
        handLimit: 7,
        discardPile: [],
        deckComposition: {},
      }),
    )
  })

  await page.goto('/game')

  // The hand renders on the Cards tab. If rehydration never ran, the store is
  // empty and this card is nowhere on the page.
  await page.getByTestId('bottom-nav').getByRole('button', { name: 'Cards' }).click()
  await expect(page.getByTestId('card-hand-container')).toContainText(/time bonus/i, {
    timeout: 15_000,
  })
})
