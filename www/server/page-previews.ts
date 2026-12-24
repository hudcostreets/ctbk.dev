import puppeteer, { type Browser, type BrowserWorker } from '@cloudflare/puppeteer'
import { renderHomeCard, type ResvgWasm } from './home-card'
import { captureView, cardView, imageUrl, PREVIEW_HEIGHT, PREVIEW_WIDTH, previewTitle, previewTtl, publicView } from '../src/lib/pagePreview'
import { SECTION_PARAM } from '../src/lib/pageSections'

export interface PreviewEnv {
  ASSETS: { fetch(request: Request): Promise<Response> }
  BROWSER?: BrowserWorker
  OG_RENDER_LIMIT: { limit(options: { key: string }): Promise<{ success: boolean }> }
}
interface Context { waitUntil(promise: Promise<unknown>): void }
declare const caches: { default: Cache }
declare class HTMLRewriter {
  on(selector: string, handler: { element(element: { setAttribute(name: string, value: string): void; setInnerContent(value: string): void }): void }): this
  transform(response: Response): Response
}

const inFlight = new Map<string, Promise<Response>>()
const cardsInFlight = new Map<string, Promise<Response>>()
const PUBLIC_HOSTS = new Set(['ctbk.dev', 'dev.ctbk.dev'])
// Unfurlers (Slack, Bluesky, iMessage) don't retry, so a failed capture
// serves this site card (1200x630, deployed from `public/screenshots/`)
// instead of an error; it is never stored.
const FALLBACK_IMAGE = '/screenshots/ctbk-og-mosaic.jpg'
const FALLBACK_TTL = 60
// A capture that never reached `ogReady` is fresh only briefly, so the next
// request after a fix (or a slow data source recovering) re-captures.
const PARTIAL_TTL = 300
// Each view's latest capture is stored (per colo) this long. One past its
// TTL, from an older deploy, or partial is re-captured on request; it stands
// in (with a short browser TTL) only when the fresh capture can't be had
// within `FRESH_DEADLINE_MS` (busy, rate-limited, failed, or slow), in place
// of the site card. A capture outliving its request still lands in the store.
const STORE_TTL = 7 * 86400
const STALE_TTL = 60
const FRESH_DEADLINE_MS = 10000
const ALLOWED_DOMAINS = [
  'ctbk.dev', 'dev.ctbk.dev', 'data.ctbk.dev', 'ctbk-gbfs-api.hccs-ctbk.workers.dev', 'ctbk-gbfs-api-dev.hccs-ctbk.workers.dev',
  '*.basemaps.cartocdn.com', 'basemaps.cartocdn.com', 'tiles.stadiamaps.com', '*.tile.openstreetmap.org',
  'ctbk.s3.amazonaws.com',
]

class RateLimited extends Error {}

async function version(env: PreviewEnv, origin: string): Promise<string> {
  const response = await env.ASSETS.fetch(new Request(`${origin}/version.json`))
  return response.ok && response.headers.get('content-type')?.includes('application/json')
    ? (await response.json() as { sha?: string }).sha ?? 'unversioned' : 'unversioned'
}

async function fallback(env: PreviewEnv, origin: string, reason: 'busy' | 'rate-limited' | 'error'): Promise<Response> {
  const image = await env.ASSETS.fetch(new Request(`${origin}${FALLBACK_IMAGE}`))
  if (!image.ok) return new Response('Page preview temporarily unavailable\n', { status: 503, headers: { 'retry-after': '30' } })
  return new Response(image.body, { headers: { 'content-type': 'image/jpeg', 'cache-control': `public, max-age=${FALLBACK_TTL}`, 'x-preview-fallback': reason } })
}

const head = (request: Request, response: Response) => request.method === 'HEAD' ? new Response(null, response) : response

/** A browser session: an idle one left by an earlier capture (each lingers
 *  for Browser Rendering's default 60s `keep_alive` after we disconnect), or a
 *  new one. Every session on this account comes from this worker (prod or dev env), with these
 *  guardrails. */
