/**
 * Every ctbk chart's `<Plot>`: pltly's SVG renderer, with `strict` on, so an attribute it can't draw throws instead of
 * silently dropping. Its `data` / `layout` are typed by the SVG schema (`pltly/svg`'s `Trace` / `Layout`), so the
 * compiler catches most of what strict mode would.
 */
import { SvgBackend, type SvgBackendProps } from 'pltly/react/svg'

export function Plot(props: SvgBackendProps) {
  return <SvgBackend {...props} />
}
