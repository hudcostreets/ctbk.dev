import { test, expect } from '@playwright/test'

/**
 * Home shows "Loading…" until the rides data is in, and never swaps content it has shown back to "Loading…". The
 * rides query waits on the region covers (`stations-regional.json`); while it waits it's disabled, not loading, so
 * Home used to render the page without data, then "Loading…" once the query started. That collapse reset a reader's
 * scroll to the top (and flaked `map-embed`, which scrolls to the map early).
 */
test('Home goes from "Loading…" to the chart once, even when the region covers are slow', async ({ page }) => {
  await page.route('**/assets/stations-regional.json', async (route) => {
    await new Promise((r) => setTimeout(r, 2000))
    await route.continue()
  })
  // Every text the page's `<h1>` shows, from the first one rendered.
  await page.addInitScript(() => {
    const seen: string[] = ((window as unknown as { __h1s: string[] }).__h1s = [])
    const record = () => {
      const text = document.querySelector('h1')?.textContent ?? null
      if (text !== null && text !== seen[seen.length - 1]) seen.push(text)
    }
    new MutationObserver(record).observe(document, { subtree: true, childList: true, characterData: true })
  })
  await page.goto('/')
  await expect(page.locator('.pltly-svg-plot .pltly-bars rect').first()).toBeAttached({ timeout: 30_000 })
  await page.waitForTimeout(500)
  expect(await page.evaluate(() => (window as unknown as { __h1s: string[] }).__h1s)).toEqual([
    'Loading…',
    'Citi Bike Rides per Month',
  ])
})

test('Home shows the region covers\' error instead of "Loading…" forever', async ({ page }) => {
  await page.route('**/assets/stations-regional.json', (route) => route.fulfill({ status: 500, body: '' }))
  await page.goto('/')
  await expect(page.locator('h1')).toHaveText('Error: stations-regional: HTTP 500', { timeout: 15_000 })
})
