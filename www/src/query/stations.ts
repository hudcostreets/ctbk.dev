/**
 * TSQ hooks for the GBFS station API.
 *
 * - `useStationInfo(id)`: one-shot `/info` fetch.
 * - `useStationAvailability(...)`: time-windowed avail data via `/api/avail-v3`
 *   (the station's `s:<short_name>` row), binned per `binOverrideS` or
 *   `pickAvailBinAuto`.
 */
import { type QueryClient, useQuery, type UseQueryResult } from '@tanstack/react-query'
import { useFlag } from '../contexts/FlagsContext'
import { dbgFetch } from '../lib/dbg'
import { localToPageHost } from '../lib/apiBase'

// Override at build/dev time with `VITE_API_BASE=http://localhost:51896 pnpm dev`.
export const API_BASE = localToPageHost(import.meta.env.VITE_API_BASE ?? 'https://ctbk-gbfs-api.hccs-ctbk.workers.dev')

export interface StationInfo {
  short_name: string
  slug: string | null
  /** Set when looked up by an earlier slug (the page redirects to `slug`). */
  alias?: string
  gbfs_station_id: string | null
  name: string | null
  lat: number | null
  lon: number | null
  capacity: number | null
  station_type: string | null
  first_seen: string | null
  last_seen: string | null
  in_gbfs: number
}

export interface AvailabilityRow {
  station_id: string
  ts: number
  polled_at: number
  num_bikes_available: number
  num_ebikes_available: number
  num_docks_available: number
  num_bikes_disabled: number
  num_docks_disabled: number
  is_installed: number
  is_renting: number
  is_returning: number
  last_reported: number
}

export interface StationRangeResponse {
  station_id: string
  from?: number
  to?: number
  date?: string
  rows: AvailabilityRow[]
  capacity: number | null
  last_polled_at: number | null
}

const stationInfoKey = (id: string) => ['station-info', id] as const
const stationInfoFn = async (id: string): Promise<StationInfo | null> => {
  const res = await dbgFetch(`${API_BASE}/api/stations/${encodeURIComponent(id)}/info`)
  if (!res.ok) return null
  return res.json()
}

export function useStationInfo(id: string | undefined) {
  return useQuery<StationInfo | null>({
    queryKey: stationInfoKey(id ?? ''),
    enabled: !!id,
    queryFn: () => stationInfoFn(id!),
  })
}

/** Auto-bin picker for the availability chart: `target_bin = span/viewport`,
 *  rounded UP to the nearest "nice" duration in `NICE_BINS`.
 *
 *  No coarse-window tier floor: the avail-v3 ladder's min-cover keeps file
 *  counts bounded at any (span, bin) combination, so the pixel target alone
 *  decides (the legacy floor forced 1d bins past 30d spans — chunky). The
 *  worker's planner still coarsens the *output* tier if the budget warrants. */
export function pickAvailBinAuto(spanS: number, viewportPx: number): number {
  const NICE_BINS = [
    60,              //  1 min
    300,             //  5 min
    900,             // 15 min
    1800,            // 30 min
    3600,            //  1 h
    7200,            //  2 h
    14400,           //  4 h
    21600,           //  6 h
    43200,           // 12 h
    86400,           //  1 d
    86400 * 2,       //  2 d
    86400 * 7,       //  1 w
    2592000,         // ~30 d (1 mo)
    2592000 * 3,     // ~3 mo
    2592000 * 12,    // ~1 y
  ]
  const target = Math.max(60, spanS / viewportPx)
  return NICE_BINS.find((n) => n >= target) ?? NICE_BINS[NICE_BINS.length - 1]
}

// ─────────────────────────────────────────────────────────────────────
// Per-station availability via `/api/avail-v3` (station-LUC denorm →
// `s:<short_name>` identity row). See `specs/per-station-luc-v3.md`.
// ─────────────────────────────────────────────────────────────────────

interface StationLucEntry {
  lat: number
  lng: number
  cell: string   // S2 hex token at `level`
  level: number  // LUC level (typically 13..19)
  uuid: string   // most-recently-seen GBFS station_id for this short_name
}

export interface StationLuc {
  by_short_name: Record<string, StationLucEntry>
  by_uuid: Record<string, string>  // gbfs_station_id → canonical short_name
}

const STATION_LUC_URL = '/assets/station-luc.json' as const
const stationLucKey = ['station-luc'] as const
const stationLucFn = async (): Promise<StationLuc> => {
  const res = await fetch(STATION_LUC_URL)
  if (!res.ok) throw new Error(`station-luc: HTTP ${res.status}`)
  return res.json()
}

