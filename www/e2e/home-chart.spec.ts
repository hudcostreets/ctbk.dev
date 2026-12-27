import { test, expect, Page } from '@playwright/test'

/**
 * Home chart update behavior — guards against the two regressions fixed in
 * b90933d5 (yaxis.uirevision) and 021a93a3 (Home plotKey remount):
 *
 *   1. Toggling a region checkbox (data-only change, same trace shape)
 *      must rescale the y-axis.
 *   2. Clicking an Examples link (trace-shape change via React Router nav)
 *      must update the legend AND the y-axis to reflect the new state.
 *
 * Both bugs presented as "URL/controls update but chart visualization stays
 * stale" — so the assertions read directly from the chart's rendered SVG
 * (legend text, y-tick labels) rather than from React state.
 */

const ready = async (page: Page) => {
  await page.goto('/')
  await page.waitForSelector('svg.pltly-svg')
  // Wait one paint after data loads so the chart has computed its first autorange.
  await page.waitForFunction(() => {
    const ticks = document.querySelectorAll('.pltly-svg-plot g.pltly-yaxis .pltly-axis-labels text')
    return ticks.length > 1
  })
}

const yTicks = (page: Page) =>
  page.locator('.pltly-svg-plot g.pltly-yaxis .pltly-axis-labels text').allTextContents()

const legendItems = (page: Page) =>
  page.locator('.pltly-svg-plot .pltly-legend-item text').allTextContents()

/** The Examples links moved into a hover tooltip (Home.tsx `Tip`, interactive
 *  so the pointer can travel into it). Reveal it, then click the named link. */
const clickExample = async (page: Page, name: string | RegExp) => {
  await page.getByText(/Examples/).first().hover()
  const link = page.getByRole('link', { name }).first()
  await link.waitFor({ state: 'visible' })
  await link.click()
}

/** Convert a y-tick label like "5M" / "120k" / "0" to a number. */
const parseTick = (s: string): number => {
  const m = s.match(/^([\d.]+)([Mk%]?)$/)
  if (!m) return NaN
  const n = parseFloat(m[1])
  if (m[2] === 'M') return n * 1e6
  if (m[2] === 'k') return n * 1e3
  return n
}

const yMax = async (page: Page): Promise<number> => {
  const ticks = await yTicks(page)
  const numeric = ticks.map(parseTick).filter((n) => !isNaN(n))
  return Math.max(...numeric)
}

test.describe('Home chart updates', () => {
  test('Region toggle (NYC off) rescales y-axis down', async ({ page }) => {
    await ready(page)

    // Default: all regions, y-axis ~5M (system-wide rides).
    const yMaxAll = await yMax(page)
    expect(yMaxAll).toBeGreaterThan(2_000_000)

    // Toggle NYC off → only JC + HOB → y-axis should drop ~50× (to ~120k).
    await page.getByRole('checkbox', { name: 'NYC' }).click()
    await expect.poll(async () => yMax(page), { timeout: 5000 }).toBeLessThan(
      yMaxAll / 5,
    )
  })

  test('Region toggle (NYC back on) rescales y-axis up', async ({ page }) => {
    // Start with JC + HOB only.
    await page.goto('/?r=jh')
    await page.waitForSelector('svg.pltly-svg')
    await page.waitForFunction(() => {
      return document.querySelectorAll('.pltly-svg-plot g.pltly-yaxis .pltly-axis-labels text').length > 1
    })

    const yMaxJH = await yMax(page)
    expect(yMaxJH).toBeLessThan(500_000)

    await page.getByRole('checkbox', { name: 'NYC' }).click()
    await expect.poll(async () => yMax(page), { timeout: 5000 }).toBeGreaterThan(
      yMaxJH * 5,
    )
  })

  test('Examples link "Classic / E-bike ride minutes" updates legend + y-axis', async ({ page }) => {
    await ready(page)

    // Default: single "Rides" trace + "12mo avg" line.
    expect(await legendItems(page)).toEqual(['Rides', '12mo avg'])
    const yMaxDefault = await yMax(page)
    expect(yMaxDefault).toBeLessThan(10_000_000) // Rides scale, not Minutes scale

    // Click Examples link: stack by Bike Type, Minutes, dates from 2020-02.
    await clickExample(page, 'Classic / E-bike ride minutes')

    // Legend reflects new trace identities — Classic + Electric stacked, plus 12mo lines.
    await expect.poll(async () => legendItems(page), { timeout: 5000 }).toEqual(
      expect.arrayContaining(['Classic', 'Electric']),
    )
    // Y-axis recomputes for Minutes scale (10× higher than Rides).
    await expect.poll(async () => yMax(page), { timeout: 5000 }).toBeGreaterThan(20_000_000)
  })

  test('Examples link "Member vs. customer %" switches to percent y-axis', async ({ page }) => {
    await ready(page)

    await clickExample(page, "Member vs. customer %'s")

    // Legend reflects new traces.
    await expect.poll(async () => legendItems(page), { timeout: 5000 }).toEqual(
      expect.arrayContaining(['Member', 'Customer']),
    )

    // Y-ticks are percentages.
    await expect.poll(async () => yTicks(page), { timeout: 5000 }).toEqual(
      expect.arrayContaining(['0%']),
    )
  })

  test('Returning to default view from a custom link resets the chart', async ({ page }) => {
    await page.goto('/?y=m&s=b&rt=ce&d=2002-')
    await page.waitForSelector('svg.pltly-svg')
    await expect
      .poll(async () => legendItems(page), { timeout: 5000 })
      .toEqual(expect.arrayContaining(['Classic', 'Electric']))

    await clickExample(page, 'Default view')

    await expect.poll(async () => legendItems(page), { timeout: 5000 }).toEqual(
      ['Rides', '12mo avg'],
    )
  })
})