async function browserFor(env: PreviewEnv & { BROWSER: BrowserWorker }): Promise<{ browser: Browser; reused: boolean }> {
  const idle = (await puppeteer.sessions(env.BROWSER).catch(() => [])).filter(session => !session.connectionId)
  for (const { sessionId } of idle) {
    // Another capture may connect first; then try the next, or launch.
    const browser = await puppeteer.connect(env.BROWSER, sessionId).catch(() => null)
    if (browser) return { browser, reused: true }
  }
  return { browser: await puppeteer.launch(env.BROWSER, { guardrails: { allowedDomains: ALLOWED_DOMAINS } }), reused: false }
}

async function render(view: URL, env: PreviewEnv, sha: string): Promise<Response> {
  if (!env.BROWSER) throw new Error('No BROWSER binding')
  const timing: string[] = []
  let last = Date.now()
  const phase = (name: string) => { const now = Date.now(); timing.push(`${name};dur=${now - last}`); last = now }
  const { browser, reused } = await browserFor({ ...env, BROWSER: env.BROWSER })
  phase(reused ? 'connect' : 'launch')
  let healthy = false
  try {
    const page = await browser.newPage()
    const open = new Set<{ url(): string }>()
    page.on('request', req => { open.add(req) })
    page.on('requestfinished', req => { open.delete(req) })
    page.on('requestfailed', req => { open.delete(req) })
    await page.setViewport({ width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT, deviceScaleFactor: 1 })
    await page.setJavaScriptEnabled(true)
    // `ogReady` (below) waits for the data; `load` only needs the app's code.
    await page.goto(captureView(view).href, { waitUntil: 'load', timeout: 25000 })
    phase('load')
    const section = view.searchParams.get(SECTION_PARAM)
    if (section && /^[a-zA-Z0-9_-]{1,64}$/.test(section)) {
      await page.waitForSelector(`[id="${section}"]`, { timeout: 15000 })
      await page.addStyleTag({ content: `html[data-og-capture] body { padding-bottom: ${PREVIEW_HEIGHT}px !important; } html[data-og-capture] :focus { outline: none !important; }` })
      await page.$eval(`[id="${section}"]`, (el) => el.scrollIntoView({ block: 'start' }))
    }
    // `ogReady` (route rendered, no queries in flight) is the readiness
    // contract. A view that never reaches it is still captured (and logged,
    // so the route can be fixed), but is fresh for only `PARTIAL_TTL`.
    const ready = await page.waitForFunction(() => document.documentElement.dataset.ogReady === 'true', { timeout: 25000 }).then(() => true, (error: unknown) => {
      console.warn('Preview never became ready', { view: view.pathname + view.search, error: String(error) })
      return false
    })
    phase('ready')
    // Network idle only lets images/tiles settle. A request that never
    // finishes must not fail the capture, but is logged so it can be fixed.
    await page.waitForNetworkIdle({ idleTime: 500, timeout: 3000 }).catch((error: unknown) => {
      console.warn('Preview network never idled', { view: view.pathname + view.search, open: [...open].map(req => req.url()), error: String(error) })
    })
    await page.evaluate(async () => { await document.fonts.ready })
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    phase('settle')
    const bytes = await page.screenshot({ type: 'jpeg', quality: 85, captureBeyondViewport: false })
    phase('shot')
    await page.close()
    healthy = true
    const headers = new Headers({
      'content-type': 'image/jpeg', 'x-preview-view': view.pathname + view.search,
      'x-preview-version': sha, 'x-preview-captured': new Date().toISOString(), 'x-preview-timing': timing.join(', '),
    })
    if (!ready) headers.set('x-preview-partial', '1')
    return new Response(bytes as unknown as BodyInit, { headers })
  } finally {
    // A healthy browser stays up for the next capture; a failed one closes.
    await (healthy ? browser.disconnect() : browser.close()).catch(() => {})
  }
}

