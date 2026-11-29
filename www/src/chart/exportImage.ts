/** Pure parts of the chart image export (`PlotDownload`). */
import type { Layout } from 'plotly.js'

export const slug = (s: string) => s.toLowerCase().replace(/%/g, 'pct').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

/** The figure as exported: on-screen data and layout, plus a title block and a solid background. */
export function exportLayout(layout: Partial<Layout>, { title, subtitle, isDark }: { title: string, subtitle?: string, isDark: boolean }): Partial<Layout> {
  const fg = isDark ? '#e0e0e0' : '#222'
  const muted = isDark ? '#a8a8a8' : '#666'
  const bg = isDark ? '#1a1a1a' : '#ffffff'
  const credit = [subtitle, 'ctbk.dev'].filter(Boolean).join(' · ')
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
