/** Pure parts of the chart image export (`PlotDownload`). */
import type { Layout } from 'plotly.js'

export const slug = (s: string) => s.toLowerCase().replace(/%/g, 'pct').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

/** Title, credit and background colors of an exported or shared chart image. */
export const exportPalette = (isDark: boolean) => ({
  fg: isDark ? '#e0e0e0' : '#222',
  muted: isDark ? '#a8a8a8' : '#666',
  bg: isDark ? '#1a1a1a' : '#ffffff',
})

/** The line under an exported chart's title: its filters, and the site. */
export const exportCredit = (subtitle?: string) => [subtitle, 'ctbk.dev'].filter(Boolean).join(' · ')

/** The figure as exported: on-screen data and layout, plus a title block and a solid background. */
export function exportLayout(layout: Partial<Layout>, { title, subtitle, isDark }: { title: string, subtitle?: string, isDark: boolean }): Partial<Layout> {
  const { fg, muted, bg } = exportPalette(isDark)
  const credit = exportCredit(subtitle)
  return {
    ...layout,
    title: {
      text: `${title}<br><span style="font-size: 15px; color: ${muted}">${credit}</span>`,
      x: 0.5, xanchor: 'center', y: 0.97, yanchor: 'top',
      font: { size: 24, color: fg },
    },
    margin: { ...layout.margin, t: 90 },
    paper_bgcolor: bg,
    plot_bgcolor: bg,
  }
}
