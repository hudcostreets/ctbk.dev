#!/usr/bin/env node
/**
 * Link-preview check: for each view, read the page's `og:image` and require a
 * real 1200x630 image: the view's share card (`/og.png`, a PNG) or browser
 * capture (`/og.jpg`, a JPEG). Not the fallback site card
 * (`x-preview-fallback`), nor a capture standing in for a card that failed,
 * nor a capture that never reached `ogReady` (`x-preview-partial`), nor an
 * older stored one standing in for a fresh one that failed or was slow
 * (`x-preview-cache: stale`; retried until the fresh one lands), nor one made
 * by an earlier deploy (retried while the new deploy reaches every location:
 * the page can come from the new version and its preview from the old). Runs
 * after each www deploy, which also warms the new deploy's previews.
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

/** Width/height from a PNG's IHDR, or null if not a PNG. */
function pngSize(buf) {
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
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
  const card = new URL(image).pathname === '/og.png'
  const previous = !fallback && version !== new URL(image).searchParams.get('v')
  const size = type === 'image/png' ? pngSize(buf) : jpegSize(buf)
  const problems = [
    response.status !== 200 && `status ${response.status}`,
    !['image/jpeg', 'image/png'].includes(type) && `content-type ${type}`,
    card && type !== 'image/png' && !fallback && 'card fell back to the browser capture',
    fallback && `fallback card (${fallback})`,
    response.headers.get('x-preview-partial') && 'captured before ogReady',
    served === 'stale' && `stale capture (${response.headers.get('x-preview-stale')})`,
    previous && `captured by deploy ${version}`,
    !size ? `not a ${type === 'image/png' ? 'PNG' : 'JPEG'}` : (size.width !== 1200 || size.height !== 630) && `${size.width}x${size.height}`,
  ].filter(Boolean)
  const detail = `${image} (${secs}s, ${buf.length} bytes, ${served ?? 'uncached'}; ${card ? 'card' : 'capture'}: ${response.headers.get('x-preview-timing') ?? '-'})`
  // Busy, rate-limited, stale and previous-deploy responses each clear on their own.
  if (problems.length) return { retry: ['busy', 'rate-limited'].includes(fallback) || served === 'stale' || previous, message: `${problems.join(', ')}: ${detail}` }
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
