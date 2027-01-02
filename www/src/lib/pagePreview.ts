/** Public URL state shared by metadata generation and the capture renderer. */
import { LEGACY_SECTION_PARAM, pageSectionLabel, pageSections, SECTION_PARAM } from './pageSections'
import { urlTheme } from '../contexts/theme'
/** Pages the worker serves with their own title and preview image; `wrangler.jsonc`'s `run_worker_first` must
 *  route each to it (else the static `index.html` answers, with the site-wide defaults). */
export const PUBLIC_PAGES = ['/', '/v2', '/stations', '/changes', '/timelapse', '/movie', '/health', '/health/feed', '/pipeline']
/** Station pages, routed to the worker as `/s/*` and `/stations/*`. */
const STATION_PAGE = /^\/(?:s|stations)\/[a-zA-Z0-9+._-]+$/
const VISUAL_KEYS = new Set([SECTION_PARAM, ...('y s pct r pyramid u g rt d avg cc ar m sel ll mapSel mapLl gl flow network fan dir c cbp cbv side lens mark pies pr t tt tm b w wk st sz src sp len lru lp clr trail clip cfps mw mh mlen anim cap fpb tileBase tr tbin ts ty tpct tu tg trt tavg td tcc rollup rt_pair span wide from to k').split(' ')])
export const PREVIEW_WIDTH = 1200
export const PREVIEW_HEIGHT = 630
export const PREVIEW_TTL = 3600
export const previewTtl = (view: URL) => view.pathname.startsWith('/health') ? 300 : PREVIEW_TTL

export function publicView(input: URL): URL | null {
  const path = input.pathname.replace(/%2b/gi, '+')
  if (!(PUBLIC_PAGES.includes(path) || STATION_PAGE.test(path)) || input.search.length > 4096) return null
  const url = new URL(input.pathname, input.origin)
  const sections = pageSections(input.pathname)
  for (const [param, value] of input.searchParams) {
    const key = param === LEGACY_SECTION_PARAM ? SECTION_PARAM : param
    if (key === SECTION_PARAM && !sections.some(section => section.id === value)) continue
    if (VISUAL_KEYS.has(key) && value.length <= 1024) url.searchParams.append(key, value)
  }
  // Dark is the default (`DEFAULT_THEME`), so only light changes the image.
  if (urlTheme(input.searchParams) === 'light') url.searchParams.set('lm', '')
  // Backend selection is a known public enum/flag, never an arbitrary URL.
  const api = input.searchParams.get('api')
  if ((input.pathname === '/' || input.pathname === '/v2') && (api === 'prod' || api === 'dev')) url.searchParams.set('api', api)
  if (input.pathname === '/stations' && api !== null) url.searchParams.set('api', '')
  url.searchParams.sort()
  return url
}

export function previewTitle(view: URL): string {
  if (view.pathname === '/' || view.pathname === '/v2') {
    const section = view.searchParams.get(SECTION_PARAM)
    return ({ map: 'Citi Bike stations and destinations', states: 'Citi Bike station states', pipeline: 'Citi Bike data pipeline' } as Record<string, string>)[section ?? ''] ?? 'Citi Bike rides'
  }
  if (view.pathname === '/stations') return 'Citi Bike station map'
  if (view.pathname === '/changes') return 'Citi Bike station changes'
  if (view.pathname === '/timelapse' || view.pathname === '/movie') return view.searchParams.has('anim') ? 'Citi Bike ride animation' : 'Citi Bike over time'
  const label = pageSectionLabel(view)
  if (view.pathname.startsWith('/health')) return label ? `Citi Bike health · ${label}` : 'Citi Bike feed and pipeline health'
  if (view.pathname === '/pipeline') return label ? `Citi Bike data pipeline · ${label}` : 'Citi Bike data pipeline'
  return label ? `Citi Bike station details · ${label}` : 'Citi Bike station details'
}

/** Views drawn as a share card (`/og.png`, `server/home-card.ts`) rather than captured in a
 *  browser (`/og.jpg`): the homepage rides chart. */
export function cardView(view: URL): boolean {
  return (view.pathname === '/' || view.pathname === '/v2') && (view.searchParams.get(SECTION_PARAM) ?? 'plot') === 'plot'
}

/** Where a view's image is served: a drawn card (`/og.png`) or a browser capture (`/og.jpg`). */
export function imagePath(view: URL): '/og.png' | '/og.jpg' {
  return cardView(view) ? '/og.png' : '/og.jpg'
}

export function imageUrl(view: URL, version: string, now = Date.now()): URL {
  const url = new URL(imagePath(view), view.origin)
  url.searchParams.set('view', view.pathname + view.search)
  url.searchParams.set('v', version)
  url.searchParams.set('at', String(Math.floor(now / (previewTtl(view) * 1000))))
  return url
}

export function captureView(view: URL): URL {
  const capture = new URL(view)
  capture.searchParams.set('__og', '1')
  if (capture.pathname === '/' || capture.pathname === '/v2') capture.searchParams.set('screenshot', '')
  return capture
}
