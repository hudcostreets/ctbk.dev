import { test, expect, type Page } from '@playwright/test'

/**
 * `/changes`: stations opened / closed / moved / renumbered / reopened / renamed, by month, with a map. The
 * asset is mocked with a fixed fixture, so the monthly `station-changes.json` refresh can't move the expectations.
 */

const at = (lat: number, lng: number) => ({ lat, lng })
const FIXTURE = {
  first: '2026-04-06',
  through: '2026-12-21',
  events: [
    { date: '2026-12-19', kind: 'opened', id: '5769.08', name: 'Ave C Loop & Ave C', ...at(40.73114, -73.97425), docks: 52 },
    { date: '2026-12-17', kind: 'closed', id: '3460.01', name: '2 Ave & 36 St', ...at(40.74555, -73.97528), docks: 31 },
    {
      date: '2026-12-15', kind: 'moved', id: '6322.05', name: 'E 32 St & 5 Ave', ...at(40.74713, -73.98551), docks: 60,
      from: { id: '6322.01', name: 'E 33 St & 5 Ave', ...at(40.74766, -73.98491), docks: 30, closed: '2026-12-15' }, m: 67,
    },
    {
      date: '2026-11-28', kind: 'renumbered', id: '3593.11', name: 'Flatbush Ave & Lincoln Rd', ...at(40.66147, -73.96160), docks: 23,
      from: { id: '3593.1', name: 'Flatbush Ave & Lincoln Rd', ...at(40.66147, -73.96160), docks: 23, closed: '2026-11-28' }, m: 0,
    },
    { date: '2026-11-12', kind: 'reopened', id: '6441.12', name: 'W 36 St & Broadway', ...at(40.75020, -73.98769), docks: 60, closed: '2026-08-11' },
    { date: '2026-10-22', kind: 'renamed', id: '6912.01', name: '7 Ave & Central Park S', ...at(40.76659, -73.97938), docks: 47, from: { name: '7 Ave & Central Park South' } },
  ],
}

const ROWS = {
  opened: ['Dec 19', 'Opened', 'Ave C Loop & Ave C 5769.08', '52 docks'],
  closed: ['Dec 17', 'Closed', '2 Ave & 36 St 3460.01', ''],
  moved: ['Dec 15', 'Moved · 67 m', 'E 33 St & 5 Ave 6322.01 → E 32 St & 5 Ave 6322.05', '60 docks'],
  renumbered: ['Nov 28', 'Renumbered · 0 m', 'Flatbush Ave & Lincoln Rd 3593.1 → Flatbush Ave & Lincoln Rd 3593.11', '23 docks'],
  reopened: ['Nov 12', 'Reopened', 'W 36 St & Broadway 6441.12 (closed Aug 11)', '60 docks'],
  renamed: ['Oct 22', 'Renamed', '7 Ave & Central Park South → 7 Ave & Central Park S 6912.01', ''],
}

async function open(page: Page, path: string) {
  await page.route('**/assets/station-changes.json', route => route.fulfill({ json: FIXTURE }))
  await page.goto(path)
  await expect(page.locator('li[id^="ev-"]').first()).toBeVisible()
}

const rows = (page: Page) => page.locator('li[id^="ev-"]').evaluateAll(lis => lis.map(li => [...li.children].map(c => c.textContent!.trim())))
const months = (page: Page) => page.locator('main section h2').allTextContents()
/** Leaflet draws each event's marker, plus a hollow marker and a line for a move's old station. */
const marks = (page: Page) => page.locator('.leaflet-overlay-pane path')

test('lists changes by month, with station links and a map', async ({ page }) => {
  await open(page, '/changes')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Station changes')
  await expect(page.locator('header p')).toHaveText(
    "Citi Bike stations that opened, closed, moved or were renamed, from daily snapshots of the system's station feed since Apr 6, 2026, through Dec 21, 2026. Updated monthly.",
  )
  await expect(page.getByRole('group', { name: 'Kinds of change' }).getByRole('button')).toHaveText([
    'Moved 1', 'Renumbered 1', 'Opened 1', 'Reopened 1', 'Closed 1', 'Renamed 1',
  ])
  expect(await months(page)).toEqual(['December 2026 3', 'November 2026 2', 'October 2026 1'])
  expect(await rows(page)).toEqual(Object.values(ROWS))
  const moved = page.locator('li[id="ev-moved:6322.05:2026-12-15"] a')
  expect(await moved.evaluateAll(as => as.map(a => a.getAttribute('href')))).toEqual(['/s/6322.01', '/s/6322.05'])
  await expect(marks(page)).toHaveCount(6 + 2 * 2)
})

test('the kind filter lives in `?k=`', async ({ page }) => {
  await open(page, '/changes')
  await page.getByRole('button', { name: 'Moved 1' }).click()
  await expect(page).toHaveURL(/\/changes\?k=m$/)
  expect(await rows(page)).toEqual([ROWS.moved])
  await expect(marks(page)).toHaveCount(3)

  await page.getByRole('button', { name: 'Closed 1' }).click()
  await expect(page).toHaveURL(/\/changes\?k=mc$/)
  expect(await rows(page)).toEqual([ROWS.closed, ROWS.moved])
  expect(await months(page)).toEqual(['December 2026 2'])

  await page.getByRole('button', { name: 'Show all' }).click()
  await expect(page).toHaveURL(/\/changes$/)
  expect(await rows(page)).toEqual(Object.values(ROWS))
})

test('a month anchor (the Slack notice links one) scrolls into view once the data loads', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 320 })
  await open(page, '/changes#2026-11')
  await expect(page.locator('#h-2026-11')).toBeInViewport()
  await expect(page.locator('#h-2026-12')).not.toBeInViewport()
})

/** The first marker's box relative to the map, so page scrolling doesn't move it; zooming does. */
const markerInMap = (page: Page) => page.evaluate(() => {
  const map = document.querySelector('.leaflet-container')!.getBoundingClientRect()
  const m = document.querySelector('.leaflet-overlay-pane path')!.getBoundingClientRect()
  return [m.x - map.x, m.y - map.y, m.width, m.height].map(Math.round)
})

/** `markerInMap` once the map has stopped moving (it fits its view to the markers after they load). */
async function settledMarker(page: Page) {
  let prev = await markerInMap(page)
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(250)
    const cur = await markerInMap(page)
    if (cur.join() === prev.join()) return cur
    prev = cur
  }
  throw new Error(`map never settled: ${prev}`)
}

async function wheelOverMap(page: Page) {
  const b = (await page.locator('.leaflet-container').boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.wheel(0, -400)
}

test('mouse-wheel zoom is on in the side-by-side layout', async ({ page }) => {
  await open(page, '/changes')
  const before = await settledMarker(page)
  await wheelOverMap(page)
  await expect.poll(() => markerInMap(page)).not.toEqual(before)
})

test('in the stacked layout, mouse-wheel zoom waits for a click on the map', async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 900 })
  await open(page, '/changes')
  const before = await settledMarker(page)
  await wheelOverMap(page)
  expect(await settledMarker(page)).toEqual(before)

  const b = (await page.locator('.leaflet-container').boundingBox())!
  await page.mouse.click(b.x + 30, b.y + b.height - 30)  // bottom-left: clear of the zoom buttons and attribution
  await wheelOverMap(page)
  await expect.poll(() => markerInMap(page)).not.toEqual(before)
})