/** Fetch the station-LUC denorm once (TSQ infinite-stale). The file is
 *  built by `ctbk station-luc-build` and shipped both as a Git-tracked
 *  static asset and to R2. ~400 KB. */
export function useStationLuc(): UseQueryResult<StationLuc> {
  return useQuery<StationLuc>({
    queryKey: stationLucKey,
    staleTime: Infinity,
    queryFn: stationLucFn,
  })
}

/** Mid-life closures (`[first, last]` days with no rides, ISO), by station
 *  id: `ctbk station-harmonize gaps -o …`. ~90 KB. */
export type StationClosures = Record<string, [string, string][]>

export function useStationClosures(): UseQueryResult<StationClosures> {
  return useQuery<StationClosures>({
    queryKey: ['station-closures'],
    staleTime: Infinity,
    queryFn: async () => {
      const res = await fetch('/assets/station-closures.json')
      if (!res.ok) throw new Error(`station-closures: HTTP ${res.status}`)
      return res.json()
    },
  })
}

/** Look up a station's LUC entry from its GBFS UUID. Returns null if the
 *  station isn't in the denorm (rare — usually means the station was
 *  decommissioned before the window-union snapshot range, or the LUC
 *  denorm is stale). */
/** avail-v5 identity key for a GBFS uuid: `s:<short_name>` (drop-LUC
 *  serving — one identity row per station, no LUC cell indirection). */
export function stationKeyForUuid(luc: StationLuc | undefined, gbfsId: string | null | undefined): string | null {
  if (!luc || !gbfsId) return null
  const shortName = luc.by_uuid[gbfsId]
  return shortName ? `s:${shortName}` : null
}

export function lucEntryForUuid(luc: StationLuc | undefined, gbfsId: string | null | undefined): StationLucEntry | null {
  if (!luc || !gbfsId) return null
  const shortName = luc.by_uuid[gbfsId]
  if (!shortName) return null
  return luc.by_short_name[shortName] ?? null
}

interface AvailV3Record {
  s2_cell: string
  dt: number  // unix ms (bin start)
  bikes: number
  ebikes: number
  docks: number
  disabled: number
  pending: number
}

interface AvailV3Response {
  records: AvailV3Record[]
  reducer: string
  plan: { outputTier: string; outputBin: string; outputRes: number; outputCells: string[] }
}

/** Reshape `/api/avail-v3` wide records into per-bin `AvailabilityRow`s
 *  the chart consumes. */
function availV3RowsToAvailabilityRows(
  records: AvailV3Record[],
  stationId: string,
): AvailabilityRow[] {
  return records
    .map((r) => ({
      // `dt` is ms; AvailabilityRow uses unix-s.
      polled_at: Math.floor(r.dt / 1000),
      ts: Math.floor(r.dt / 1000),
      station_id: stationId,
      num_bikes_available: r.bikes,
      num_ebikes_available: r.ebikes,
      num_docks_available: r.docks,
      num_bikes_disabled: r.disabled,
      num_docks_disabled: r.pending,
      is_installed: 1,
      is_renting: 1,
      is_returning: 1,
      last_reported: Math.floor(r.dt / 1000),
    }))
    .sort((a, b) => a.polled_at - b.polled_at)
}

/** Parse a pyrmts Duration string (`1min` / `30min` / `1h` / `3d`) to
 *  seconds; null on anything unrecognized. */
export function durationToS(dur: string | undefined): number | null {
  if (!dur) return null
  const m = /^(\d+)(min|h|d|w|y)$/.exec(dur)
  if (!m) return null
  const mult = { min: 60, h: 3600, d: 86400, w: 7 * 86400, y: 365 * 86400 }[m[2] as 'min' | 'h' | 'd' | 'w' | 'y']
  return Number(m[1]) * mult
}

const stationAvailV3Key = (gbfsId: string, fromS: number, toS: number, binBudget: number, pyramid: string) =>
  ['station-avail-v5', gbfsId, fromS, toS, `bb${binBudget}`, pyramid] as const
/** Bins the window asks the planner for, at a `binS`-wide bin. */
const availBinBudget = (fromS: number, toS: number, binS: number) => Math.max(1, Math.ceil((toS - fromS) / binS))

