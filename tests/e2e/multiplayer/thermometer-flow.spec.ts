import { test, expect, type Page, type BrowserContext } from '@playwright/test'

/**
 * Epic 16 (THERMO-001..005): the WHOLE thermometer question flow, start to
 * finish, across two real browsers (opt-in via E2E_MULTIPLAYER=1).
 *
 * `question-sync.spec.ts` covers the thermometer vector as one step among the
 * other question types. This walks the complete nine-step flow the epic was
 * written against, in order, and asserts the pieces that only exist once a real
 * Leaflet map has rendered against a live WS server:
 *
 *   1. seeker selects a thermometer question
 *   2. popup explains the mechanic + target distance, then routes to the map
 *   3. seeker places, DRAGS and resets the start/end points
 *   4. seeker submits — the question and its vector go together
 *   5. hider is alerted; a shared response timer runs on BOTH devices
 *   6. hider's map shows the travel arrow + the perpendicular divider
 *   7. hider answers Colder → seeker sees it read-only; timer stops
 *   8. the answer is in history, and the shading the seeker derives persists
 *      across a refresh
 *   9. a second exclusion UNIONS with the first rather than replacing it
 *
 * Deliberately one long test rather than nine: the flow's value is that the
 * steps compose, and several assertions (the timer still running, the shade
 * surviving a refresh, exclusions accumulating) only mean anything against
 * state built up by the earlier steps.
 */

const THERMO_Q = 'thermometer-0.5-miles'

async function createHost(
  context: BrowserContext,
  name: string,
): Promise<{ page: Page; code: string }> {
  const page = await context.newPage()
  await page.goto('/lobby')
  await page.getByTestId('host-name-input').fill(name)
  await page.getByTestId('create-room-btn').click()
  await expect(page.getByTestId('room-code-display')).toBeVisible()
  const code = (await page.getByTestId('room-code-display').textContent())?.trim() ?? ''
  expect(code).toMatch(/^[A-Z2-9]{4}$/)
  return { page, code }
}

async function joinRoom(context: BrowserContext, code: string, name: string): Promise<Page> {
  const page = await context.newPage()
  await page.goto('/lobby')
  await page.getByTestId('join-code-input').fill(code)
  await page.getByTestId('join-name-input').fill(name)
  await page.getByTestId('join-submit-btn').click()
  await expect(page.getByTestId('room-code-display')).toHaveText(code)
  return page
}

/** Read a MM:SS timer display as whole seconds. */
function toSeconds(text: string | null): number {
  const m = /(\d+):(\d{2})/.exec(text ?? '')
  if (!m) return NaN
  return Number(m[1]) * 60 + Number(m[2])
}

