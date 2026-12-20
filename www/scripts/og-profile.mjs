#!/usr/bin/env node
/**
 * Time a page-preview capture, phase by phase, in a local Chromium: the same
 * steps `render()` (`server/page-previews.ts`) runs in Cloudflare Browser
 * Rendering, minus the browser launch. Also lists the slowest requests, so a
 * slow phase can be traced to the fetch behind it.
 *
 *   node scripts/og-profile.mjs https://ctbk.dev [view ...]   # default views: / /stations
 *   NO_WEBGL=1 node scripts/og-profile.mjs ...                 # as CF's renderer (no WebGL)
 */
import { chromium } from '@playwright/test'

const [origin, ...args] = process.argv.slice(2)
if (!origin) {
  console.error('usage: og-profile.mjs <origin> [view ...]')
  process.exit(2)
}
const views = args.length ? args : ['/', '/stations']
const launchArgs = process.env.NO_WEBGL ? ['--disable-webgl', '--disable-webgl2', '--disable-3d-apis'] : []

function captureUrl(view) {
  const url = new URL(view, origin)
  url.searchParams.set('__og', '1')
  if (url.pathname === '/' || url.pathname === '/v2') url.searchParams.set('screenshot', '')
  return url.href
}

const browser = await chromium.launch({ args: launchArgs })
try {
  for (const view of views) {
    const context = await browser.newContext({ viewport: { width: 1200, height: 630 } })
    const page = await context.newPage()
    const marks = []
    const t0 = performance.now()
    const mark = (name) => marks.push([name, performance.now() - t0])
    await page.goto(captureUrl(view), { waitUntil: 'networkidle', timeout: 60000 })
    mark('goto (network idle)')
    await page.waitForFunction(() => document.documentElement.dataset.ogReady === 'true', undefined, { timeout: 30000 })
      .then(() => mark('ogReady'), () => mark('ogReady TIMEOUT'))
    await page.waitForLoadState('networkidle')
    mark('network idle again')
    await page.evaluate(async () => { await document.fonts.ready })
    await page.screenshot({ type: 'jpeg', quality: 85 })
    mark('screenshot')
    const nav = await page.evaluate(() => {
      const [n] = performance.getEntriesByType('navigation')
      const resources = performance.getEntriesByType('resource')
        .map(r => ({ url: r.name, start: r.startTime, end: r.responseEnd, kb: r.transferSize / 1024 }))
        .sort((a, b) => (b.end - b.start) - (a.end - a.start))
      return { html: n.responseEnd, dcl: n.domContentLoadedEventEnd, load: n.loadEventEnd, resources }
    })
    console.log(`\n${view}  (${captureUrl(view)})`)
    console.log(`  html ${nav.html.toFixed(0)}ms · DOMContentLoaded ${nav.dcl.toFixed(0)}ms · load ${nav.load.toFixed(0)}ms`)
    for (const [name, at] of marks) console.log(`  ${name.padEnd(22)} ${at.toFixed(0).padStart(6)}ms`)
    const total = nav.resources.reduce((sum, r) => sum + r.kb, 0)
    console.log(`  ${nav.resources.length} requests, ${total.toFixed(0)} KB transferred; slowest:`)
    for (const r of nav.resources.slice(0, 8)) {
      console.log(`    ${r.start.toFixed(0).padStart(6)} → ${r.end.toFixed(0).padStart(6)}ms ${r.kb.toFixed(0).padStart(6)} KB  ${r.url.slice(0, 110)}`)
    }
    await context.close()
  }
} finally {
  await browser.close()
}