/** Whether a stored capture is current: this deploy's, complete, and within the view's TTL. */
function fresh(stored: Response, view: URL, sha: string, now = Date.now()): boolean {
  const ttl = stored.headers.has('x-preview-partial') ? PARTIAL_TTL : previewTtl(view)
  return stored.headers.get('x-preview-version') === sha && now - Date.parse(stored.headers.get('x-preview-captured') ?? '') < ttl * 1000
}

/** A capture as served: the stored copy's week-long cache TTL replaced by the
 *  view's (Cache API entries may also inherit a larger zone Browser Cache TTL). */
function served(image: Response, view: URL, cache: 'hit' | 'miss' | 'stale', body: BodyInit | null): Response {
  const headers = new Headers(image.headers)
  const ttl = cache === 'stale' ? STALE_TTL : image.headers.has('x-preview-partial') ? PARTIAL_TTL : previewTtl(view)
  headers.set('cache-control', `public, max-age=${ttl}`)
  headers.set('x-preview-cache', cache)
  return new Response(body, { status: image.status, headers })
}

/** `promise`, or `'slow'` if it hasn't settled within `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | 'slow'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<'slow'>((resolve) => { timer = setTimeout(() => resolve('slow'), ms) })
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer))
}

/** Capture `view` and store it under `key`, shared by concurrent requests in
 *  this isolate; `'busy'` when the isolate already runs two captures. Rejects
 *  with `RateLimited` when the account-wide capture budget is spent. */
function capture(view: URL, env: PreviewEnv, sha: string, key: Request): Promise<Response> | 'busy' {
  let pending = inFlight.get(key.url)
  if (pending) return pending
  if (inFlight.size >= 2) return 'busy'
  pending = (async () => {
    const allowance = await env.OG_RENDER_LIMIT.limit({ key: 'public-capture' })
    if (!allowance.success) throw new RateLimited()
    return store(key, await render(view, env, sha))
  })().finally(() => { inFlight.delete(key.url) })
  inFlight.set(key.url, pending)
  return pending
}

/** Keep `response` under `key` for `STORE_TTL`. */
async function store(key: Request, response: Response): Promise<Response> {
  const headers = new Headers(response.headers)
  headers.set('cache-control', `public, max-age=${STORE_TTL}`)
  await caches.default.put(key, new Response(response.clone().body, { headers }))
  return response
}

/** Draw `view`'s share card and store it under `key`, shared by concurrent requests in this isolate. */
function card(view: URL, env: PreviewEnv, sha: string, key: Request, wasm: ResvgWasm): Promise<Response> {
  let pending = cardsInFlight.get(key.url)
  if (pending) return pending
  pending = (async () => {
    const { png, timing } = await renderHomeCard(view, env, wasm)
    return store(key, new Response(png as unknown as BodyInit, { headers: {
      'content-type': 'image/png', 'x-preview-view': view.pathname + view.search,
      'x-preview-version': sha, 'x-preview-captured': new Date().toISOString(), 'x-preview-timing': timing.join(', '),
    } }))
  })().finally(() => { cardsInFlight.delete(key.url) })
  cardsInFlight.set(key.url, pending)
  return pending
}

/** What the worker needs to draw share cards (`public-worker.ts`). */
export interface Cards { wasm: ResvgWasm }

const IMAGE_PATHS = new Set(['/og.png', '/og.jpg'])

/** A view's preview image (its share card with `wasm`, else its browser
 *  capture): the stored copy while fresh; else a new one, which the stored
 *  copy stands in for if it can't be had in time. A card with neither falls
 *  back to the capture; a capture, to the site card. */