const stationAvailV3Fn = async (
  gbfsId: string, sKey: string, fromS: number, toS: number, binBudget: number, capacityHint: number | null, pyramid: string,
): Promise<StationRangeResponse & { binS: number }> => {
  const fromIso = new Date(fromS * 1000).toISOString()
  const toIso   = new Date(toS   * 1000).toISOString()
  const url = new URL(`${API_BASE}/api/avail-v3`)
  // avail-v5 identity row (`s:<short_name>`) — fixes the LUC re-key
  // drift that leaves many stations' current cells empty in avail-v3.
  url.searchParams.set('cells', sKey)
  // `availPyramid` flag: 'default' omits the param (worker resolves
  // `DEFAULT_PYRAMID`); explicit values pin a pyramid.
  if (pyramid !== 'default') url.searchParams.set('pyramid', pyramid)
  url.searchParams.set('from', fromIso)
  url.searchParams.set('to', toIso)
  url.searchParams.set('bin_budget', String(binBudget))
  url.searchParams.set('reducer', 'mean')
  const res = await dbgFetch(url.toString())
  if (!res.ok) throw new Error(`avail-v3: HTTP ${res.status}`)
  const data = await res.json() as AvailV3Response
  // The planner reports the bin it actually served (`outputBin`, a pyrmts
  // Duration like '1h' / '30min' / '3d') — it may be coarser than
  // span/budget when a coarse tier satisfies the budget. Fall back to the
  // budget-derived estimate if the field is missing/unparseable.
  const binS = durationToS(data.plan?.outputBin)
    ?? Math.max(1, Math.round((toS - fromS) / Math.max(1, binBudget)))
  return {
    station_id: gbfsId,
    from: fromS,
    to: toS,
    capacity: capacityHint,
    last_polled_at: null,
    rows: availV3RowsToAvailabilityRows(data.records, gbfsId),
    binS,
  }
}

/** Per-station avail via avail-v3. Looks up the station's short name in the
 *  LUC denorm and queries `/api/avail-v3?cells=s:<short_name>`. `liveRefresh`
 *  enables a 60s refetch interval (Latest mode). */
export function useStationAvailability(
  gbfsId: string | null | undefined,
  fromS: number,
  toS: number,
  viewportPx: number,
  capacityHint: number | null,
  binOverrideS?: number,
  liveRefresh: boolean = false,
) {
  const lucQ = useStationLuc()
  const sKey = stationKeyForUuid(lucQ.data, gbfsId)
  const pyramid = useFlag('availPyramid')
  const binS = binOverrideS ?? pickAvailBinAuto(toS - fromS, viewportPx)
  const binBudget = availBinBudget(fromS, toS, binS)
  return useQuery<StationRangeResponse & { binS: number }>({
    queryKey: stationAvailV3Key(gbfsId ?? '', fromS, toS, binBudget, pyramid),
    enabled: !!gbfsId && !!sKey,
    queryFn: () => stationAvailV3Fn(gbfsId!, sKey!, fromS, toS, binBudget, capacityHint, pyramid),
    // Keep stale data ONLY when the station_id hasn't changed (i.e. the user
    // toggled range/bin on the same station). On cross-station nav, drop to
    // `undefined` so the chart shows a spinner instead of the previous
    // station's data — which is misleading when the new station has different
    // capacity / activity profile.
    placeholderData: (prev, prevQuery) => {
      if (!prev || !prevQuery) return undefined
      const prevGbfsId = (prevQuery.queryKey as readonly unknown[])[1]
      return prevGbfsId === gbfsId ? prev : undefined
    },
    refetchInterval: liveRefresh ? 60_000 : false,
  })
}

/** Warm the cache for a station-detail navigation. Called from map hover
 *  handlers. Idempotent — repeat calls within the cache window are no-ops.
 *  Chains `info` → `avail` so the avail-query keys match the eventual page
 *  request (`gbfs_station_id` is only known after `/info`); `pyramid` is the
 *  `availPyramid` flag, part of that key. */
export async function prefetchStationDetail(
  qc: QueryClient,
  slugOrShortName: string,
  fromS: number,
  toS: number,
  binS: number,
  pyramid: string,
): Promise<void> {
  const [info, luc] = await Promise.all([
    qc.fetchQuery({
      queryKey: stationInfoKey(slugOrShortName),
      queryFn: () => stationInfoFn(slugOrShortName),
    }),
    qc.fetchQuery({ queryKey: stationLucKey, queryFn: stationLucFn, staleTime: Infinity }),
  ])
  const gbfsId = info?.gbfs_station_id
  const sKey = stationKeyForUuid(luc, gbfsId)
  if (!gbfsId || !sKey) return
  const binBudget = availBinBudget(fromS, toS, binS)
  await qc.prefetchQuery({
    queryKey: stationAvailV3Key(gbfsId, fromS, toS, binBudget, pyramid),
    queryFn: () => stationAvailV3Fn(gbfsId, sKey, fromS, toS, binBudget, info?.capacity ?? null, pyramid),
  })
}

export const stationsApi = { API_BASE }
