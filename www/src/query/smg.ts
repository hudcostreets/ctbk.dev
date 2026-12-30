/**
 * TSQ hook for the `smg-v1` pyramid: station-minute state histograms
 * (`specs/avail-smg-pyramid.md`). One query shape serves all three
 * selections — the system (`bbox`), one station (`cells=s:<short_name>`),
 * or a `?sel=` set (several `s:` keys): `/api/avail?pyramid=smg-v1&reducer=hist`
 * sums the per-state minute counts across the covering cells, so every
 * record is one time bin with an 11-bucket partition of station-minutes.
 *
 * Both `state` (raw) and `state_ff` (forward-filled: the nullish ids 0–2
 * redistributed into each station's last measured state) come back in the
 * same response, so the FE's forward-fill toggle is a re-render, not a
 * refetch.
 */
import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import { dbgFetch } from '../lib/dbg'
import { API_BASE, durationToS } from './stations'

const { ceil, floor, max } = Math

/** Request-edge step for live windows: the API worker's cache-key granularity. */
const EDGE_STEP_S = 300

/** `smg-v1` is classified once a day, about a day behind (the newest bins end
 *  at the previous UTC midnight), so a window ending within this of now can be
 *  empty for that reason alone. */
const SMG_LAG_S = 36 * 3600

/** Text for an empty station-state window: why it's empty when the window
 *  reaches into the not-yet-classified day, else `fallback`. */
export function smgEmptyNote(toS: number, fallback: string, nowS = Date.now() / 1000): string {
  return toS > nowS - SMG_LAG_S
    ? "station states are classified once a day, so the latest day isn't in yet; widen the window to see recent days"
    : fallback
}

/** First day the `smg-v1` cover starts (source parquets go back to
 *  2026-04-07; the pyramid's genesis matches avail-v6's). */
export const SMG_GENESIS_S = Date.UTC(2026, 3, 7) / 1000

/** Whole-system bbox (NYC + JC + Hoboken) — the same one the stand-up
 *  parity check used, so `/` sums exactly the vocab's station set. */
export const SYSTEM_BBOX = '40.5,-74.3,41.0,-73.6'

/** Poller cutover (to the uncached feed). Earlier `stale_feed` is a collection artifact (the old
 *  poller served CloudFront-cached 1.1 feed), so it measures our instrumentation
 *  rather than station state — hence this is the default lower bound for the
 *  system station-states window (earlier data stays reachable via pan / the "All"
 *  preset; the clamp floor remains `SMG_GENESIS_S`). */
export const SMG_FEED_CUTOVER_S = Date.UTC(2026, 7, 4) / 1000

/** Before heartbeats, a missing snapshot cannot distinguish a missed poll
 *  from a stale feed (`stale_feed` ≡ 0 before this boundary). */
export const SMG_ERAS: readonly { atS: number; label: string }[] = [
  { atS: Date.UTC(2026, 4, 3, 12, 20) / 1000, label: 'heartbeats' },
]

export type SmgGroup = 'gap' | 'dead' | 'live'

export interface SmgState {
  id: number
  key: string
  label: string
  /** Which band the state stacks into: `live` (5–10, the denominator that
   *  matters to riders), `dead` (3–4, the station wasn't usable), `gap`
   *  (0–2, we have no measurement). */
  group: SmgGroup
  light: string
  dark: string
  /** "No e-bike available": drawn with a hatch over the base color, so the
   *  e-bike dimension reads independently of the hue. */
  hatch?: true
  /** Stripes of a second state's color over the base: "Empty & full" is
   *  Empty striped with Full. */
  stripe?: { light: string; dark: string }
}

const EMPTY = { light: '#8b1e2d', dark: '#9e273b' }
const FULL = { light: '#d32f2f', dark: '#ef5350' }

/** The 11-state partition, in stack order (bottom → top): problem states
 *  first, so the y-axis reads off how much of the time the station was a
 *  problem for riders (then + offline/bogus); `ok` next; the unmeasured gap
 *  band on top. "Full, no e-bikes" is "full" plus the no-e-bike hatch it shares
 *  with "no e-bikes": the hatch alone carries the e-bike dimension. "Empty &
 *  full" (no bikes to rent, no dock to return to: broken bikes or closed docks
 *  fill the station) sits between the two it combines. */
export const SMG_STATES: readonly SmgState[] = [
  { id: 5, key: 'empty',          label: 'Empty',               group: 'live', ...EMPTY },
  { id: 10, key: 'empty_full',    label: 'Empty & full',        group: 'live', ...EMPTY, stripe: FULL },
  { id: 6, key: 'full',           label: 'Full',                group: 'live', ...FULL },
  { id: 7, key: 'full_no_ebikes', label: 'Full, no e-bikes',    group: 'live', ...FULL, hatch: true },
  { id: 8, key: 'classic_only',   label: 'No e-bikes',          group: 'live', light: '#f9a825', dark: '#fdd835', hatch: true },
  { id: 3, key: 'offline',        label: 'Offline',             group: 'dead', light: '#616161', dark: '#9e9e9e' },
  { id: 4, key: 'bogus',          label: 'Zero counts',         group: 'dead', light: '#8d6e63', dark: '#a1887f' },
  { id: 9, key: 'ok',             label: 'OK',                  group: 'live', light: '#a3c9a0', dark: '#4e7a51' },
  { id: 2, key: 'absent',         label: 'Absent from feed',    group: 'gap',  light: '#bdbdbd', dark: '#616161' },
  { id: 1, key: 'stale_feed',     label: 'Stale feed',          group: 'gap',  light: '#b0bec5', dark: '#546e7a' },
  { id: 0, key: 'no_poll',        label: 'No poll',             group: 'gap',  light: '#e0e0e0', dark: '#424242' },
]

