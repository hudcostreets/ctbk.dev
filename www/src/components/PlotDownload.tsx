/** Download-icon menu for a Plotly chart: download the current view as
 *  PNG/SVG, rendered client-side from the live figure (title + subtitle baked
 *  in, page controls left out), or copy a link to the view's server-rendered
 *  preview (the image link unfurlers show). Absent from captures. */
import {
  autoUpdate, flip, FloatingPortal, offset, shift,
  useClick, useDismiss, useFloating, useInteractions, useRole,
} from '@floating-ui/react'
import { usePlotlyLoader } from 'pltly/react'
import { figureOf, type Layout } from 'pltly/svg'
import { useState, type RefObject } from 'react'
import { MdOutlineFileDownload } from 'react-icons/md'
import { useCaptureMode } from './OgCapture'
import css from './PlotDownload.module.css'
import { exportLayout, slug } from '../chart/exportImage'
import { useTheme } from '../contexts/ThemeContext'
import { imagePath, publicView } from '../lib/pagePreview'
import type { PlotlyHTMLElement } from 'plotly.js'

export const SIZES = [
  { id: 'social', label: 'Social card', width: 1200, height: 630 },
  { id: 'wide', label: 'Wide', width: 1600, height: 900 },
  { id: 'square', label: 'Square', width: 1200, height: 1200 },
] as const
type SizeId = typeof SIZES[number]['id']
type Format = 'png' | 'svg'

const PREVIEW_HOSTS = new Set(['ctbk.dev', 'dev.ctbk.dev'])

export function PlotDownload({ plotRef, title, subtitle }: { plotRef: RefObject<HTMLDivElement>, title: string, subtitle?: string }) {
  const capture = useCaptureMode()
  const [open, setOpen] = useState(false)
  const [size, setSize] = useState<SizeId>('social')
  const [format, setFormat] = useState<Format>('png')
  const [status, setStatus] = useState<string | null>(null)
  const loader = usePlotlyLoader()
  const { actualTheme } = useTheme()
  const { refs, floatingStyles, context } = useFloating({
    open, onOpenChange: setOpen, placement: 'bottom-end',
    middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 })],
    whileElementsMounted: autoUpdate,
  })
  const { getReferenceProps, getFloatingProps } = useInteractions([useClick(context), useDismiss(context), useRole(context, { role: 'dialog' })])

  async function download() {
    const { width, height } = SIZES.find(s => s.id === size)!
    const opts = { format, width, height, scale: format === 'png' ? 2 : 1 }
    const exported = (layout: Layout) => exportLayout(layout, { title, subtitle, isDark: actualTheme === 'dark' })
    let url: string
    const gd = plotRef.current?.querySelector<PlotlyHTMLElement>('.js-plotly-plot')
    if (gd) {
      // `?flag.plotBackend=plotly`
      if (!loader) throw new Error('Plot not rendered yet')
      const Plotly = await loader()
      const layout = exported(gd.layout as unknown as Layout) as unknown as PlotlyHTMLElement['layout']
      url = await Plotly.toImage({ data: gd.data, layout }, opts)
    } else {
      const figure = figureOf(plotRef.current)
      if (!figure) throw new Error('Plot not rendered yet')
      const { toImage } = await import('pltly/svg/static')  // keeps react-dom/server out of the main chunk
      url = await toImage({ ...figure, layout: exported(figure.layout) }, opts)
    }
    const a = document.createElement('a')
    a.href = url
    a.download = `ctbk-${slug([title, subtitle].filter(Boolean).join(' '))}.${format}`
    a.click()
    setStatus('Downloaded')
  }

  async function copyLink() {
    const view = publicView(new URL(location.href))
    if (!view) throw new Error(`No public preview for ${location.pathname}`)
    const origin = PREVIEW_HOSTS.has(location.hostname) ? location.origin : 'https://ctbk.dev'
    const href = new URL(imagePath(view), origin)
    href.searchParams.set('view', view.pathname + view.search)
    await navigator.clipboard.writeText(href.href)
    setStatus('Image link copied')
  }

  const run = (fn: () => Promise<void>) => () => {
    setStatus('…')
    fn().catch((e: unknown) => setStatus(`Failed: ${e instanceof Error ? e.message : String(e)}`))
  }

  if (capture) return null
  return (
    <>
      <button type="button" ref={refs.setReference} className={css.trigger} aria-label="Download or share this chart" {...getReferenceProps()}>
        <MdOutlineFileDownload aria-hidden />
      </button>
      {open && (
        <FloatingPortal>
          <div ref={refs.setFloating} style={floatingStyles} className={css.menu} {...getFloatingProps()}>
            <fieldset>
              <legend>Size</legend>
              {SIZES.map(s => (
                <label key={s.id}>
                  <input type="radio" name="plot-dl-size" checked={size === s.id} onChange={() => setSize(s.id)} />
                  {s.label} <span className={css.dim}>{s.width}×{s.height}</span>
                </label>
              ))}
            </fieldset>
            <fieldset>
              <legend>Format</legend>
              {(['png', 'svg'] as const).map(f => (
                <label key={f}>
                  <input type="radio" name="plot-dl-format" checked={format === f} onChange={() => setFormat(f)} />
                  {f.toUpperCase()}
                </label>
              ))}
            </fieldset>
            <div className={css.actions}>
              <button type="button" className={css.primary} onClick={run(download)}>Download</button>
              <button type="button" onClick={run(copyLink)}>Copy image link</button>
            </div>
            <p className={css.note}>Uses the current theme and filters. The link is the server-rendered preview shown when this page is shared.</p>
            {status && <p className={css.status} role="status">{status}</p>}
          </div>
        </FloatingPortal>
      )}
    </>
  )
}