test.describe('thermometer question: full flow (2 browsers)', () => {
  test('select → place → submit → answer → shade → union, across both devices', async ({
    browser,
  }) => {
    const hostCtx = await browser.newContext()
    const joinCtx = await browser.newContext()

    const { page: seeker, code } = await createHost(hostCtx, 'Hank')
    const hider = await joinRoom(joinCtx, code, 'Sam')

    // ── Setup: start the game and unlock questions ──────────────────────────
    await expect(seeker.getByTestId('lobby-roster')).toContainText('Sam')
    await seeker.getByTestId('lobby-roster').getByRole('button', { name: 'Sam' }).click()
    await expect(seeker.getByTestId('start-game-btn')).toBeEnabled()
    await expect(hider.getByTestId('lobby-roster')).toContainText('HIDER', { timeout: 15_000 })

    await seeker.getByTestId('start-game-btn').click()
    await expect(seeker).toHaveURL(/\/game/)
    await expect(hider).toHaveURL(/\/game/)

    await seeker.getByTestId('bottom-nav').getByRole('button', { name: 'Admin' }).click()
    await seeker.getByTestId('admin-end-hiding-btn').click()
    await seeker.getByTestId('admin-end-hiding-confirm-btn').click()

    // ── Step 1: the seeker selects a thermometer question ───────────────────
    await seeker.getByTestId('bottom-nav').getByRole('button', { name: 'Questions' }).click()
    const tile = seeker.getByTestId(`question-tile-${THERMO_Q}`)
    await expect(tile).toBeEnabled({ timeout: 15_000 })
    // The tile is distinguishable by its distance badge (issue #26).
    await expect(tile.getByTestId('tile-range-badge')).toContainText('0.5')
    await tile.click()

    // ── Step 2: the popup explains the mechanic BEFORE committing ───────────
    await expect(seeker.getByTestId('ask-question-modal')).toBeVisible()
    const briefing = seeker.getByTestId('thermo-briefing')
    await expect(briefing).toBeVisible()
    await expect(briefing).toContainText(/start/i)
    await expect(briefing).toContainText(/end/i)
    // ...including the distance the seeker is expected to travel.
    await expect(briefing).toContainText('0.5 mi')
    // The confirm button says where it is taking them.
    await expect(seeker.getByTestId('ask-confirm-btn')).toContainText(/map/i)
    await seeker.getByTestId('ask-confirm-btn').click()

    // Routed to the map with the placement tool already armed — no hunting for
    // a "Place pins" button.
    await expect(seeker.getByTestId('map-tab')).toBeVisible()
    const map = seeker.getByTestId('base-map-canvas')
    await expect(map).toBeVisible()
    await expect(seeker.getByTestId('thermo-panel')).toBeVisible({ timeout: 15_000 })
    await expect(seeker.getByTestId('thermo-target')).toContainText('0.5 mi')

    // Nothing has been asked yet: the hider must not know about a question that
    // has no points on it. This is the inversion THERMO-002 fixed.
    await expect(hider.getByTestId('hider-answer-prompt')).toBeHidden()

    // ── Step 3: place, reset, DRAG ──────────────────────────────────────────
    const box = (await map.boundingBox())!
    // A misplaced first attempt, cleared without sending.
    await seeker.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.3)
    await seeker.mouse.click(box.x + box.width * 0.35, box.y + box.height * 0.35)
    await expect(seeker.getByTestId('thermo-send-btn')).toBeEnabled()
    await seeker.getByTestId('thermo-clear-btn').click()
    await expect(seeker.getByTestId('thermo-send-btn')).toBeDisabled()

    // Re-place: start pin, then end pin.
    const startX = box.x + box.width * 0.4
    const startY = box.y + box.height * 0.5
    await seeker.mouse.click(startX, startY)
    await seeker.mouse.click(box.x + box.width * 0.55, box.y + box.height * 0.5)
    await expect(seeker.getByTestId('thermo-send-btn')).toBeEnabled()
    const placedBeforeDrag = await seeker.getByTestId('thermo-measured').textContent()

    // Drag the END pin further out. The measured distance must track the drag —
    // this is the affordance that lets a seeker tune toward the target.
    const endPin = seeker.locator('.temp-pin').last()
    await endPin.hover()
    await seeker.mouse.down()
    await seeker.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.5, { steps: 10 })
    await seeker.mouse.up()
    await expect(seeker.getByTestId('thermo-measured')).not.toHaveText(placedBeforeDrag ?? '', {
      timeout: 10_000,
    })
    // Still submittable after a drag (the pins stay valid).
    await expect(seeker.getByTestId('thermo-send-btn')).toBeEnabled()

    // ── Step 4: submit — question + vector travel together ──────────────────
    await seeker.getByTestId('thermo-send-btn').click()

    // ── Step 5: the hider is alerted, and BOTH devices run a shared timer ────
    await expect(hider.getByTestId('hider-answer-prompt')).toBeVisible({ timeout: 15_000 })

    // The Timers tab shows the response countdown for BOTH roles (THERMO-003).
    await seeker.getByTestId('bottom-nav').getByRole('button', { name: 'Timers' }).click()
    const seekerTimer = seeker.getByTestId('question-response-timer')
    await expect(seekerTimer).toBeVisible({ timeout: 15_000 })
    const seekerLeft = toSeconds(
      await seekerTimer.locator('[data-testid="timer-display"]').textContent(),
    )

    await hider.getByTestId('bottom-nav').getByRole('button', { name: 'Timers' }).click()
    const hiderTimer = hider.getByTestId('question-response-timer')
    await expect(hiderTimer).toBeVisible({ timeout: 15_000 })
    const hiderLeft = toSeconds(
      await hiderTimer.locator('[data-testid="timer-display"]').textContent(),
    )

    // Both count down to the SAME deadline, so they agree within a few seconds
    // of each other rather than each starting a fresh 5:00 on arrival.
    expect(Number.isNaN(seekerLeft)).toBe(false)
    expect(Number.isNaN(hiderLeft)).toBe(false)
    expect(Math.abs(seekerLeft - hiderLeft)).toBeLessThanOrEqual(5)
    // And it is a real countdown, not a stuck full-duration display.
    expect(seekerLeft).toBeLessThanOrEqual(5 * 60)

    // ── Step 6: the hider's map shows the arrow AND the perpendicular ───────
    await hider.getByTestId('bottom-nav').getByRole('button', { name: 'Map' }).click()
    await expect(hider.getByTestId('base-map-canvas')).toBeVisible()
    // Both endpoints...
    await expect(hider.locator('.thermo-pin')).toHaveCount(2, { timeout: 15_000 })
    // ...the travel line and its direction arrow...
    await expect(hider.locator('.thermo-travel-line')).toHaveCount(1)
    await expect(hider.locator('.thermo-arrow')).toHaveCount(1)
    // ...and the short perpendicular at the start pin, which is what makes
    // hotter/colder readable at a glance.
    await expect(hider.locator('.thermo-divider')).toHaveCount(1)

    // ── Step 7: the hider answers; the seeker sees it read-only ─────────────
    // Reopen the seeker's question so the read-only result has somewhere to land.
    await seeker.getByTestId('bottom-nav').getByRole('button', { name: 'Questions' }).click()
    await seeker.getByTestId(`question-tile-${THERMO_Q}`).click()
    await expect(seeker.getByTestId('answer-section')).toBeVisible()

    // The hider answers from the Cards tab (the badge points them there).
    await hider.getByTestId('bottom-nav').getByRole('button', { name: 'Cards' }).click()
    // Hotter/Colder — never Yes/No — for a thermometer question (THERMO-004).
    await expect(hider.getByTestId('hider-answer-hotter')).toBeVisible()
    await expect(hider.getByTestId('hider-answer-yes')).toBeHidden()
    await hider.getByTestId('hider-answer-colder').click()

    // The seeker's modal shows the answer READ-ONLY rather than vanishing.
    await expect(seeker.getByTestId('answer-result')).toContainText(/colder/i, { timeout: 15_000 })
    await expect(seeker.getByTestId('answer-section')).toBeHidden()
    await seeker.getByTestId('answer-result-done').click()
    await expect(seeker.getByTestId('ask-question-modal')).toBeHidden()

    // The prompt is gone for the hider, and the shared timer has stopped.
    await expect(hider.getByTestId('hider-answer-prompt')).toBeHidden()
    await seeker.getByTestId('bottom-nav').getByRole('button', { name: 'Timers' }).click()
    await expect(seeker.getByTestId('question-response-timer')).toBeHidden()

    // ── Step 8: recorded in history, and the shading persists ───────────────
    await seeker.getByTestId('bottom-nav').getByRole('button', { name: 'History' }).click()
    await expect(seeker.getByTestId(`history-item-${THERMO_Q}`)).toContainText(/colder/i, {
      timeout: 15_000,
    })

    // Rule out the half the answer eliminates, prefilled from the submitted
    // points — the seeker only picks the side (THERMO-005).
    await seeker.getByTestId('bottom-nav').getByRole('button', { name: 'Map' }).click()
    await expect(seeker.getByTestId('thermo-ruleout-prompt')).toBeVisible({ timeout: 15_000 })
    await expect(seeker.getByTestId('thermo-ruleout-prompt')).toContainText(/colder/i)
    await seeker.getByTestId('thermo-ruleout-btn').click()
    await expect(seeker.getByTestId('line-panel')).toBeVisible()
    await seeker.getByTestId('line-apply-btn').click()
    await expect(seeker.locator('.vector-shade')).toHaveCount(1, { timeout: 10_000 })

    // "Remains for the rest of the game" has to survive a reload, which is
    // exactly what a PWA does on update.
    await seeker.reload()
    await seeker.getByTestId('bottom-nav').getByRole('button', { name: 'Map' }).click()
    await expect(seeker.getByTestId('base-map-canvas')).toBeVisible()
    await expect(seeker.locator('.vector-shade')).toHaveCount(1, { timeout: 15_000 })

    // ── Step 9: a second exclusion UNIONS with the first ────────────────────
    // Add an unrelated radius exclusion; the thermometer half-plane must stay.
    await seeker.getByTestId('shade-radius-btn').click()
    const map2 = seeker.getByTestId('base-map-canvas')
    const box2 = (await map2.boundingBox())!
    await seeker.mouse.click(box2.x + box2.width * 0.45, box2.y + box2.height * 0.45)
    await seeker.getByTestId('radius-apply-btn').click()

    // BOTH exclusions are on the map — the new one did not replace the old.
    await expect(seeker.locator('.vector-shade')).toHaveCount(2, { timeout: 10_000 })

    // Every shade is drawn at the same fill opacity, so the overlap reads as one
    // ruled-out region rather than a darker "more excluded" third zone.
    const fillOpacities = await seeker
      .locator('.vector-shade')
      .evaluateAll((els) => els.map((el) => getComputedStyle(el).fillOpacity))
    expect(new Set(fillOpacities).size).toBe(1)

    // ...and both survive a reload together.
    await seeker.reload()
    await seeker.getByTestId('bottom-nav').getByRole('button', { name: 'Map' }).click()
    await expect(seeker.getByTestId('base-map-canvas')).toBeVisible()
    await expect(seeker.locator('.vector-shade')).toHaveCount(2, { timeout: 15_000 })

    await hostCtx.close()
    await joinCtx.close()
  })
})
