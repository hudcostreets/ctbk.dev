/**
 * The homepage rides chart as a share card (`/og.png`): the page's data (`fetchRides`), state
 * (`homeChartState`) and figure (`homeTraces` / `buildLayout`), drawn by `chart-card.ts`.
 */
import { CARD_CHART, chartCardSvg, ensureWasm, FONT_FILES, fontMeasureText, parseFonts, svgToPng, type CardFonts, type CardInput } from './chart-card'
import { defaultShowLegend, homeChartState, homeMonths, homeTheme, homeTitles, homeTraces, stackPercentsOf } from '../src/chart/homeChart'
import { buildLayout } from '../src/chart/ymrgtb-layout'
import { urlTheme } from '../src/contexts/theme'
import { Regions } from '../src/data'
import { fetchRides, regionCovers, RIDES_API, STATIONS_REGIONAL, type ApiTarget, type RegionCovers, type StationsRegional } from '../src/query/rides'
import type { ProcessedRow } from '../src/chart/ymrgtb-traces'
import type { Layout, Trace } from 'pltly/svg'

export interface CardEnv {
  ASSETS: { fetch(request: Request): Promise<Response> }
}

/** resvg's wasm: the Worker's build-time-compiled module, or the bytes (tests). */
export type ResvgWasm = WebAssembly.Module | BufferSource

/** Rides are re-fetched at most this often per isolate (the API's tip moves daily). */
const RIDES_TTL_MS = 10 * 60_000

let fonts: Promise<CardFonts> | null = null
let covers: Promise<RegionCovers> | null = null
const rides = new Map<ApiTarget, { at: number, rows: Promise<ProcessedRow[]> }>()

async function asset(env: CardEnv, origin: string, path: string): Promise<Response> {
  const response = await env.ASSETS.fetch(new Request(`${origin}${path}`))
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`)
  return response
}

/** Fonts and region covers load once per isolate; a failed load is retried by the next request. */
function cardFonts(env: CardEnv, origin: string): Promise<CardFonts> {
  fonts ??= (async () => {
    const [regular, bold] = await Promise.all([FONT_FILES.regular, FONT_FILES.bold].map(async path => (await asset(env, origin, path)).arrayBuffer()))
    return parseFonts(regular, bold)
  })().catch((error: unknown) => { fonts = null; throw error })
  return fonts
}

function cardCovers(env: CardEnv, origin: string): Promise<RegionCovers> {
  covers ??= asset(env, origin, STATIONS_REGIONAL)
    .then(async response => regionCovers(await response.json() as StationsRegional))
    .catch((error: unknown) => { covers = null; throw error })
  return covers
}

function cardRides(env: CardEnv, origin: string, api: ApiTarget, now = Date.now()): Promise<ProcessedRow[]> {
  const cached = rides.get(api)
  if (cached && now - cached.at < RIDES_TTL_MS) return cached.rows
  const rows = cardCovers(env, origin).then(c => fetchRides({ apiBase: RIDES_API[api], regions: Regions, covers: c }))
  rides.set(api, { at: now, rows })
  rows.catch(() => { if (rides.get(api)?.rows === rows) rides.delete(api) })
  return rows
}

/** The card for a homepage view (`cardView`), from the page's rows. */
export function homeCardInput(view: URL, data: ProcessedRow[]): CardInput {
  const state = homeChartState(view.searchParams)
  const theme = homeTheme(urlTheme(view.searchParams) !== 'light')
  const { traces, months } = homeTraces(data, state, homeMonths(data, state.dateRange), theme)
  const layout = buildLayout({
    months, plotWidth: CARD_CHART.width, stackPercents: stackPercentsOf(state), showLegend: defaultShowLegend(state),
    tickcolor: theme.tickcolor, gridcolor: theme.gridcolor, isDark: theme.isDark, uiRevision: 'card',
  })
  // The page tilts its date labels 45°. The card's plot is short, so plotly's horizontal legend
  // (10% of the plot height below it) would sit on tilted labels; at the card's width they fit
  // level, so let the axis tilt them only if they'd collide (`'auto'`).
  const xaxis = { ...layout.xaxis, tickangle: 'auto' as const }
  return { ...homeTitles(state), traces: traces as Trace[], layout: { ...layout, xaxis } as Layout, isDark: theme.isDark }
}

export interface HomeCard { png: Uint8Array, timing: string[] }

export async function renderHomeCard(view: URL, env: CardEnv, wasm: ResvgWasm): Promise<HomeCard> {
  const timing: string[] = []
  let last = Date.now()
  const phase = (name: string) => { const now = Date.now(); timing.push(`${name};dur=${now - last}`); last = now }
  const api: ApiTarget = view.searchParams.get('api') === 'dev' ? 'dev' : 'prod'
  const [data, font] = await Promise.all([cardRides(env, view.origin, api), cardFonts(env, view.origin), ensureWasm(wasm)])
  phase('data')
  const svg = chartCardSvg(homeCardInput(view, data), fontMeasureText(font))
  phase('layout')
  const png = svgToPng(svg, font.buffers)
  phase('raster')
  return { png, timing }
}
