/**
 * Every ctbk chart's `<Plot>`: pltly's SVG renderer, with `strict` on, so an attribute it can't draw throws instead of
 * silently dropping. The `plotBackend` flag (`?flag.plotBackend=plotly`, or the flags panel) renders with plotly.js
 * instead, for side-by-side review until plotly.js is removed (`specs/pltly-svg-migration.md`).
 */
import { Plot as PltlyPlot, type PlotProps } from 'pltly/react'
import { SvgBackend } from 'pltly/react/svg'
import { useFlag } from '../contexts/FlagsContext'

export function Plot(props: Omit<PlotProps, 'backend'>) {
  const backend = useFlag('plotBackend')
  return <PltlyPlot {...props} backend={backend === 'plotly' ? 'plotly' : SvgBackend} />
}
