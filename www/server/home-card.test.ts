import { readFileSync } from 'fs'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { cardScene, chartCardSvg, fontMeasureText, parseFonts, resolveThemeVars } from './chart-card'
import { homeCardInput, renderHomeCard } from './home-card'
import { apiRowToProcessed } from '../src/query/rides'

afterEach(() => { vi.unstubAllGlobals() })

const file = (path: string) => { const b = readFileSync(path); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer }
const fonts = parseFonts(file('public/fonts/Inter-400.ttf'), file('public/fonts/Inter-600.ttf'))
const measure = fontMeasureText(fonts)

/** API records: six months of 2024, members' classic and electric rides and day-pass rides. */
const RECORDS = [1, 2, 3, 4, 5, 6].flatMap(month => [
  { dt: Date.UTC(2024, month - 1), gender: 'unknown', user_type: 'Subscriber', bike_type: 'classic_bike', count: 1000 * month, duration: 60_000 * month },
  { dt: Date.UTC(2024, month - 1), gender: 'unknown', user_type: 'Subscriber', bike_type: 'electric_bike', count: 500 * month, duration: 45_000 * month },
  { dt: Date.UTC(2024, month - 1), gender: 'unknown', user_type: 'Customer', bike_type: 'classic_bike', count: 200 * month, duration: 30_000 * month },
])
const STATIONS = {
  a: { lat: 40.7484, lng: -73.9857, region: 'NYC' },
  b: { lat: 40.7178, lng: -74.0431, region: 'JC' },
  c: { lat: 40.7440, lng: -74.0324, region: 'HOB' },
}

/** The card's text, in drawing order. */
const texts = (svg: string) => [...svg.matchAll(/<text\b[^>]*>([\s\S]*?)<\/text>/g)].map(([, inner]) => inner.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, "'"))

describe('homepage share card', () => {
  test('measures text in the card font, kerned', () => {
    expect([measure('Rides', { family: 'Inter', size: 12 }), measure('Rides', { family: 'Inter', size: 12, weight: 'bold' }), measure('AV', { family: 'Inter', size: 10 })]).toEqual([
      { width: 31.306640625, height: 12, ascent: 11.625, descent: 2.89453125 },
      { width: 32.14453125, height: 12, ascent: 11.625, descent: 2.89453125 },
      { width: 13.115234375, height: 10, ascent: 9.6875, descent: 2.412109375 },
    ])
    // "AV" kerns 0.68px tighter than its letters
    expect(['A', 'V', 'AV'].map(t => measure(t, { family: 'Inter', size: 10 }).width)).toEqual([6.8994140625, 6.8994140625, 13.115234375])
  })
  test("resolves pltly's theme hooks to their defaults", () => {
    expect(resolveThemeVars('<rect fill="var(--pltly-paper-bg, #fff)"/><line stroke="var(--pltly-grid, rgba(0, 0, 0, 0.1))"/>')).toBe('<rect fill="#fff"/><line stroke="rgba(0, 0, 0, 0.1)"/>')
  })
  test("draws the view's chart, titled with its filters", () => {
    const rows = RECORDS.map(r => apiRowToProcessed(r, 'NYC'))
    const svg = chartCardSvg(homeCardInput(new URL('https://ctbk.dev/?y=m&s=b&u=a'), rows), measure)
    expect(texts(svg)).toEqual([
      'Citi Bike Ride Minutes per Month',
      'Members, by Bike Type · ctbk.dev',
      "Jan '24", "Feb '24", "Mar '24", "Apr '24", "May '24", "Jun '24",
      '0', '2k', '4k', '6k', '8k', '10k',
      'Classic', 'Classic (12mo)', 'Electric', 'Electric (12mo)',
    ])
  })
  test('is dark unless the view asks for light', () => {
    const rows = RECORDS.map(r => apiRowToProcessed(r, 'NYC'))
    const dark = ['/', '/?lm', '/?dm', '/?theme=light'].map(path => homeCardInput(new URL(path, 'https://ctbk.dev'), rows).isDark)
    expect(dark).toEqual([true, false, true, false])
  })
  test('keeps the legend clear of the date labels, at every tick spacing', () => {
    // Monthly data from 2013-06 to 2026-11, stacked by region
    const records = Array.from({ length: 162 }, (_, i) => ({ dt: Date.UTC(2013, 5 + i), gender: 'unknown', user_type: 'Subscriber', bike_type: 'classic_bike', count: 1000 + i, duration: 60_000 }))
    const rows = (['NYC', 'JC', 'HOB'] as const).flatMap(region => records.map(r => apiRowToProcessed(r, region)))
    const clearance = ['', 'd=1y', 'd=3y&s=r&pct', 'd=5y', 'd=10y'].map(query => {
      const warnings: string[] = []
      const scene = cardScene(homeCardInput(new URL(`https://ctbk.dev/?${query}`), rows), measure, msg => warnings.push(msg))
      const labelsBottom = Math.max(...scene.xaxis.ticks.flatMap(t => t.label ? [t.label.box.bottom] : []))
      return { query, angle: scene.xaxis.tickAngle, clear: scene.legend!.y >= labelsBottom, warnings }
    })
    expect(clearance).toEqual(['', 'd=1y', 'd=3y&s=r&pct', 'd=5y', 'd=10y'].map(query => ({ query, angle: 0, clear: true, warnings: [] })))
  })
  test('renders a 1200x630 PNG from the live data, the deployed fonts and region covers', async () => {
    const fetch = vi.fn(async (_url: string) => Response.json({ records: RECORDS, reducer: 'sum', anchor: 'start', plan: {} }))
    vi.stubGlobal('fetch', fetch)
    const assets = { fetch: async (request: Request) => {
      const { pathname } = new URL(request.url)
      if (pathname === '/assets/stations-regional.json') return Response.json(STATIONS)
      if (pathname.startsWith('/fonts/')) return new Response(file(`public${pathname}`))
      return new Response('Not found\n', { status: 404 })
    } }
    const { png, timing } = await renderHomeCard(new URL('https://ctbk.dev/?s=r'), { ASSETS: assets }, readFileSync('node_modules/@resvg/resvg-wasm/index_bg.wasm'))
    const ihdr = new DataView(png.buffer, png.byteOffset + 16, 8)
    expect({ signature: [...png.slice(0, 8)], width: ihdr.getUint32(0), height: ihdr.getUint32(4) }).toEqual({ signature: [137, 80, 78, 71, 13, 10, 26, 10], width: 1200, height: 630 })
    expect(timing.map(t => t.replace(/=\d+$/, '=<ms>'))).toEqual(['data;dur=<ms>', 'layout;dur=<ms>', 'raster;dur=<ms>'])
    // One query per region, each with its cover.
    expect(fetch.mock.calls.map(([url]) => new URL(url)).map(url => [url.origin + url.pathname, url.searchParams.get('bin'), url.searchParams.has('cells')])).toEqual(
      Array.from({ length: 3 }, () => ['https://ctbk-gbfs-api.hccs-ctbk.workers.dev/api/rides', '1mo', true]),
    )
  })
})
