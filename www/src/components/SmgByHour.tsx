/**
 * Hour-of-day profile of a station's states (`specs/avail-smg-pyramid.md`
 * "HH" view): `smg-v1` 1h bins over the page's window (the same `r` range
 * the availability + states charts show), filtered to chosen days of week
 * (Eastern time), summed per ET hour, and drawn as each hour's share of
 * usable minutes (states 5–9) per state. Single-station pages only.
 *
 * URL state: `hd` days (`lib/hourDays`: codes m t w r f s u, d = weekdays,
 * e = weekend; omitted = all, and so is none: the picker can't leave none, and an old
 * empty `?hd=` link means all); `sff` (forward-fill) is shared with the states panel.
 */
import { useMemo } from 'react'
import { Plot } from '../chart/Plot'
import { boolParam, useUrlState } from 'use-prms'
import { useTheme } from '../contexts/ThemeContext'
import { DAY_LABEL, DAYS, daysParam, WEEKDAYS, WEEKEND, type Day } from '../lib/hourDays'
import { SMG_STATES, smgEmptyNote, useSmgHist, type SmgSelection } from '../query/smg'
import { smgByEtHour, type Dow } from '../query/smgStats'
import { MultiSelect } from 'tk-multi-select'
import { brushedState, etHoursOf, isShown, useBrush } from './smgBrush'
import { barMarker } from './smgStyle'
import { Tip } from './Tip'
import css from './SmgPanel.module.css'
import type { Layout } from 'pltly/svg'

const LIVE = SMG_STATES.filter((s) => s.group === 'live')
const HOUR_LABELS = Array.from({ length: 24 }, (_, h) => `${h % 12 === 0 ? 12 : h % 12}${h < 12 ? 'a' : 'p'}`)
const HOUR_S = 3600
const PLOT_H = 260

const same = (a: readonly Day[], b: readonly Day[]) => a.length === b.length && a.every((d) => b.includes(d))

