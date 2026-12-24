import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { captureView, imageUrl, previewTitle, publicView, PUBLIC_PAGES } from './pagePreview'
import { renameLegacySection } from './pageSections'

describe('public page previews', () => {
  test('canonicalizes visual state while removing auth, export jobs, and arbitrary backend URLs', () => {
    expect(publicView(new URL('https://ctbk.dev/?r=jh&p=states&api=dev&token=private&job=123&s=b'))?.href).toBe('https://ctbk.dev/?api=dev&p=states&r=jh&s=b')
    expect(publicView(new URL('https://ctbk.dev/admin/sessions'))).toBeNull()
    expect(publicView(new URL('https://ctbk.dev/__movies/jobs/123'))).toBeNull()
    expect(publicView(new URL('https://ctbk.dev/stations?m=2609&network=1'))?.href).toBe('https://ctbk.dev/stations?m=2609&network=1')
    expect(publicView(new URL('https://ctbk.dev/stations?api=1&pr=2h'))?.href).toBe('https://ctbk.dev/stations?api=&pr=2h')
    expect(publicView(new URL('https://ctbk.dev/?api=https://example.com&backend=https://example.com'))?.href).toBe('https://ctbk.dev/')
    expect(publicView(new URL('https://ctbk.dev/?api=prod&api=dev'))?.href).toBe('https://ctbk.dev/?api=prod')
    expect(publicView(new URL('https://ctbk.dev/?mapSel=JC014&mapLl=40.724-74.04+14&p=map&s=b&r=jh'))?.href).toBe('https://ctbk.dev/?mapLl=40.724-74.04+14&mapSel=JC014&p=map&r=jh&s=b')
  })
  test('includes section, filters, deploy version and refresh hour in the image URL', () => {
    const view = publicView(new URL('https://ctbk.dev/?s=b&p=states'))!
    expect(imageUrl(view, 'abc', 7200000).href).toBe('https://ctbk.dev/og.jpg?view=%2F%3Fp%3Dstates%26s%3Db&v=abc&at=2')
    expect(previewTitle(view)).toBe('Citi Bike station states')
  })
  test('draws the homepage chart as a share card, and captures every other view', () => {
    const views = ['https://ctbk.dev/', 'https://ctbk.dev/v2?s=b', 'https://ctbk.dev/?p=plot&y=m', 'https://ctbk.dev/?p=map', 'https://ctbk.dev/stations']
    expect(views.map(href => imageUrl(publicView(new URL(href))!, 'abc', 7200000).href)).toEqual([
      'https://ctbk.dev/og.png?view=%2F&v=abc&at=2',
      'https://ctbk.dev/og.png?view=%2Fv2%3Fs%3Db&v=abc&at=2',
      'https://ctbk.dev/og.png?view=%2F%3Fp%3Dplot%26y%3Dm&v=abc&at=2',
      'https://ctbk.dev/og.jpg?view=%2F%3Fp%3Dmap&v=abc&at=2',
      'https://ctbk.dev/og.jpg?view=%2Fstations&v=abc&at=2',
    ])
  })
  test('keeps only a light theme, since dark is the default', () => {
    const views = ['/?lm&y=m', '/?dm&y=m', '/?sys&y=m', '/?theme=light&y=m', '/?theme=dark&y=m', '/?y=m']
    expect(views.map(path => publicView(new URL(path, 'https://ctbk.dev'))!.search)).toEqual(['?lm=&y=m', '?y=m', '?y=m', '?lm=&y=m', '?y=m', '?y=m'])
  })
  test('movie preview captures its public renderer and preserves viewport and clip', () => {
    expect(captureView(new URL('https://ctbk.dev/movie?anim&clip=260929T04-260930T04&ll=40.7,-74,12')).href).toBe('https://ctbk.dev/movie?anim=&clip=260929T04-260930T04&ll=40.7%2C-74%2C12&__og=1')
  })
  test('long public pages preserve valid plot sections and range filters while rejecting unknown anchors', () => {
    const views = [
      'https://ctbk.dev/health?p=feed&dm',
      'https://ctbk.dev/health/feed?p=intervals&from=2026-10-18&to=2026-10-19&wide',
      'https://ctbk.dev/pipeline?p=serving',
      'https://ctbk.dev/s/Columbus%2BDrive?p=trips&ts=b',
      'https://ctbk.dev/stations/JC014?p=states',
      'https://ctbk.dev/health?p=not-a-section',
      'https://ctbk.dev/changes?k=mc&lm#2026-12',
    ].map(href => publicView(new URL(href))!)
    expect(views.map(view => ({ path: view.pathname, query: view.search, title: previewTitle(view) }))).toEqual([
      { path: '/health', query: '?p=feed', title: 'Citi Bike health · Feed coverage' },
      { path: '/health/feed', query: '?from=2026-10-18&p=intervals&to=2026-10-19&wide=', title: 'Citi Bike health · Update intervals' },
      { path: '/pipeline', query: '?p=serving', title: 'Citi Bike data pipeline · Serving' },
      { path: '/s/Columbus%2BDrive', query: '?p=trips&ts=b', title: 'Citi Bike station details · Monthly trips' },
      { path: '/stations/JC014', query: '?p=states', title: 'Citi Bike station details · Station state' },
      { path: '/health', query: '', title: 'Citi Bike feed and pipeline health' },
      { path: '/changes', query: '?k=mc&lm=', title: 'Citi Bike station changes' },
    ])
  })
  test('reads links from before the section param was renamed `p`', () => {
    const views = ['https://ctbk.dev/?section=map&s=b', 'https://ctbk.dev/pipeline?lm&section=serving', 'https://ctbk.dev/health?section=not-a-section']
    expect(views.map(href => publicView(new URL(href))!.search)).toEqual(['?p=map&s=b', '?lm=&p=serving', ''])
    expect(['?section=map', '?dm&section=feed&y=m', '?section', '?y=m&p=map', '?sections=x', '?xsection=1'].map(renameLegacySection)).toEqual([
      '?p=map', '?dm&p=feed&y=m', '?p', null, null, null,
    ])
  })
  test('`wrangler.jsonc` routes every public page (and its preview images) to the worker, in both environments', () => {
    const text = readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8')
    const config = JSON.parse(text.split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n'))
    const expected = [...PUBLIC_PAGES, '/stations/*', '/s/*', '/og.jpg', '/og.png'].sort()
    expect([config.assets.run_worker_first.toSorted(), config.env.dev.assets.run_worker_first.toSorted()]).toEqual([expected, expected])
  })
})
