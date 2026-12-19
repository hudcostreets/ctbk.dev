import { expect, test } from '@playwright/test'

// Cloudflare Browser Rendering (the `/og.jpg` renderer) has no WebGL, so a
// capture can't wait on a GL map. Same viewport as `PREVIEW_WIDTH` × `PREVIEW_HEIGHT`.
test.use({
  launchOptions: { args: ['--disable-webgl', '--disable-webgl2', '--disable-3d-apis'] },
  viewport: { width: 1200, height: 630 },
})

test('homepage capture becomes ready without WebGL', async ({ page }) => {
  await page.goto('/?__og=1&screenshot')
  await page.waitForFunction(() => document.documentElement.dataset.ogReady === 'true', undefined, { timeout: 20000 })
  expect(await page.evaluate(() => [...document.querySelectorAll('[data-og-page-ready]')].map(el => el.getAttribute('data-og-page-ready')))).toEqual(['true', 'true'])
})
