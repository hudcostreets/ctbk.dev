#!/usr/bin/env node
/**
 * Link-preview check: for each view, read the page's `og:image` and require a
 * real 1200x630 JPEG capture, not the fallback site card (`x-preview-fallback`)
 * nor a capture that never reached `ogReady` (`x-preview-partial`), nor an
 * older stored one standing in for a fresh capture that failed or was slow
 * (`x-preview-cache: stale`; retried until the fresh one lands), nor one taken
 * by an earlier deploy. Runs after each www deploy, which also warms the new
 * deploy's previews.
 *
 *   node scripts/og-smoke.mjs https://ctbk.dev [view ...]   # default views: / /stations
 */
const [origin, ...args] = process.argv.slice(2)
if (!origin) {
  console.error('usage: og-smoke.mjs <origin> [view ...]')
  process.exit(2)
}
const views = args.length ? args : ['/', '/stations']
const headers = { 'user-agent': 'ctbk-og-smoke' }
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** Width/height from a JPEG's first SOFn frame header, or null if not a JPEG. */
function jpegSize(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return null
  let i = 2
  while (i + 9 < buf.length && buf[i] === 0xff) {
    const marker = buf[i + 1]
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) }
    }
    i += 2 + buf.readUInt16BE(i + 2)
  }
  return null
}

async function check(view) {
  const page = await fetch(new URL(view, origin), { headers })
  const html = await page.text()
  const image = html.match(/<meta property="og:image" content="([^"]+)"/)?.[1]?.replaceAll('&amp;', '&')
  if (!image) return `no og:image (page ${page.status})`
  const start = Date.now()
  const response = await fetch(image, { headers, signal: AbortSignal.timeout(90000) })
  const buf = Buffer.from(await response.arrayBuffer())
  const secs = ((Date.now() - start) / 1000).toFixed(1)
  const type = response.headers.get('content-type')
  const fallback = response.headers.get('x-preview-fallback')
  const served = response.headers.get('x-preview-cache')
  const version = response.headers.get('x-preview-version')
  const size = jpegSize(buf)
  const problems = [
    response.status !== 200 && `status ${response.status}`,
    type !== 'image/jpeg' && `content-type ${type}`,
    fallback && `fallback card (${fallback})`,
    response.headers.get('x-preview-partial') && 'captured before ogReady',
    served === 'stale' && `stale capture (${response.headers.get('x-preview-stale')})`,
    !fallback && version !== new URL(image).searchParams.get('v') && `captured by deploy ${version}`,
    !size ? 'not a JPEG' : (size.width !== 1200 || size.height !== 630) && `${size.width}x${size.height}`,
  ].filter(Boolean)
  const detail = `${image} (${secs}s, ${buf.length} bytes, ${served ?? 'uncached'}; capture: ${response.headers.get('x-preview-timing') ?? '-'})`
  // Busy, rate-limited and stale responses each clear on their own.
  if (problems.length) return { retry: ['busy', 'rate-limited'].includes(fallback) || served === 'stale', message: `${problems.join(', ')}: ${detail}` }
  console.log(`OK    ${view}  ${detail}`)
  return null
}

let failed = 0
for (const view of views) {
  let result = await check(view)
  for (let attempt = 1; result?.retry && attempt <= 6; attempt += 1) {
    console.log(`WAIT  ${view}  ${result.message}`)
    await sleep(10000)
    result = await check(view)
  }
  if (result) {
    failed += 1
    console.log(`FAIL  ${view}  ${result.message}`)
  }
}
process.exit(failed ? 1 : 0)
