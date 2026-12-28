import { test, expect } from '@playwright/test'

test('movie preview steps, scrubs and exports the exact viewport and clip', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  let releaseMetadata!: () => void
  const metadataGate = new Promise<void>((done) => { releaseMetadata = done })
  await page.route('**/assets/station-urls.json', async (route) => {
    await metadataGate
    await route.continue()
  })
  await page.route('**/rides-anim/v1/index.json', async (route) => {
    const response = await route.fetch()
    const index = await response.json()
    Object.assign(index.months['202609'].days, {
      '20260929': { key: 'objects/fe8bcce30d8e60b25006b02971e87f1e.bin.gz', rides: 181246, carry: 366 },
      '20260930': { key: 'objects/0717962ea5bf133017428e97234dc55b.bin.gz', rides: 195899, carry: 640 },
    })
    index.months['202609'].stations = 'objects/71710c5cff1e8f32bf6830d28bb8f115.json'
    await route.fulfill({ response, json: index })
  })
  let submitted: unknown = null
  await page.route('**/__movies/capabilities', (route) => route.fulfill({ json: { available: true } }))
  await page.route('**/__movies/jobs', async (route) => {
    submitted = route.request().postDataJSON()
    await route.fulfill({ status: 202, json: { id: 'test-job', state: 'queued', frame: 0, frames: 900 } })
  })
  await page.route('**/__movies/jobs/test-job', (route) => route.fulfill({ json: { id: 'test-job', state: 'complete', frame: 900, frames: 900 } }))
  await page.goto('/movie?anim=1&b=1m&d=260929-260930&len=60&clip=260929T04-260930T04&ll=40.745-73.985+12.15&dm&cfps=30')
  const frame = page.frameLocator('iframe')
  await expect(page.getByRole('button', { name: 'Play movie preview', exact: true })).toBeEnabled({ timeout: 120000 })
  await expect(frame.getByTestId('ride-active')).toHaveText('81 rides in progress')
  const metadataResponse = page.waitForResponse('**/assets/station-urls.json')
  releaseMetadata()
  await metadataResponse
  expect(await page.locator('iframe').evaluate((element) => ({ width: (element as HTMLIFrameElement).contentWindow!.innerWidth, height: (element as HTMLIFrameElement).contentWindow!.innerHeight }))).toEqual({ width: 1080, height: 1350 })
  await page.getByRole('button', { name: 'Next movie frame', exact: true }).click()
  await expect(page.getByRole('slider', { name: 'Movie playhead' })).toHaveValue('1')
  await expect(frame.getByTestId('tl-clock')).toHaveText('Tue, Sep 29, 2026 · 04:01')
  await page.getByRole('slider', { name: 'Movie playhead' }).press('End')
  await expect(frame.getByTestId('tl-clock')).toHaveText('Wed, Sep 30, 2026 · 03:58')
  await expect(page.getByRole('slider', { name: 'Movie playhead' })).toHaveValue('899')
  await page.getByRole('slider', { name: 'Movie playhead' }).press('Home')
  await expect(frame.getByTestId('tl-clock')).toHaveText('Tue, Sep 29, 2026 · 04:00')
  await page.getByRole('button', { name: 'Play movie preview', exact: true }).click()
  await expect.poll(async () => Number(await page.getByRole('slider', { name: 'Movie playhead' }).inputValue())).toBeGreaterThan(5)
  await page.getByRole('button', { name: 'Pause movie preview', exact: true }).click()
  await frame.locator('canvas.maplibregl-canvas').press('Space')
  await expect(page.getByRole('button', { name: 'Pause movie preview', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Pause movie preview', exact: true }).click()
  await page.getByRole('button', { name: 'Export MP4', exact: true }).click()
  const { query } = submitted as { query: string }
  expect(Object.fromEntries(new URLSearchParams(query))).toEqual({ anim: '1', b: '1m', d: '260929-260930', clip: '260929T04-260930T04', ll: '40.745000-73.985000 12.150', cfps: '30', sp: '48', mlen: '30', mw: '1080', mh: '1350' })
  await expect(page.getByTestId('movie-export-status')).toHaveText('MP4 readyDownload MP4')
  const download = page.getByRole('link', { name: 'Download MP4', exact: true })
  // Named after the clip, or what's typed in File name
  await expect(page.getByRole('textbox', { name: 'Movie file name' })).toHaveAttribute('placeholder', 'ctbk-260929T04-260930T04')
  await expect(download).toHaveAttribute('href', '/__movies/jobs/test-job/file?download=1&name=ctbk-260929T04-260930T04')
  await page.getByRole('textbox', { name: 'Movie file name' }).fill('Rush hour.mp4')
  await expect(download).toHaveAttribute('href', '/__movies/jobs/test-job/file?download=1&name=Rush%20hour')
  await expect(download).toHaveAttribute('download', 'Rush hour.mp4')
  expect(errors).toEqual([])
})

test('Export in this browser records the clip frame by frame, offers it to save, and Cancel stops it', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  // 10 frames: an hour at 60 bins/s, 10 fps
  await page.goto('/movie?anim=1&b=1m&d=250610-250610&clip=250610T17-250610T18&mlen=1&cfps=10&mw=480&mh=600')
  await expect(page.getByRole('button', { name: 'Play movie preview', exact: true })).toBeEnabled({ timeout: 120000 })
  await expect(page.locator('iframe')).toHaveAttribute('src', '/timelapse?anim=1&b=1m&d=250610-250610&clip=250610T17-250610T18&mlen=1&cfps=10&mw=480&mh=600&sp=60&mv=1&pv=1&px=1')
  const record = page.getByRole('button', { name: 'Export in this browser', exact: true })
  await record.click()
  await expect(page.getByTestId('movie-record-status')).toContainText(/^Recording \d+ \/ 10 frames/)
  // While it records, nothing else moves the frame
  await expect(page.getByRole('button', { name: 'Play movie preview', exact: true })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Apply to preview', exact: true })).toBeDisabled()
  await expect(page.locator('iframe')).toHaveCSS('pointer-events', 'none')
  // H.264 in an MP4 where the browser encodes it (macOS's Chromium does), else VP9 in a WebM (Linux's Chromium)
  const summary = page.getByTestId('movie-recorded').locator('span')
  await expect(summary).toHaveText(/^480 × 600 · 10 frames · (MP4|WEBM)$/, { timeout: 120000 })
  const ext = (await summary.textContent())!.split(' · ')[2].toLowerCase()
  const save = page.getByRole('link', { name: `Save ${ext.toUpperCase()}`, exact: true })
  await expect(save).toHaveAttribute('download', `ctbk-250610T17-250610T18.${ext}`)
  await page.getByRole('textbox', { name: 'Movie file name' }).fill('Rush hour/draft')
  await expect(save).toHaveAttribute('download', `Rush hour-draft.${ext}`)
  // The video's own menu would save it under the object URL's UUID
  await expect(page.locator('video[aria-label="Recorded movie"]')).toHaveAttribute('controlslist', 'nodownload')
  const magic = await page.evaluate(async (href) => [...new Uint8Array(await (await fetch(href!)).arrayBuffer()).subarray(0, 8)], await save.getAttribute('href'))
  if (ext === 'mp4') expect(String.fromCharCode(...magic.slice(4))).toBe('ftyp')
  else expect(magic.slice(0, 4)).toEqual([0x1a, 0x45, 0xdf, 0xa3])
  await expect(page.getByRole('button', { name: 'Play movie preview', exact: true })).toBeEnabled()
  await expect(page.locator('iframe')).toHaveCSS('pointer-events', 'auto')

  await record.click()
  await expect(page.getByTestId('movie-record-status')).toBeVisible()
  await page.getByRole('button', { name: 'Cancel recording', exact: true }).click()
  await expect(page.getByTestId('movie-record-status')).toHaveCount(0)
  await expect(page.getByRole('alert')).toHaveCount(0)
  // The last finished recording is still there to save
  await expect(summary).toHaveText(`480 × 600 · 10 frames · ${ext.toUpperCase()}`)
  await expect(page.getByRole('button', { name: 'Play movie preview', exact: true })).toBeEnabled()
  expect(errors).toEqual([])
})

test('Show leaves the header, timeline and map out of the frame, keeping the credit wherever the map shows', async ({ page }) => {
  // Three preview loads
  test.setTimeout(240_000)
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  let submitted: unknown = null
  let tiles = 0
  page.on('request', (request) => { if (new URL(request.url()).hostname === 'tiles.stadiamaps.com') tiles++ })
  await page.route('**/__movies/capabilities', (route) => route.fulfill({ json: { available: true } }))
  await page.route('**/__movies/jobs', async (route) => {
    submitted = route.request().postDataJSON()
    await route.fulfill({ status: 202, json: { id: 'test-job', state: 'queued', frame: 0, frames: 10 } })
  })
  await page.route('**/__movies/jobs/test-job', (route) => route.fulfill({ json: { id: 'test-job', state: 'queued', frame: 0, frames: 10 } }))
  await page.goto('/movie?anim=1&b=1m&d=250610-250610&clip=250610T17-250610T18&mlen=1&cfps=10&mw=480&mh=600')
  const play = page.getByRole('button', { name: 'Play movie preview', exact: true })
  const frame = page.frameLocator('iframe')
  const apply = async (header: boolean, timeline: boolean, map: boolean) => {
    await page.getByRole('checkbox', { name: 'Clock, ride count and key' }).setChecked(header)
    await page.getByRole('checkbox', { name: 'Timeline' }).setChecked(timeline)
    await page.getByRole('checkbox', { name: 'Map, with its credit' }).setChecked(map)
    await page.getByRole('button', { name: 'Apply to preview', exact: true }).click()
    await expect(play).toBeEnabled({ timeout: 120000 })
  }
  await expect(play).toBeEnabled({ timeout: 120000 })
  await expect(frame.getByTestId('movie-credit')).toHaveText('© Stadia Maps © OpenMapTiles © OpenStreetMap')
  expect(tiles).toBeGreaterThan(0)

  tiles = 0
  await apply(false, false, false)
  await expect(page.locator('iframe')).toHaveAttribute('src', '/timelapse?anim=1&b=1m&d=250610-250610&clip=250610T17-250610T18&mlen=1&cfps=10&mw=480&mh=600&sp=60&hide=htm&mv=1&pv=1&px=1')
  expect(await Promise.all(['tl-header', 'movie-strip', 'movie-credit'].map((id) => frame.getByTestId(id).count()))).toEqual([0, 0, 0])
  // No tiles fetched for a frame without the map
  expect(tiles).toBe(0)

  // The map without the timeline: its credit moves to the corner
  await apply(false, false, true)
  expect(await Promise.all(['tl-header', 'movie-strip'].map((id) => frame.getByTestId(id).count()))).toEqual([0, 0])
  await expect(frame.getByTestId('movie-credit')).toHaveText('© Stadia Maps © OpenMapTiles © OpenStreetMap')

  await page.getByRole('button', { name: 'Export MP4', exact: true }).click()
  await expect.poll(() => submitted).not.toBeNull()
  expect(Object.fromEntries(new URLSearchParams((submitted as { query: string }).query))).toEqual({ anim: '1', b: '1m', d: '250610-250610', clip: '250610T17-250610T18', cfps: '10', sp: '60', mlen: '1', mw: '480', mh: '600', hide: 'ht' })
  await expect(page.getByRole('link', { name: 'Back to map' })).toHaveAttribute('href', '/timelapse?anim=1&b=1m&d=250610-250610&sp=60')
  expect(errors).toEqual([])
})
