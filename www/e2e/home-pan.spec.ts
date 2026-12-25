import { test, expect, Page } from '@playwright/test'

/**
 * Panning the Home chart: its x range is controlled (pltly `xRange` / `onXRangeChange`). A pan asks for a range,
 * Home turns it into a date range that keeps the duration and ends on a month boundary inside the data, and the axis
 * shows that. A pan that leaves the date range as it was (a pan of "All", one past the latest month when the range
 * ends there already, a double-click) puts the axis back where it was.
 *
 * Assertions read the rendered x-axis labels, and compare a panned chart's with a fresh load of the URL it wrote.
 */

const xTicksSel = '.pltly-svg-plot g.pltly-xaxis .pltly-axis-labels text'

const load = async (page: Page, path: string) => {
  await page.goto(path)
  await page.waitForSelector('svg.pltly-svg')
  await page.waitForFunction((sel) => document.querySelectorAll(sel).length > 1, xTicksSel)
}

const xTicks = (page: Page) => page.locator(xTicksSel).allTextContents()

const d = (page: Page) => new URL(page.url()).searchParams.get('d')

/** Drag across the middle of the plot by `frac` of its width: positive toward earlier months (the content moves
 *  right), negative toward later ones. */
const pan = async (page: Page, frac: number) => {
  const box = await page.locator('.pltly-svg-plot svg.pltly-svg').first().boundingBox()
  if (!box) throw new Error('no plot')
  const y = box.y + box.height / 2
  const x0 = box.x + box.width * (frac > 0 ? 0.25 : 0.75)
  await page.mouse.move(x0, y)
  await page.mouse.down()
  await page.mouse.move(x0 + box.width * frac, y, { steps: 10 })
  await page.mouse.up()
}

test.describe('Home chart pan', () => {
  test('a pan toward earlier months moves the date range, and the axis shows it', async ({ page }) => {
    await load(page, '/?d=2y')
    const before = await xTicks(page)

    await pan(page, 0.5)
    await expect.poll(() => d(page)).toMatch(/^\d{4}-2y$/)
    const panned = d(page)!
    await expect.poll(() => xTicks(page)).not.toEqual(before)
    const after = await xTicks(page)

    await load(page, `/?d=${panned}`)
    expect(await xTicks(page)).toEqual(after)
  })

  test('a pan past the latest month clamps there, and another leaves the range as it was', async ({ page }) => {
    await load(page, '/?d=2y')
    const latest = await xTicks(page)

    await pan(page, -0.5)
    await expect.poll(() => d(page)).toMatch(/^\d{4}-2y$/)
    const clamped = d(page)
    await expect.poll(() => xTicks(page)).toEqual(latest)

    await pan(page, -0.5)
    await expect.poll(() => xTicks(page)).toEqual(latest)
    expect(d(page)).toBe(clamped)
  })

  test('"All": a pan leaves the range as it was', async ({ page }) => {
    await load(page, '/')
    const all = await xTicks(page)

    await pan(page, 0.3)
    await expect.poll(() => xTicks(page)).toEqual(all)
    expect(d(page)).toBeNull()
  })

  test('a double-click leaves the range as it was', async ({ page }) => {
    await load(page, '/?d=2y')
    await pan(page, 0.5)
    await expect.poll(() => d(page)).toMatch(/^\d{4}-2y$/)
    const panned = d(page)
    const ticks = await xTicks(page)

    const box = (await page.locator('.pltly-svg-plot svg.pltly-svg').first().boundingBox())!
    await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2)
    await expect.poll(() => xTicks(page)).toEqual(ticks)
    expect(d(page)).toBe(panned)
  })
})