async function servePreview(request: Request, env: PreviewEnv, ctx: Context, sha: string, view: URL, wasm: ResvgWasm | null): Promise<Response> {
  const kind = wasm ? 'card' : 'capture'
  // One stored image per view; the image URL's `v`/`at` only bust unfurler caches.
  const key = new Request(new URL(`/og.${wasm ? 'png' : 'jpg'}?${new URLSearchParams({ view: view.pathname + view.search })}`, view.origin).href)
  const stored = await caches.default.match(key)
  const body = (image: Response) => request.method === 'HEAD' ? null : image.body
  if (stored && fresh(stored, view, sha)) return served(stored, view, 'hit', body(stored))
  const pending = wasm ? card(view, env, sha, key, wasm) : capture(view, env, sha, key)
  let reason: 'busy' | 'rate-limited' | 'error' | 'slow' = 'busy'
  if (pending !== 'busy') {
    ctx.waitUntil(pending.catch(() => {}))
    try {
      const result = await (stored ? within(pending, FRESH_DEADLINE_MS) : pending)
      if (result !== 'slow') {
        const response = result.clone()
        return served(response, view, 'miss', body(response))
      }
      reason = 'slow'
      console.warn('Preview missed its deadline; serving the stored one', { kind, view: view.pathname + view.search, deadlineMs: FRESH_DEADLINE_MS })
    } catch (error) {
      reason = error instanceof RateLimited ? 'rate-limited' : 'error'
      if (reason === 'error') console.error('Public page preview failed', { kind, view: view.pathname + view.search, error: String(error) })
    }
  }
  if (stored) {
    const response = served(stored, view, 'stale', body(stored))
    response.headers.set('x-preview-stale', reason)
    return response
  }
  if (wasm) return servePreview(request, env, ctx, sha, view, null)
  return head(request, await fallback(env, view.origin, reason === 'slow' ? 'error' : reason))
}

export async function servePublicPage(request: Request, env: PreviewEnv, ctx: Context, cards?: Cards): Promise<Response> {
  const requested = new URL(request.url)
  if (!['GET', 'HEAD'].includes(request.method)) return env.ASSETS.fetch(request)
  const sha = await version(env, requested.origin)
  if (IMAGE_PATHS.has(requested.pathname)) {
    const relative = requested.searchParams.get('view') ?? '/'
    if (!relative.startsWith('/') || relative.startsWith('//')) return new Response('Invalid public view\n', { status: 400 })
    const view = publicView(new URL(relative, requested.origin))
    if (!view || view.origin !== requested.origin || !PUBLIC_HOSTS.has(view.hostname)) return new Response('Invalid public view\n', { status: 400 })
    return servePreview(request, env, ctx, sha, view, requested.pathname === '/og.png' && cardView(view) && cards ? cards.wasm : null)
  }
  const view = publicView(requested)
  const response = await env.ASSETS.fetch(request)
  if (!view || requested.searchParams.has('__og') || !response.headers.get('content-type')?.includes('text/html')) return response
  const title = `${previewTitle(view)} | ctbk.dev`
  const description = 'Current Citi Bike data, with the map, chart, filters and section from this link.'
  const meta = new Map([
    ['og:url', view.href], ['og:image', imageUrl(view, sha).href],
    ['og:image:width', String(PREVIEW_WIDTH)], ['og:image:height', String(PREVIEW_HEIGHT)],
  ])
  const rewrite = new HTMLRewriter()
  // Build-time station stubs already contain the station's name and description.
  if (!view.pathname.startsWith('/s/')) {
    meta.set('og:title', title)
    meta.set('og:description', description)
    rewrite.on('title', { element(el) { el.setInnerContent(title) } })
  }
  for (const [name, content] of meta) rewrite.on(`meta[property="${name}"]`, { element(el) { el.setAttribute('content', content) } })
  const rewritten = rewrite.transform(response)
  const headers = new Headers(rewritten.headers)
  headers.set('cache-control', 'public, max-age=300')
  return new Response(rewritten.body, { status: rewritten.status, headers })
}