export default function SmgByHour({ sel, fromS, toS }: { sel: SmgSelection | null; fromS: number; toS: number }) {
  const [days, setDays] = useUrlState('hd', daysParam)
  const [ff] = useUrlState('sff', boolParam)
  const { actualTheme } = useTheme()
  const dark = actualTheme === 'dark'
  const { brush, setBrush, clearBrush, visible } = useBrush()
  // Hours another plot's time brush touches (joined, so the layout only
  // changes when the set does).
  const brushed = brush && brush.src !== 'hod' && brush.kind === 't' ? etHoursOf(brush.tS, brush.spanS).join(',') : ''

  // Whole ET-aligned hours (every US offset is whole hours).
  const q = useSmgHist(sel, Math.floor(fromS / HOUR_S) * HOUR_S, Math.ceil(toS / HOUR_S) * HOUR_S, 0, HOUR_S)

  const dows = useMemo(() => new Set((days.length ? days : DAYS).map((d) => DAYS.indexOf(d) as Dow)), [days])
  const rows = useMemo(() => (q.data ? smgByEtHour(q.data.bins, ff, dows) : null), [q.data, ff, dows])

  const tick = dark ? '#e0e0e0' : '#333'
  const grid = dark ? '#505050' : '#ddd'
  const traces = useMemo(() => {
    if (!rows) return []
    const live = rows.map((r) => LIVE.reduce((s, st) => s + r[st.id], 0))
    // States absent from the window (or soloed out in the legend) get no trace.
    return LIVE.filter((st) => isShown(visible, st.id) && rows.some((r) => r[st.id] > 0)).map((st) => ({
      type: 'bar' as const,
      name: st.label,
      x: HOUR_LABELS,
      y: rows.map((r, h) => (live[h] ? (100 * r[st.id]) / live[h] : 0)),
      marker: barMarker(st, dark),
      hovertemplate: `${st.label}: %{y:.1f}%<extra></extra>`,
      // Each segment's share, where it fits (`uniformtext` hides the rest).
      texttemplate: '%{y:.0f}%',
      textposition: 'inside' as const,
      insidetextanchor: 'middle' as const,
      // White ink; a dark halo keeps it legible over the striped fills.
      textfont: { size: 10, color: '#fff', shadow: st.hatch || st.stripe ? '0 0 2px #000, 0 0 3px #000' : 'none' },
    }))
  }, [rows, dark, visible])

  const layout = useMemo((): Layout => ({
    // A brush spanning every hour highlights nothing.
    shapes: (brushed && brushed.split(',').length < 24 ? brushed.split(',').map(Number) : []).map((h) => ({
      type: 'rect', layer: 'above',
      xref: 'x', x0: h - 0.5, x1: h + 0.5,
      yref: 'paper', y0: 0, y1: 1,
      line: { color: tick, width: 1.5 },
      fillcolor: dark ? 'rgba(255,255,255,0.18)' : 'rgba(0,0,0,0.12)',
    })),
    height: PLOT_H,
    barmode: 'stack',
    uniformtext: { minsize: 9, mode: 'hide' },
    bargap: 0.08,
    hovermode: 'x unified',
    hoverlabel: {
      bgcolor: dark ? '#2d2d2d' : '#fff',
      bordercolor: dark ? '#555' : '#ccc',
      font: { color: tick, size: 12 },
    },
    // The states legend (`SmgLegend`, above the states chart) serves this plot too.
    showlegend: false,
    xaxis: { type: 'category', tickfont: { color: tick, size: 11 }, fixedrange: true },
    yaxis: { range: [0, 100], ticksuffix: '%', gridcolor: grid, tickfont: { color: tick, size: 11 }, fixedrange: true },
    paper_bgcolor: 'rgba(0,0,0,0)',
    plot_bgcolor: 'rgba(0,0,0,0)',
    margin: { t: 8, r: 8, b: 30, l: 40 },
  }), [tick, grid, dark, brushed])

  const ext = brush?.src !== 'hod' ? brushedState(brush) : null
  const extState = ext == null ? null : SMG_STATES.find((s) => s.id === ext)?.label ?? null
  const hasData = rows?.some((r) => LIVE.some((st) => r[st.id] > 0))
  return (
    <div className={css.panel} data-smg data-testid="smg-by-hour">
      <div className={css.toolbar}>
        {/* `data-smg` on the list (in a portal): `SmgLegend` resets a soloed legend on a click outside `[data-smg]` */}
        <MultiSelect
          label="days"
          items={DAYS.map((d) => ({ value: d, label: DAY_LABEL[d] }))}
          groupSections={[{ groups: [{ label: 'Weekdays', values: WEEKDAYS }, { label: 'Weekend', values: WEEKEND }] }]}
          selected={days}
          onChange={setDays}
          summary={(s) => (same(s, WEEKDAYS) ? 'Weekdays' : same(s, WEEKEND) ? 'Weekend' : undefined)}
          panelProps={{ 'data-smg': '' }}
          Tip={Tip}
        />
        <span className={css.status}>Eastern time · share of usable minutes</span>
        {q.isFetching && <span className={css.status}>loading…</span>}
        {q.isError && <span className={css.error}>states fetch failed</span>}
      </div>
      {hasData
        ? <Plot data={traces} layout={layout} style={{ width: '100%', height: PLOT_H }} config={{ displayModeBar: false, scrollZoom: false }}
            onHover={(e) => {
              const i = e?.points?.[0]?.pointIndex
              if (typeof i === 'number') setBrush({ kind: 'hod', hour: i, src: 'hod' })
            }}
            onUnhover={() => clearBrush('hod')}
            externalActiveTrace={extState}
          />
        : !q.isFetching && <span className={css.status}>{q.data?.bins.length ? 'no station-state data for these days' : smgEmptyNote(toS, 'no station-state data in this window')}</span>}
    </div>
  )
}