export const N_STATES = 11

export interface SmgBin {
  dtS: number
  /** Station-minutes per state id (index = id), raw partition. */
  state: number[]
  /** Same, forward-filled (ids 0–2 are always 0 here). */
  ff: number[]
}

export interface SmgResult {
  bins: SmgBin[]
  binS: number
  tier: string | null
}

export type SmgSelection =
  | { kind: 'bbox'; bbox: string }
  | { kind: 'cells'; cells: readonly string[] }

/** `s:<short_name>` identity keys for a station set. */
export function smgCellsFor(shortNames: readonly string[]): SmgSelection {
  return { kind: 'cells', cells: shortNames.map((s) => `s:${s}`) }
}

/** Auto bin: the smg-v1 ladder's tier bins, picked so the window fits in
 *  about half the viewport's pixels (stacked areas read fine at 2px/bin,
 *  and it halves the rows the worker has to sum for wide windows). */
export function pickSmgBinAuto(spanS: number, viewportPx: number): number {
  const NICE_BINS = [
    60, 120, 180, 300, 600, 900, 1800,
    3600, 7200, 10800, 21600, 43200,
    86400, 3 * 86400, 7 * 86400,
  ]
  const target = max(60, spanS / max(1, viewportPx / 2))
  return NICE_BINS.find((n) => n >= target) ?? NICE_BINS[NICE_BINS.length - 1]
}

interface HistRecord {
  s2_cell: string
  dt: number  // unix ms (bin start)
  state: Record<string, number>
  state_ff: Record<string, number>
}

interface HistResponse {
  records: HistRecord[]
  plan: { outputTier: string; outputBin: string } | null
}

function histToCounts(h: Record<string, number> | undefined): number[] {
  const out = new Array<number>(N_STATES).fill(0)
  if (!h) return out
  for (const [k, v] of Object.entries(h)) {
    const id = Number(k)
    if (id >= 0 && id < N_STATES) out[id] = v
  }
  return out
}

const selKey = (sel: SmgSelection): string =>
  sel.kind === 'bbox' ? `bbox:${sel.bbox}` : `cells:${[...sel.cells].sort().join(',')}`

async function fetchSmgHist(
  sel: SmgSelection,
  fromS: number,
  toS: number,
  binS: number,
): Promise<SmgResult> {
  const url = new URL(`${API_BASE}/api/avail`)
  url.searchParams.set('pyramid', 'smg-v1')
  url.searchParams.set('reducer', 'hist')
  if (sel.kind === 'bbox') url.searchParams.set('bbox', sel.bbox)
  else url.searchParams.set('cells', sel.cells.join(','))
  url.searchParams.set('from', new Date(fromS * 1000).toISOString())
  url.searchParams.set('to', new Date(toS * 1000).toISOString())
  url.searchParams.set('bin_budget', String(max(1, ceil((toS - fromS) / binS))))
  const res = await dbgFetch(url.toString())
  if (!res.ok) throw new Error(`smg-v1: HTTP ${res.status}`)
  const data = await res.json() as HistResponse
  // The rollup route already summed across the cover; a defensive merge on
  // `dt` keeps the chart correct if a response ever carries several rows
  // per bin (e.g. a label per covering cell).
  const byDt = new Map<number, SmgBin>()
  for (const r of data.records) {
    const dtS = Math.floor(r.dt / 1000)
    const st = histToCounts(r.state)
    const ff = histToCounts(r.state_ff)
    const cur = byDt.get(dtS)
    if (!cur) {
      byDt.set(dtS, { dtS, state: st, ff })
    } else {
      for (let i = 0; i < N_STATES; i++) { cur.state[i] += st[i]; cur.ff[i] += ff[i] }
    }
  }
  const bins = [...byDt.values()].sort((a, b) => a.dtS - b.dtS)
  return {
    bins,
    binS: durationToS(data.plan?.outputBin) ?? binS,
    tier: data.plan?.outputTier ?? null,
  }
}

export function useSmgHist(
  sel: SmgSelection | null,
  fromS: number,
  toS: number,
  viewportPx: number,
  binOverrideS?: number,
): UseQueryResult<SmgResult> {
  const binS = binOverrideS ?? pickSmgBinAuto(toS - fromS, viewportPx)
  const key = sel ? selKey(sel) : ''
  // Widen to whole 5-minute steps: a live window's edges otherwise move every
  // minute, and each new URL misses the API's edge cache (the worker already
  // floors a live `to` to the last 5-minute boundary).
  const qFromS = floor(fromS / EDGE_STEP_S) * EDGE_STEP_S
  const qToS = ceil(toS / EDGE_STEP_S) * EDGE_STEP_S
  return useQuery<SmgResult>({
    queryKey: ['smg-hist', key, qFromS, qToS, binS],
    enabled: sel !== null && fromS < toS,
    queryFn: () => fetchSmgHist(sel!, qFromS, qToS, binS),
    // Keep the previous window on screen while a range/bin change loads,
    // but only for the same selection — another station's partition is
    // misleading as a placeholder.
    placeholderData: (prev, prevQuery) => {
      if (!prev || !prevQuery) return undefined
      return (prevQuery.queryKey as readonly unknown[])[1] === key ? prev : undefined
    },
  })
}
