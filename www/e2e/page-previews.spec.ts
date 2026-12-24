import { expect, test, type Page } from '@playwright/test'

async function anchorDistance(page: Page, id: string): Promise<number> {
  return page.locator(`[id="${id}"]`).evaluate(el => {
    const margin = parseFloat(getComputedStyle(el).scrollMarginTop) || 0
    const target = el.getBoundingClientRect().top + scrollY - margin
    const maximum = Math.max(0, document.documentElement.scrollHeight - innerHeight)
    return Math.round(scrollY - Math.max(0, Math.min(target, maximum)))
  })
}

test('section links preserve chart filters and reader scrolling updates the shared URL', async ({ page }) => {
  await page.goto('/?r=jh&s=b&p=states')
  await expect(page.locator('#states')).toBeVisible({ timeout: 30000 })
  await expect.poll(() => page.evaluate(() => new URLSearchParams(location.search).get('p'))).toBe('states')
  expect(await page.evaluate(() => ({ region: new URLSearchParams(location.search).get('r'), stack: new URLSearchParams(location.search).get('s') }))).toEqual({ region: 'jh', stack: 'b' })
  await expect(page.locator('[data-smg] .uplot')).toHaveCount(1, { timeout: 30000 })
  await page.mouse.move(1100, 300)
  await page.mouse.wheel(0, -10000)
  await expect.poll(() => page.evaluate(() => ({ section: new URLSearchParams(location.search).get('p'), y: scrollY }))).toEqual({ section: null, y: 0 })
  expect(await page.evaluate(() => ({ region: new URLSearchParams(location.search).get('r'), stack: new URLSearchParams(location.search).get('s') }))).toEqual({ region: 'jh', stack: 'b' })
})

test('Pipeline and health sections restore from server-visible links', async ({ page }) => {
  for (const path of ['/pipeline?p=source-data&dm&__og=1', '/health?p=feed&dm&__og=1']) {
    await page.goto(path)
    const section = new URL(page.url()).searchParams.get('p')!
    await page.waitForFunction(() => document.documentElement.dataset.ogReady === 'true', undefined, { timeout: 30000 })
    await expect.poll(() => page.locator(`[id="${section}"]`).evaluate(el => Math.round(el.getBoundingClientRect().top))).toBe(0)
    expect(await page.evaluate(() => ({ section: new URLSearchParams(location.search).get('p'), dm: new URLSearchParams(location.search).has('dm') }))).toEqual({ section, dm: true })
  }
  await page.goto('/pipeline?dm#serving')
  await expect.poll(() => page.evaluate(() => ({ section: new URLSearchParams(location.search).get('p'), hash: location.hash }))).toEqual({ section: 'serving', hash: '' })
  await expect(page.getByRole('link', { name: 'Source Data', exact: true })).toHaveAttribute('href', '/pipeline?p=source-data&dm')
})

test('links from before the section param was renamed `p` still land on their section', async ({ page }) => {
  await page.goto('/pipeline?section=serving&dm&__og=1')
  await page.waitForFunction(() => document.documentElement.dataset.ogReady === 'true', undefined, { timeout: 30000 })
  expect(await page.evaluate(() => location.search)).toBe('?p=serving&dm&__og=1')
  await expect.poll(() => anchorDistance(page, 'serving')).toBe(0)
})

test('feed metrics share section, range and width without clearing other params', async ({ page }) => {
  await page.goto('/health/feed?p=intervals&from=2026-10-18&to=2026-10-19&wide&dm&__og=1')
  await page.waitForFunction(() => document.documentElement.dataset.ogReady === 'true')
  await expect.poll(() => anchorDistance(page, 'intervals')).toBe(0)
  await page.getByRole('button', { name: '▣ wide', exact: true }).click()
  expect(await page.evaluate(() => Object.fromEntries(new URLSearchParams(location.search)))).toEqual({ p: 'intervals', from: '2026-10-18', to: '2026-10-19', dm: '', __og: '1' })
  await page.getByRole('button', { name: '7d', exact: true }).click()
  expect(await page.evaluate(() => Object.fromEntries(new URLSearchParams(location.search)))).toEqual({ p: 'intervals', dm: '', __og: '1', span: '7d' })
  await page.reload()
  await page.waitForFunction(() => document.documentElement.dataset.ogReady === 'true')
  await expect.poll(() => anchorDistance(page, 'intervals')).toBe(0)
})

