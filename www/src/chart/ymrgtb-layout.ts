/**
 * Pure layout builder for the ymrgtb charts (used by Home + StationDetail).
 */
import { noteLayers } from 'pltly/plotly'
import { inactiveNotes, spanText, type InactiveSpan } from './inactive'
import { monthToDate } from './ymrgtb-traces'
import type { Layout } from 'pltly/svg'

export interface BuildLayoutConfig {
  /** Visible months (YYYY-MM strings). */
  months: string[]
  /** Stretches with no rides at all, shaded + labeled. */
  inactive?: InactiveSpan[]
  /** Estimated plot width in px (for tick-density heuristic). */
  plotWidth: number
  /** Show stack percents on y-axis (0–100%). */
  stackPercents: boolean
  /** Show the legend. */
  showLegend: boolean
  /** Theme colors. */
  tickcolor: string
  gridcolor: string
  /** True when rendering on a dark background (controls hoverlabel palette). */
  isDark: boolean
  /** Any string that uniquely IDs the plot state; a change resets pans and zooms. */
  uiRevision: string
  /** Optional per-yaxis uirevision. Bump on data-affecting changes (filter
   *  toggles) to force y-axis autorange recompute without resetting other
   *  preserved UI state (legend toggles). Falls through to `uiRevision`. */
  yAxisRevision?: string
}

const HALF_MONTH_MS = 15 * 24 * 60 * 60 * 1000

/** The x range showing `months` (YYYY-MM strings), half a month past each end so the end bars show whole. */
export function monthsXRange(months: string[]): [Date, Date] | undefined {
  if (months.length === 0) return undefined
  return [
    new Date(monthToDate(months[0]).getTime() - HALF_MONTH_MS),
    new Date(monthToDate(months[months.length - 1]).getTime() + HALF_MONTH_MS),
  ]
}

export function buildLayout(cfg: BuildLayoutConfig): Partial<Layout> {
  const {
    months, inactive = [], plotWidth, stackPercents, showLegend,
    tickcolor, gridcolor, isDark, uiRevision, yAxisRevision,
  } = cfg

  // Adaptive tick intervals based on date range AND viewport width
  const totalMonths = months.length
  const maxTicks = Math.floor((plotWidth * 0.9) / 50)
  const quarterlyTicks = Math.ceil(totalMonths / 3)
  const semiAnnualTicks = Math.ceil(totalMonths / 6)

  let tickDtick: string
  let tickAxisFormat: string
  let tickFormat: 'monthly' | 'quarterly' | 'semiannual' | 'annual'

  if (totalMonths <= maxTicks) {
    tickFormat = 'monthly'
    tickDtick = 'M1'
    tickAxisFormat = "%b '%y"
  } else if (quarterlyTicks <= maxTicks && totalMonths <= 60) {
    tickFormat = 'quarterly'
    tickDtick = 'M3'
    tickAxisFormat = "%b '%y"
  } else if (semiAnnualTicks <= maxTicks && totalMonths <= 144) {
    tickFormat = 'semiannual'
    tickDtick = 'M6'
    tickAxisFormat = "%b '%y"
  } else {
    tickFormat = 'annual'
    tickDtick = 'M12'
    tickAxisFormat = "'%y"
  }

  const xAxisRange = monthsXRange(months)

  // Outages: pltly's plot notes, a tinted band with a ⓘ at its top right. Details show on hover: the marker's own
  // hovertext, and an `inactive` line in the unified hoverbox (see `buildTraces`).
  const shown = inactive.filter(({ from, to }) => months.length && to.slice(0, 7) >= months[0] && from.slice(0, 7) <= months[months.length - 1])
  const hoverlabel = { bgcolor: isDark ? 'rgba(32,32,36,0.95)' : 'rgba(255,255,255,0.95)', font: { color: tickcolor } }
  const notes = noteLayers(inactiveNotes(shown), {
    period: 'month', dark: isDark, xRange: xAxisRange,
    hovertext: ({ span }) => `<b>Station inactive</b>: ${spanText(span)}.<br>Citi Bike's own trip data has none starting or ending here<br>(out of service; not a gap in this site's data).`,
  })

  return {
    shapes: notes.shapes,
    annotations: notes.annotations.map((a) => ({ ...a, hoverlabel })),
    barmode: 'stack',
    bargap: 0,
    dragmode: 'pan',
    uirevision: uiRevision,
    showlegend: showLegend,
    hovermode: 'x unified',
    hoverlabel: {
      bgcolor: isDark ? 'rgba(32,32,36,0.95)' : 'rgba(255,255,255,0.95)',
      bordercolor: isDark ? 'rgba(255,255,255,0.25)' : 'rgba(0,0,0,0.25)',
      font: { color: tickcolor },
    },
    legend: {
      x: 0.5,
      xanchor: 'center',
      yanchor: 'top',
      orientation: 'h',
      traceorder: 'normal',
      font: { color: tickcolor },
    },
    xaxis: {
      type: 'date',
      range: xAxisRange,
      tickfont: { size: 12, color: tickcolor },
      title: { font: { size: 14 } },
      tickangle: -45,
      dtick: tickDtick,
      tick0: '2013-01-01',
      tickformat: tickAxisFormat,
      gridcolor,
      hoverformat: "%b '%y",
    },
    yaxis: {
      automargin: true,
      gridcolor,
      tickfont: { size: 14, color: tickcolor },
      title: { font: { size: 14 } },
      tickformat: stackPercents ? '.0%' : undefined,
      range: stackPercents ? [0, 1.01] : undefined,
      fixedrange: true,
      ...(yAxisRevision !== undefined ? { uirevision: yAxisRevision } : {}),
    },
    paper_bgcolor: 'rgba(0,0,0,0)',
    plot_bgcolor: 'rgba(0,0,0,0)',
    // Room for the edge tick labels (top "100%", the last rotated x label),
    // which would otherwise cross the plot div's edge.
    margin: { t: 10, r: 18, b: tickFormat === 'annual' ? 40 : 70, l: 0 },
  }
}