test.describe('Home controls', () => {
  test('Stack by is one tab stop, and ArrowDown picks the next option', async ({ page }) => {
    await ready(page)
    const stackBy = page.getByRole('group', { name: 'Stack by' })
    // Tab from the Region checklist's last box lands on the checked radio, and the next Tab leaves the group
    await page.getByRole('checkbox', { name: 'NYC' }).focus()
    await page.keyboard.press('Tab')
    await expect(stackBy.getByRole('radio', { name: 'None' })).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(stackBy.getByRole('radio', { name: 'Region' })).toBeChecked()
    await expect(page).toHaveURL(/[?&]s=r\b/)
    await expect.poll(async () => legendItems(page), { timeout: 5000 }).toEqual(
      ['NYC', 'NYC (12mo)', 'HOB', 'HOB (12mo)', 'JC', 'JC (12mo)'],
    )
    await page.keyboard.press('Tab')
    await expect(page.getByRole('checkbox', { name: '12mo avg' })).toBeFocused()
  })
})

/** Automated captures (page previews, `scrns` `?screenshot` images) frame the
 *  chart at 1200×630: no corner widget, and title + subtitle + plot + legend
 *  fit the frame. Interactive views keep the widget and the image menu. */
test.describe('Home chart captures', () => {
  test.use({ viewport: { width: 1200, height: 630 } })

  const CAPTURES = [
    '/?s=g&g=mf&d=1406-2102&pct&c&screenshot',
    '/?s=g&g=mf&d=1406-2102&pct&c&__og=1',
  ]
  for (const url of CAPTURES) {
    test(`${url}: no corner widget or image menu; legend inside the frame`, async ({ page }) => {
      await page.goto(url)
      await page.waitForFunction(() => document.querySelectorAll('.pltly-svg-plot .pltly-legend-item text').length > 0)
      await expect(page.locator('.kbd-speed-dial')).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Download or share this chart' })).toHaveCount(0)
      const bottom = await page.locator('.pltly-svg-plot').evaluate(el => Math.round(el.getBoundingClientRect().bottom))
      expect(bottom).toBeLessThanOrEqual(630)
    })
  }

  test('interactive view keeps the corner widget, image menu in the title row', async ({ page }) => {
    await page.goto('/?s=g&g=mf&d=1406-2102&pct&c')
    await page.waitForFunction(() => document.querySelectorAll('.pltly-svg-plot .pltly-legend-item text').length > 0)
    await expect(page.locator('.kbd-speed-dial')).toHaveCount(1)
    const trigger = page.getByRole('button', { name: 'Download or share this chart' })
    const [h1, btn] = await Promise.all([page.locator('h1').boundingBox(), trigger.boundingBox()])
    // Level with the title, at the plot's right edge.
    expect(btn!.y).toBeLessThan(h1!.y + h1!.height)
    const plotRight = await page.locator('.pltly-svg-plot').evaluate(el => Math.round(el.getBoundingClientRect().right))
    expect(Math.round(btn!.x + btn!.width)).toBe(plotRight)
  })
})