test('station trip section survives canonical redirects and preserves chart filters', async ({ page }) => {
  test.setTimeout(60000)
  await page.goto('/s/JC014?r=2h&p=trips&ts=b&dm&__og=1')
  await page.waitForFunction(() => document.documentElement.dataset.ogReady === 'true', undefined, { timeout: 45000 })
  await expect(page.locator('#trips .pltly-svg-plot')).toHaveCount(1)
  await expect.poll(() => page.locator('#trips').evaluate(el => Math.round(el.getBoundingClientRect().top))).toBe(0)
  expect(await page.evaluate(() => ({ section: new URLSearchParams(location.search).get('p'), stack: new URLSearchParams(location.search).get('ts'), range: new URLSearchParams(location.search).get('r') }))).toEqual({ section: 'trips', stack: 'b', range: '2h' })
})

test('capture readiness waits for the real chart and legacy heading links become server-visible params', async ({ page }) => {
  await page.goto('/?r=jh&s=b#states')
  await expect(page.locator('#states')).toBeVisible({ timeout: 30000 })
  await expect.poll(() => page.evaluate(() => ({ section: new URLSearchParams(location.search).get('p'), hash: location.hash }))).toEqual({ section: 'states', hash: '' })
  await page.goto('/?r=jh&s=b&__og=1&screenshot')
  await page.waitForFunction(() => document.documentElement.dataset.ogReady === 'true')
  await expect(page.locator('.pltly-svg-plot .pltly-legend-item text')).toHaveText([
    'Unknown', 'Unknown (12mo)', 'Classic', 'Classic (12mo)', 'Electric', 'Electric (12mo)',
  ])
  await expect(page.getByText('Bike Type', { exact: true })).toHaveCount(0)
})

test('a homepage capture loads only what is inside its frame', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 630 })
  const offFrame: string[] = []
  page.on('request', request => { if (request.url().includes('/api/avail-v3')) offFrame.push(new URL(request.url()).pathname) })
  await page.goto('/?__og=1&screenshot')
  await page.waitForFunction(() => document.documentElement.dataset.ogReady === 'true', undefined, { timeout: 30000 })
  expect({ offFrame, map: await page.locator('.maplibregl-canvas').count(), states: await page.locator('[data-smg]').count() }).toEqual({ offFrame: [], map: 0, states: 0 })
})

test('embedded map links and reload preserve selection, camera, and Home filters', async ({ page }) => {
  await page.goto('/?r=jh&s=b&p=map&mapSel=JC014,JC009&mapLl=40.724-74.04+14.00&dm&__og=1')
  await page.waitForFunction(() => document.documentElement.dataset.ogReady === 'true')
  await expect(page.getByTestId('source-info').getByText('2 selected sources', { exact: true })).toHaveCount(1)
  const compare = page.getByRole('link', { name: 'Compare on the stations page →' })
  const fullscreen = page.getByRole('link', { name: 'Full screen version →' })
  const manifest = await (await page.request.get('/assets/station-urls.json')).json()
  const before = await fullscreen.getAttribute('href')
  expect(before).toBe(`/stations?sel=JC014,JC009&ll=40.724-74.040+14.00&m=${manifest.latestMonth.slice(2)}`)
  await expect(compare).toHaveAttribute('href', before!)
  const canvas = page.locator('.maplibregl-canvas').first()
  const box = await canvas.boundingBox()
  if (!box) throw new Error('Embedded map canvas did not render')
  const x = box.x + box.width * 0.5
  const y = Math.min(box.y + 300, 550)
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 100, y + 20, { steps: 12 })
  await page.mouse.up()
  await expect.poll(() => fullscreen.getAttribute('href')).not.toBe(before)
  const moved = await fullscreen.getAttribute('href')
  await expect(compare).toHaveAttribute('href', moved!)
  const state = await page.evaluate(() => Object.fromEntries(new URLSearchParams(location.search)))
  expect({ region: state.r, stack: state.s, section: state.p, selection: state.mapSel }).toEqual({ region: 'jh', stack: 'b', section: 'map', selection: 'JC014,JC009' })
  await page.reload()
  await page.waitForFunction(() => document.documentElement.dataset.ogReady === 'true')
  await expect(fullscreen).toHaveAttribute('href', moved!)
  await expect(page.getByTestId('source-info').getByText('2 selected sources', { exact: true })).toHaveCount(1)
})
