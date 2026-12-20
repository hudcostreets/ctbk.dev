import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
const capture = vi.hoisted(() => ({ goto: vi.fn(), screenshot: vi.fn(), close: vi.fn(), disconnect: vi.fn(), launch: vi.fn(), connect: vi.fn(), sessions: vi.fn(), waitForFunction: vi.fn(), waitForNetworkIdle: vi.fn(), on: vi.fn() }))
vi.mock('@cloudflare/puppeteer', () => ({ default: { launch: capture.launch, connect: capture.connect, sessions: capture.sessions } }))
import { servePublicPage } from '../../server/page-previews'

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(7200000)
  vi.clearAllMocks()
  capture.screenshot.mockResolvedValue(new Uint8Array([255, 216, 255, 217]))
  capture.goto.mockResolvedValue(undefined)
  capture.waitForFunction.mockResolvedValue(undefined)
  capture.waitForNetworkIdle.mockResolvedValue(undefined)
  capture.launch.mockResolvedValue(browser())
  capture.sessions.mockResolvedValue([])
  capture.close.mockResolvedValue(undefined)
  capture.disconnect.mockResolvedValue(undefined)
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

const browser = () => ({ close: capture.close, disconnect: capture.disconnect, newPage: async () => ({
  goto: capture.goto, screenshot: capture.screenshot, close: vi.fn(),
  setViewport: vi.fn(), setJavaScriptEnabled: vi.fn(), waitForFunction: capture.waitForFunction, waitForNetworkIdle: capture.waitForNetworkIdle, evaluate: vi.fn(), on: capture.on,
}) })
const CARD = [255, 216, 0, 1]
const SHOT = [255, 216, 255, 217]
// Fake time stands still, so every phase takes 0ms.
const TIMING = 'launch;dur=0, load;dur=0, ready;dur=0, settle;dur=0, shot;dur=0'

/** A capture already in the cache, as `capture()` stores it. */
const storedCapture = (bytes: number[], { version = 'version-a', captured = new Date(7200000).toISOString(), partial = false } = {}) => new Response(new Uint8Array(bytes), { headers: {
  'cache-control': 'public, max-age=604800', 'content-type': 'image/jpeg', 'x-preview-version': version, 'x-preview-captured': captured, ...(partial ? { 'x-preview-partial': '1' } : {}),
} })

function runtime() {
  const stored = new Map<string, Response>()
  vi.stubGlobal('caches', { default: {
    match: async (request: Request) => stored.get(request.url)?.clone(),
    put: async (request: Request, response: Response) => { stored.set(request.url, response) },
  } })
  const assets = { fetch: async (request: Request) => {
    const { pathname } = new URL(request.url)
    if (pathname === '/version.json') return Response.json({ sha: 'version-a' })
    if (pathname === '/screenshots/ctbk-og-mosaic.jpg') return new Response(new Uint8Array(CARD), { headers: { 'content-type': 'image/jpeg' } })
    return new Response('Not found\n', { status: 404 })
  } }
  const pending: Promise<unknown>[] = []
  const limit = vi.fn().mockResolvedValue({ success: true })
  return { env: { ASSETS: assets, BROWSER: { fetch }, OG_RENDER_LIMIT: { limit } }, ctx: { waitUntil: (p: Promise<unknown>) => { pending.push(p) } }, stored, pending, limit }
}

const fields = (response: Response) => ({
  status: response.status,
  type: response.headers.get('content-type'),
  cache: response.headers.get('cache-control'),
  partial: response.headers.get('x-preview-partial'),
  fallback: response.headers.get('x-preview-fallback'),
  served: response.headers.get('x-preview-cache'),
})
const bytes = async (response: Response) => [...new Uint8Array(await response.arrayBuffer())]

