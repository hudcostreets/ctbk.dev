import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
const capture = vi.hoisted(() => ({ goto: vi.fn(), screenshot: vi.fn(), close: vi.fn(), launch: vi.fn(), waitForFunction: vi.fn(), waitForNetworkIdle: vi.fn(), on: vi.fn() }))
vi.mock('@cloudflare/puppeteer', () => ({ default: { launch: capture.launch } }))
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
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

const browser = () => ({ close: capture.close, newPage: async () => ({
  goto: capture.goto, screenshot: capture.screenshot,
  setViewport: vi.fn(), setJavaScriptEnabled: vi.fn(), waitForFunction: capture.waitForFunction, waitForNetworkIdle: capture.waitForNetworkIdle, evaluate: vi.fn(), on: capture.on,
}) })
const CARD = [255, 216, 0, 1]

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
})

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
  test('captures the real sanitized view once and caches by canonical state and current deploy', async () => {
    const { env, ctx, stored, pending, limit } = runtime()
    const request = new Request('https://ctbk.dev/og.jpg?view=%2F%3Fr%3Djh%26s%3Db%26job%3Dprivate&v=caller-cache-bust', { headers: { cookie: 'private-session=value' } })
    const response = await servePublicPage(request, env, ctx)
    await Promise.all(pending)
    expect({ status: response.status, type: response.headers.get('content-type'), bytes: [...new Uint8Array(await response.arrayBuffer())] }).toEqual({ status: 200, type: 'image/jpeg', bytes: [255, 216, 255, 217] })
    expect(capture.goto.mock.calls.map(([url]) => url)).toEqual(['https://ctbk.dev/?r=jh&s=b&__og=1&screenshot='])
    expect([...stored.keys()]).toEqual(['https://ctbk.dev/og.jpg?view=%2F%3Fr%3Djh%26s%3Db&v=version-a&at=2'])
    const cached = await servePublicPage(request, env, ctx)
    expect([...new Uint8Array(await cached.arrayBuffer())]).toEqual([255, 216, 255, 217])
    expect(capture.launch).toHaveBeenCalledTimes(1)
    expect(capture.close).toHaveBeenCalledTimes(1)
    expect(limit.mock.calls).toEqual([[{ key: 'public-capture' }]])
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
    expect(fields(response)).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=300', partial: '1', fallback: null })
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([255, 216, 255, 217])
    expect(warn.mock.calls).toEqual([['Preview never became ready', { view: '/stations', error: 'Error: TimeoutError: Waiting failed: 25000ms exceeded' }]])
    expect([...stored.keys()]).toEqual(['https://ctbk.dev/og.jpg?view=%2Fstations&v=version-a&at=2'])
    expect(fields(await servePublicPage(request, env, ctx))).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=300', partial: '1', fallback: null })
    expect(capture.launch).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
  test('serves the site card, uncached, when a capture fails', async () => {
    const { env, ctx, stored, pending } = runtime()
    capture.launch.mockRejectedValue(new Error('Unable to create new browser: code: 429'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const response = await servePublicPage(new Request('https://ctbk.dev/og.jpg?view=%2F'), env, ctx)
    await Promise.all(pending)
    expect(fields(response)).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=60', partial: null, fallback: 'error' })
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual(CARD)
    expect(error.mock.calls).toEqual([['Public page preview failed', { view: '/', error: 'Error: Unable to create new browser: code: 429' }]])
    expect([...stored.keys()]).toEqual([])
    error.mockRestore()
  })
  test('limits cold capture work without launching a browser', async () => {
    const { env, ctx, stored, limit } = runtime()
    limit.mockResolvedValue({ success: false })
    const response = await servePublicPage(new Request('https://ctbk.dev/og.jpg?view=%2Fstations'), env, ctx)
    expect(fields(response)).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=60', partial: null, fallback: 'rate-limited' })
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual(CARD)
    expect([...stored.keys()]).toEqual([])
    expect(capture.launch).toHaveBeenCalledTimes(0)
  })
  test('serves the site card while two cold captures are already running', async () => {
    const { env, ctx } = runtime()
    let release!: () => void
    const launched = new Promise<void>((resolve) => { release = resolve })
    capture.launch.mockImplementation(async () => { await launched; return browser() })
    const running = ['%2Fstations', '%2Fhealth'].map(view => servePublicPage(new Request(`https://ctbk.dev/og.jpg?view=${view}`), env, ctx))
    await vi.waitFor(() => expect(capture.launch).toHaveBeenCalledTimes(2))
    const busy = await servePublicPage(new Request('https://ctbk.dev/og.jpg?view=%2Fpipeline'), env, ctx)
    expect(fields(busy)).toEqual({ status: 200, type: 'image/jpeg', cache: 'public, max-age=60', partial: null, fallback: 'busy' })
    release()
    expect((await Promise.all(running)).map(fields)).toEqual(Array.from({ length: 2 }, () => ({ status: 200, type: 'image/jpeg', cache: expect.stringMatching(/^public, max-age=\d+$/), partial: null, fallback: null })))
  })
  test('restores route freshness on cache hits and HEAD when the cache inflates Browser TTL', async () => {
    const { env, ctx, stored } = runtime()
    stored.set('https://ctbk.dev/og.jpg?view=%2Fhealth&v=version-a&at=24', new Response(new Uint8Array([255, 216, 255, 217]), { headers: { 'cache-control': 'public, max-age=14400', 'content-type': 'image/jpeg' } }))
    const request = new Request('https://ctbk.dev/og.jpg?view=%2Fhealth')
    const get = await servePublicPage(request, env, ctx)
    const head = await servePublicPage(new Request(request, { method: 'HEAD' }), env, ctx)
    expect({ get: { status: get.status, cache: get.headers.get('cache-control'), bytes: [...new Uint8Array(await get.arrayBuffer())] }, head: { status: head.status, cache: head.headers.get('cache-control'), text: await head.text() } }).toEqual({ get: { status: 200, cache: 'public, max-age=300', bytes: [255, 216, 255, 217] }, head: { status: 200, cache: 'public, max-age=300', text: '' } })
    expect(capture.launch).toHaveBeenCalledTimes(0)
  })
})
