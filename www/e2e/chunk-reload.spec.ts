import { test, expect, Page } from '@playwright/test'

/**
 * A lazy route chunk that won't load (a deploy replaced it: a tab left open across the deploy, or a load inside the
 * seconds the deploy takes to reach every edge) reloads the page into the new build, at most once a minute
 * (`main.tsx`'s `vite:preloadError` listener). Vite fires that event only in builds, so this runs against
 * `vite preview` (`playwright.build.config.ts`).
 */

/** `/pipeline`'s lazy chunk (`pages/Pipeline.mdx`). */
const PIPELINE_CHUNK = /\/assets\/Pipeline-[\w-]+\.js$/

/** 404 the first `n` requests for `/pipeline`'s chunk, as a deploy that replaced it would; counts the 404s. */
async function failChunk(page: Page, n: number) {
  const failed = { count: 0 }
  await page.route(PIPELINE_CHUNK, route => {
    if (failed.count >= n) return route.continue()
    failed.count++
    return route.fulfill({ status: 404, body: 'not found' })
  })
  return failed
}

/**
 * The path of each document the page requests. (Not `load` events: the failed import reloads the page before the
 * first document's `load`.)
 */
function trackLoads(page: Page) {
  const loads: string[] = []
  page.on('request', req => {
    if (req.isNavigationRequest() && req.frame() === page.mainFrame()) loads.push(new URL(req.url()).pathname)
  })
  return loads
}

const heading = (page: Page) => page.locator('h1#overview')

test('a lazy chunk that fails once reloads the page, which then renders', async ({ page }) => {
  const failed = await failChunk(page, 1)
  const loads = trackLoads(page)
  await page.goto('/pipeline')
  await expect(heading(page)).toHaveText('Data Pipeline')
  await expect.poll(() => loads).toEqual(['/pipeline', '/pipeline'])
  expect(failed.count).toBe(1)
})

test('a lazy chunk that keeps failing reloads the page only once', async ({ page }) => {
  const failed = await failChunk(page, Infinity)
  const loads = trackLoads(page)
  // Not waiting for `load`: with no limit the page reloads forever, and `goto` would time out instead of the check
  // below naming the reloads.
  await page.goto('/pipeline', { waitUntil: 'commit' })
  await expect.poll(() => failed.count).toBeGreaterThanOrEqual(2)
  // A reload that isn't coming can only be checked by waiting for it.
  await page.waitForTimeout(2_000)
  expect({ failed: failed.count, loads }).toEqual({ failed: 2, loads: ['/pipeline', '/pipeline'] })
  await expect(heading(page)).toHaveCount(0)
})