describe('public preview Worker', () => {
  test('rejects external URLs and private paths before launching a browser', async () => {
    const { env, ctx } = runtime()
    const results = []
    for (const view of ['https://evil.example/admin', '//evil.example/', '/admin/sessions', '/__movies/jobs/123']) {
      const url = new URL('https://ctbk.dev/og.jpg'); url.searchParams.set('view', view)
      const response = await servePublicPage(new Request(url), env, ctx)
      results.push({ status: response.status, text: await response.text() })
    }
    expect(results).toEqual(Array.from({ length: 4 }, () => ({ status: 400, text: 'Invalid public view\n' })))
    expect(capture.launch).toHaveBeenCalledTimes(0)
  })
  test('captures the real sanitized view once and stores it per canonical view', async () => {
    const { env, ctx, stored, pending, limit } = runtime()
    const request = new Request('https://ctbk.dev/og.jpg?view=%2F%3Fr%3Djh%26s%3Db%26job%3Dprivate&v=caller-cache-bust', { headers: { cookie: 'private-session=value' } })
    const response = await servePublicPage(request, env, ctx)
    await Promise.all(pending)
    expect({ ...fields(response), bytes: await bytes(response) }).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=3600', partial: null, fallback: null, served: 'miss', bytes: SHOT })
    expect(Object.fromEntries(['x-preview-view', 'x-preview-version', 'x-preview-captured', 'x-preview-timing'].map(name => [name, response.headers.get(name)]))).toEqual({
      'x-preview-view': '/?r=jh&s=b', 'x-preview-version': 'version-a', 'x-preview-captured': '1970-01-01T02:00:00.000Z', 'x-preview-timing': TIMING,
    })
    expect(capture.goto.mock.calls).toEqual([['https://ctbk.dev/?r=jh&s=b&__og=1&screenshot=', { waitUntil: 'load', timeout: 25000 }]])
    expect([...stored.keys()]).toEqual(['https://ctbk.dev/og.jpg?view=%2F%3Fr%3Djh%26s%3Db'])
    expect(stored.get('https://ctbk.dev/og.jpg?view=%2F%3Fr%3Djh%26s%3Db')!.headers.get('cache-control')).toBe('public, max-age=604800')
    const cached = await servePublicPage(request, env, ctx)
    expect({ ...fields(cached), bytes: await bytes(cached) }).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=3600', partial: null, fallback: null, served: 'hit', bytes: SHOT })
    expect(capture.launch).toHaveBeenCalledTimes(1)
    // The healthy browser stays up for the next capture.
    expect({ disconnect: capture.disconnect.mock.calls.length, close: capture.close.mock.calls.length }).toEqual({ disconnect: 1, close: 0 })
    expect(limit.mock.calls).toEqual([[{ key: 'public-capture' }]])
  })
  test('reuses an idle browser session instead of launching one', async () => {
    const { env, ctx } = runtime()
    capture.sessions.mockResolvedValue([{ sessionId: 'busy', startTime: 1, connectionId: 'other-capture' }, { sessionId: 'taken', startTime: 2 }, { sessionId: 'idle', startTime: 3 }])
    capture.connect.mockImplementation(async (_binding: unknown, sessionId: string) => {
      if (sessionId === 'taken') throw new Error('Unable to connect to existing session taken (already connected)')
      return browser()
    })
    const response = await servePublicPage(new Request('https://ctbk.dev/og.jpg?view=%2Fstations'), env, ctx)
    expect({ status: response.status, timing: response.headers.get('x-preview-timing') }).toEqual({ status: 200, timing: TIMING.replace('launch', 'connect') })
    expect(capture.connect.mock.calls.map(([, sessionId]) => sessionId)).toEqual(['taken', 'idle'])
    expect(capture.launch).toHaveBeenCalledTimes(0)
  })
  test('closes, rather than keeps, a browser whose capture failed', async () => {
    const { env, ctx } = runtime()
    capture.screenshot.mockRejectedValue(new Error('Protocol error: Target closed'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await servePublicPage(new Request('https://ctbk.dev/og.jpg?view=%2Fstations'), env, ctx)
    expect(fields(response)).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=60', partial: null, fallback: 'error', served: null })
    expect({ disconnect: capture.disconnect.mock.calls.length, close: capture.close.mock.calls.length }).toEqual({ disconnect: 0, close: 1 })
    expect(error.mock.calls).toEqual([['Public page preview failed', { view: '/stations', error: 'Error: Protocol error: Target closed' }]])
    error.mockRestore()
  })
  test('captures anyway when a request never finishes, logging what stayed open', async () => {
    const { env, ctx } = runtime()
    const script = { url: () => 'https://ctbk.dev/assets/index.js' }
    const beacon = { url: () => 'https://static.cloudflareinsights.com/beacon.min.js' }
    capture.goto.mockImplementation(async () => {
      const on = Object.fromEntries(capture.on.mock.calls) as Record<string, (req: typeof script) => void>
      on.request(script)
      on.request(beacon)
      on.requestfinished(script)
    })
    capture.waitForNetworkIdle.mockRejectedValue(new Error('TimeoutError: Timed out after waiting 3000ms'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const response = await servePublicPage(new Request('https://ctbk.dev/og.jpg?view=%2F%3Fs%3Dg'), env, ctx)
    expect(response.status).toBe(200)
    expect(capture.waitForNetworkIdle.mock.calls).toEqual([[{ idleTime: 500, timeout: 3000 }]])
    expect(warn.mock.calls).toEqual([['Preview network never idled', {
      view: '/?s=g',
      open: ['https://static.cloudflareinsights.com/beacon.min.js'],
      error: 'Error: TimeoutError: Timed out after waiting 3000ms',
    }]])
    warn.mockRestore()
  })
  test('captures a view that never becomes ready, but caches it briefly', async () => {
    const { env, ctx, stored, pending } = runtime()
    capture.waitForFunction.mockRejectedValue(new Error('TimeoutError: Waiting failed: 25000ms exceeded'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const request = new Request('https://ctbk.dev/og.jpg?view=%2Fstations')
    const response = await servePublicPage(request, env, ctx)
    await Promise.all(pending)
    expect(fields(response)).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=300', partial: '1', fallback: null, served: 'miss' })
    expect(await bytes(response)).toEqual(SHOT)
    expect(warn.mock.calls).toEqual([['Preview never became ready', { view: '/stations', error: 'Error: TimeoutError: Waiting failed: 25000ms exceeded' }]])
    expect([...stored.keys()]).toEqual(['https://ctbk.dev/og.jpg?view=%2Fstations'])
    expect(fields(await servePublicPage(request, env, ctx))).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=300', partial: '1', fallback: null, served: 'hit' })
    expect(capture.launch).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
  test('serves the site card, uncached, when a capture fails', async () => {
    const { env, ctx, stored, pending } = runtime()
    capture.launch.mockRejectedValue(new Error('Unable to create new browser: code: 429'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await servePublicPage(new Request('https://ctbk.dev/og.jpg?view=%2F'), env, ctx)
    await Promise.all(pending)
    expect(fields(response)).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=60', partial: null, fallback: 'error', served: null })
    expect(await bytes(response)).toEqual(CARD)
    expect(error.mock.calls).toEqual([['Public page preview failed', { view: '/', error: 'Error: Unable to create new browser: code: 429' }]])
    expect([...stored.keys()]).toEqual([])
    error.mockRestore()
  })
  test('limits cold capture work without launching a browser', async () => {
    const { env, ctx, stored, limit } = runtime()
    limit.mockResolvedValue({ success: false })
    const response = await servePublicPage(new Request('https://ctbk.dev/og.jpg?view=%2Fstations'), env, ctx)
    expect(fields(response)).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=60', partial: null, fallback: 'rate-limited', served: null })
    expect(await bytes(response)).toEqual(CARD)
    expect([...stored.keys()]).toEqual([])
    expect(capture.launch).toHaveBeenCalledTimes(0)
  })
  test('serves the site card while two cold captures are already running', async () => {
    const { env, ctx } = runtime()
    let release!: () => void
    const launched = new Promise<void>((resolve) => { release = resolve })
    capture.launch.mockImplementation(async () => { await launched; return browser() })
    const running = ['%2Fstations', '%2Fpipeline'].map(view => servePublicPage(new Request(`https://ctbk.dev/og.jpg?view=${view}`), env, ctx))
    await vi.waitFor(() => expect(capture.launch).toHaveBeenCalledTimes(2))
    const busy = await servePublicPage(new Request('https://ctbk.dev/og.jpg?view=%2Fhealth'), env, ctx)
    expect(fields(busy)).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=60', partial: null, fallback: 'busy', served: null })
    release()
    expect((await Promise.all(running)).map(fields)).toEqual(Array.from({ length: 2 }, () => ({ status: 200, type: 'image/jpeg', cache: 'public, max-age=3600', partial: null, fallback: null, served: 'miss' })))
  })
  test('serves a fresh stored capture with the route TTL, even if the cache inflated it, on GET and HEAD', async () => {
    const { env, ctx, stored } = runtime()
    stored.set('https://ctbk.dev/og.jpg?view=%2Fhealth', storedCapture(SHOT, { captured: new Date(7200000 - 299000).toISOString() }))
    const request = new Request('https://ctbk.dev/og.jpg?view=%2Fhealth')
    const get = await servePublicPage(request, env, ctx)
    const head = await servePublicPage(new Request(request, { method: 'HEAD' }), env, ctx)
    expect({ get: { ...fields(get), bytes: await bytes(get) }, head: { ...fields(head), text: await head.text() } }).toEqual({
      get: { status: 200, type: 'image/jpeg', cache: 'public, max-age=300', partial: null, fallback: null, served: 'hit', bytes: SHOT },
      head: { status: 200, type: 'image/jpeg', cache: 'public, max-age=300', partial: null, fallback: null, served: 'hit', text: '' },
    })
    expect(capture.launch).toHaveBeenCalledTimes(0)
  })
  test.each([
    ['from an older deploy', { version: 'version-0' }],
    ['past its TTL', { captured: new Date(7200000 - 300000).toISOString() }],
    ['partial, past the partial TTL', { partial: true, captured: new Date(0).toISOString() }],
  ])('re-captures a stored capture %s, serving and storing the fresh one', async (_, stale) => {
    const { env, ctx, stored, pending } = runtime()
    stored.set('https://ctbk.dev/og.jpg?view=%2Fhealth', storedCapture(CARD, stale))
    const request = new Request('https://ctbk.dev/og.jpg?view=%2Fhealth')
    const first = await servePublicPage(request, env, ctx)
    await Promise.all(pending)
    expect({ ...fields(first), bytes: await bytes(first) }).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=300', partial: null, fallback: null, served: 'miss', bytes: SHOT })
    const next = await servePublicPage(request, env, ctx)
    expect({ ...fields(next), bytes: await bytes(next) }).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=300', partial: null, fallback: null, served: 'hit', bytes: SHOT })
    expect(capture.launch).toHaveBeenCalledTimes(1)
  })
  test('serves the stored capture when the fresh one misses its deadline, and stores the fresh one when it lands', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(7200000)
    const { env, ctx, stored, pending } = runtime()
    stored.set('https://ctbk.dev/og.jpg?view=%2Fhealth', storedCapture(CARD, { version: 'version-0' }))
    let release!: () => void
    const launched = new Promise<void>((resolve) => { release = resolve })
    capture.launch.mockImplementation(async () => { await launched; return browser() })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const request = new Request('https://ctbk.dev/og.jpg?view=%2Fhealth')
    const serving = servePublicPage(request, env, ctx)
    await vi.advanceTimersByTimeAsync(10000)
    const first = await serving
    expect({ ...fields(first), stale: first.headers.get('x-preview-stale'), bytes: await bytes(first) }).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=60', partial: null, fallback: null, served: 'stale', stale: 'slow', bytes: CARD })
    expect(warn.mock.calls).toEqual([['Preview capture missed its deadline; serving the stored one', { view: '/health', deadlineMs: 10000 }]])
    release()
    await Promise.all(pending)
    const next = await servePublicPage(request, env, ctx)
    expect({ served: next.headers.get('x-preview-cache'), bytes: await bytes(next) }).toEqual({ served: 'hit', bytes: SHOT })
    warn.mockRestore()
  })
  test('serves the stored capture, not the site card, when the fresh one fails', async () => {
    const { env, ctx, stored, pending } = runtime()
    stored.set('https://ctbk.dev/og.jpg?view=%2Fhealth', storedCapture(CARD, { version: 'version-0' }))
    capture.launch.mockRejectedValue(new Error('Unable to create new browser: code: 429'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const first = await servePublicPage(new Request('https://ctbk.dev/og.jpg?view=%2Fhealth'), env, ctx)
    await Promise.all(pending)
    expect({ ...fields(first), stale: first.headers.get('x-preview-stale'), bytes: await bytes(first) }).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=60', partial: null, fallback: null, served: 'stale', stale: 'error', bytes: CARD })
    expect(error.mock.calls).toEqual([['Public page preview failed', { view: '/health', error: 'Error: Unable to create new browser: code: 429' }]])
    expect(await bytes(stored.get('https://ctbk.dev/og.jpg?view=%2Fhealth')!.clone())).toEqual(CARD)
    error.mockRestore()
  })
})
