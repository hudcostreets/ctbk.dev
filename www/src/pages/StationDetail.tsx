import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import { Box, CircularProgress, Typography } from '@mui/material'
import css from '../index.module.css'
import controlCss from '../controls.module.css'
import StationAvailabilityChart from '../components/StationAvailabilityChart'
import SmgPanel from '../components/SmgPanel'
import SmgByHour from '../components/SmgByHour'
import SmgGrid from '../components/SmgGrid'
import { BrushProvider } from '../components/smgBrush'
import { SECTION_PARAM } from '../lib/pageSections'
import { smgCellsFor } from '../query/smg'
import { RangeWidthControl } from '../components/RangeWidthControl'
import { BinSelect, BIN_PRESETS } from '../components/BinSelect'
import RidesTable from '../components/RidesTable'
import RollupTripsChart from '../components/RollupTripsChart'
import { TimeAgo } from '../components/TimeAgo'
import StationMap, { type Stations, type StationPairCounts } from '../components/StationMap'
import YmrgtbChart from '../chart/YmrgtbChart'
import { processData } from '../chart/ymrgtb-traces'
import { Checkbox } from '../components/Checkbox'
import { Checklist } from '../components/Checklist'
import { Toggle } from '../components/Toggle'
import { useStationTrips } from '../hooks/useStationTrips'
import { useQueryClient } from '@tanstack/react-query'
import {
  pickAvailBinAuto, prefetchStationDetail,
  useStationClosures, useStationInfo, useStationAvailabilityRouted,
  type AvailSource,
} from '../query/stations'
import { useRollupQuery, type Side } from '../query/rollups'
import {
  type DockingFilter, type StackBy, type YAxis,
  Regions, UserTypes, Genders, GenderQueryStrings,
  RideableTypes, RideableTypeChars,
  UserTypeDisplayNames, UserTypeQueryStrings,
  codeParam, codesParam,
} from '../data'
import { boolParam, intParam, numberArrayParam, stringParam, useUrlState } from 'use-prms'
import { bufferedBounds, formatDuration, formatTimeRange, roundDuration, timeRangeParam } from '../time-range'
import { useFlag } from '../contexts/FlagsContext'

const MANIFEST_URL = '/assets/station-urls.json'

interface Manifest {
  stations: Record<string, string>
  pairs: Record<string, string>
  latestMonth: string
}

/** Format YYYYMM → "MMM 'YY" (matches Stations.tsx) */
function formatMonth(yyyymm: string): string {
  const yr = yyyymm.substring(2, 4)
  const m = parseInt(yyyymm.substring(4))
  const monthName = new Date(2000, m - 1).toLocaleDateString('default', { month: 'short' })
  return `${monthName} '${yr}`
}

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const MONTH_MS = 30 * DAY_MS

/** Bin presets for the availability chart. Excludes very-fine sub-minute and
 *  very-coarse multi-month bins; both are noise for this UX. */
const AVAIL_BIN_PRESETS = BIN_PRESETS.filter(
  (p) => p.ms >= 60 * 1000 && p.ms <= MONTH_MS,
)

/** Bin sizes that should be disabled for the avail chart given current range.
 *  - bins ≥ range: would render < 2 points; disable.
 *  - bins that violate the current tier-floor (would request too many files)
 *    are still allowed but the worker handles them — we just trust the user.
 */
function availDisabledBins(rangeMs: number): ReadonlySet<number> {
  const out = new Set<number>()
  for (const p of AVAIL_BIN_PRESETS) {
    if (p.ms >= rangeMs) out.add(p.ms)
  }
  return out
}

/** Human label for a bin size in seconds — looks up the matching preset, falls
 *  back to a generic "Ns" / "Nm" / "Nh" / "Nd" formatter. */
function binLabel(binS: number): string {
  const ms = binS * 1000
  const hit = BIN_PRESETS.find(p => p.ms === ms)
  if (hit) return hit.label
  if (binS < 60) return `${binS}s`
  if (binS < 3600) return `${Math.round(binS / 60)}m`
  if (binS < 86400) return `${Math.round(binS / 3600)}h`
  if (binS < 30 * 86400) return `${Math.round(binS / 86400)}d`
  return `${Math.round(binS / (30 * 86400))}mo`
}

const MAP_HEIGHT_SS_KEY = 'stationDetail.mapHeightPx'
const DEFAULT_MAP_HEIGHT_PX = 600
const MIN_MAP_HEIGHT_PX = 200

/** Page root: the cross-plot hover brush spans the availability, state,
 *  grid and hour-of-day plots. */
export default function StationDetail() {
  return <BrushProvider><StationDetailPage /></BrushProvider>
}

function StationDetailPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const location = useLocation()
  const [stations, setStations] = useState<Stations | null>(null)
  const [pairCounts, setPairCounts] = useState<StationPairCounts | null>(null)
  const [manifest, setManifest] = useState<Manifest | null>(null)
  const [mapMonth, setMapMonth] = useState<string | null>(null)

  // User-resizable map height, persisted to sessionStorage so it survives
  // navigation between station detail pages within the same tab. Custom
  // drag handle (rather than CSS `resize: vertical`) because Leaflet's
  // absolutely-positioned tile layers cover the browser's native handle.
  const [mapHeight, setMapHeight] = useState<number>(() => {
    if (typeof window === 'undefined') return DEFAULT_MAP_HEIGHT_PX
    const saved = window.sessionStorage.getItem(MAP_HEIGHT_SS_KEY)
    const n = saved ? parseInt(saved, 10) : NaN
    return Number.isFinite(n) && n >= MIN_MAP_HEIGHT_PX ? n : DEFAULT_MAP_HEIGHT_PX
  })
  const handleResizeStart = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault()
    const startY = e.clientY
    const startH = mapHeight
    const onMove = (ev: MouseEvent) => {
      const next = Math.max(MIN_MAP_HEIGHT_PX, startH + (ev.clientY - startY))
      setMapHeight(next)
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }
  // Persist mapHeight to sessionStorage whenever it changes (small number of
  // writes per second during a drag — no debounce needed).
  useEffect(() => {
    window.sessionStorage.setItem(MAP_HEIGHT_SS_KEY, String(mapHeight))
  }, [mapHeight])

  // Availability time range (URL param `r`; minute-granularity codec, default Latest + 7d).
  const [range, setRange] = useUrlState('r', timeRangeParam(7 * 24 * 60 * 60 * 1000))
  // Availability bin width (URL param `b`; ms; 0 = Auto, mirrors `tripsBinMs`).
  const [binMs, setBinMs] = useUrlState('b', intParam(0))

  const { data: info } = useStationInfo(id)
  // `in_gbfs = 0`: not in the current GBFS feed (retired). Availability
  // exists only for stations the poller has seen (a GBFS id; scraping began
  // 2026-04-07) — a station retired before then has none, so its avail
  // sections are replaced by a note instead of a never-resolving spinner.
  const retired = info?.in_gbfs === 0
  const hasAvail = info == null || !!info.gbfs_station_id

  const rangeDuration = range.duration
  const rangeTimestampMs = range.timestamp?.getTime() ?? null
  const isLatestMode = rangeTimestampMs === null
  // Latest mode tracks "now" as a ticking state (minute-quantized so the
  // query key advances in whole steps, not per render): a 60s interval
  // matches the liveRefresh refetch cadence (windows up to
  // `LIVE_REFRESH_MAX_MS`; a wider chart's end would move every minute and
  // refetch the station-state panel for nothing), and a visibilitychange
  // handler catches long-backgrounded tabs immediately on return —
  // browsers throttle hidden-tab timers, which previously left the
  // window end frozen at mount-time "now" (stale-tab bug).
  const [nowMs, setNowMs] = useState(() => Date.now())
  const ticking = isLatestMode && rangeDuration <= LIVE_REFRESH_MAX_MS
  useEffect(() => {
    if (!isLatestMode) return
    const tick = () => setNowMs(Date.now())
    const iv = ticking ? setInterval(tick, 60_000) : undefined
    const onVis = () => { if (document.visibilityState === 'visible') tick() }
    document.addEventListener('visibilitychange', onVis)
    return () => { clearInterval(iv); document.removeEventListener('visibilitychange', onVis) }
  }, [isLatestMode, ticking])
  const { fromS, toS } = useMemo(() => {
    const toMs = rangeTimestampMs ?? Math.floor(nowMs / 60_000) * 60_000
    const wantFrom = Math.floor((toMs - rangeDuration) / 1000)
    return {
      // Clip `from` at the genesis floor — there's no data before the scrape
      // start, so showing empty x-axis is wasted space.
      fromS: Math.max(GENESIS_S, wantFrom),
      toS: Math.floor(toMs / 1000),
    }
  }, [rangeDuration, rangeTimestampMs, nowMs])

  // Fetch a quantum-rounded super-range of the visible window so drag-pan
  // within the buffer is instant (TSQ cache hit) and uPlot has data to
  // render in the edges as the user drags.
  //
  // Buffer factor: 0.5 for raw /range (≤24h) — generous, since we want
  // smooth drag-pan in minute-resolution data. 0.1 for binned /totals
  // (>24h) — the edge cache (60s TTL) handles refetches across drag, and
  // a generous buffer would tip us into reading more h1 daily shards than
  // the Worker can chew through in time. Default 7d view → ~7.7d buffered
  // (vs 14d w/ 0.5), keeps h1 file count under the cold-path budget.
  const [bufFromS, bufToS] = useMemo(() => {
    const visibleSpan = toS - fromS
    const factor = visibleSpan > 86400 ? 0.05 : 0.5
    const [f, t] = bufferedBounds(fromS, toS, factor)
    return [Math.max(GENESIS_S, f), t]
  }, [fromS, toS])

  // Availability hook: always calls `/api/totals?metric=all&bin=…`. Worker
  // routes the request through the right tier (mo1/d1/h1/raw) for the chosen
  // bin. `liveRefresh` flips on a 60s TSQ refetch interval in Latest mode so
  // newly-polled values bubble in without a manual reload — for windows up to
  // `LIVE_REFRESH_MAX_MS` only: a new minute barely moves a wider chart, and
  // refetching (and redrawing) a year of bins every minute stalls phones.
  //
  // `availViewportPx` is the *chart container's* width, observed via
  // `ResizeObserver` on `chartContainerRef`. Used by `pickAvailBinAuto` to
  // pick a bin size that matches the available pixels (mobile = coarser bin
  // = cheaper query and less crowded chart). Falls back to a sensible
  // estimate during SSR / first paint.
  const chartContainerRef = useRef<HTMLDivElement | null>(null)
  const [availViewportPx, setAvailViewportPx] = useState(() =>
    typeof window === 'undefined' ? 1000 : Math.min(window.innerWidth, 1200) - 48
  )
  useEffect(() => {
    if (!chartContainerRef.current) return
    const ro = new ResizeObserver(([entry]) => {
      const w = Math.round(entry.contentRect.width)
      if (w > 0) setAvailViewportPx(w)
    })
    ro.observe(chartContainerRef.current)
    return () => ro.disconnect()
  }, [])
  // Per-station avail backend. Sourced from FlagsContext: `totals`
  // default (legacy `/api/totals` — fresh-to-minute via v1 cascade),
  // `v3` for the LUC-anchored S2 pyramid layout (#106) with mixed-tier
  // tail coverage. Open the flags panel (cmd+shift+f) to flip; URL
  // override remains `?flag.availSrc=v3` (or back-compat `?availSrc=v3`).
  const availSrc: AvailSource = useFlag('availSrc')
  const rangeQuery = useStationAvailabilityRouted(
    availSrc,
    info?.gbfs_station_id, bufFromS, bufToS, availViewportPx, info?.capacity ?? null,
    binMs > 0 ? Math.floor(binMs / 1000) : undefined,
    isLatestMode && rangeDuration <= LIVE_REFRESH_MAX_MS,
  )
  const data = rangeQuery.data ?? null
  const error = rangeQuery.error ? String(rangeQuery.error) : null

  // Drag-pan commit, shared by the availability + station-state charts.
  const onAvailPan = useCallback((minS: number, maxS: number) => {
    const duration = roundDuration((maxS - minS) * 1000)
    const nowS = Date.now() / 1000
    // Snap to Latest when drag ends within 10 min of now (matches awair UX).
    const snapToLatest = maxS >= nowS - 10 * 60
    setRange({
      timestamp: snapToLatest ? null : new Date(maxS * 1000),
      duration,
    })
  }, [setRange])
  const smgSel = useMemo(() => (info?.short_name ? smgCellsFor([info.short_name]) : null), [info?.short_name])

  // Prefetch handler for hovered map circles. Reuses the current page's
  // (bufFromS, bufToS, binS) so the prefetched cache entries match the next
  // page's query keys exactly — the click navigates and `useStationAvailability`
  // there hits the warmed cache for an instant render.
  const queryClient = useQueryClient()
  const onMarkerHover = useCallback((id: string) => {
    const binS = binMs > 0
      ? Math.floor(binMs / 1000)
      : pickAvailBinAuto(bufToS - bufFromS, availViewportPx)
    void prefetchStationDetail(queryClient, id, bufFromS, bufToS, binS)
  }, [queryClient, bufFromS, bufToS, binMs, availViewportPx])

  // Monthly trip history from the rides-v5 pyramid (by LUC cell).
  const { rows: tripsRows } = useStationTrips(info?.short_name)
  const { data: closuresById } = useStationClosures()
  const closures = info?.short_name ? closuresById?.[info.short_name] : undefined

  // Trips-chart controls (per-page URL params)
  const [tripsYAxis, setTripsYAxis] = useUrlState('ty', codeParam<YAxis>('Rides', [['Rides', 'r'], ['Ride minutes', 'm']]))
  const [tripsStackBy, setTripsStackBy] = useUrlState('ts', codeParam<StackBy>('Docking', [
    ['None', 'n'], ['Docking', 'd'], ['User Type', 'u'], ['Gender', 'g'], ['Rideable Type', 'b'],
  ]))
  const [tripsStackPercent, setTripsStackPercent] = useUrlState('tpct', boolParam)
  const [tripsUserTypes, setTripsUserTypes] = useUrlState('tu', codesParam(UserTypes, UserTypeQueryStrings))
  const [tripsGenders, setTripsGenders] = useUrlState('tg', codesParam(Genders, GenderQueryStrings))
  const [tripsRideableTypes, setTripsRideableTypes] = useUrlState('trt', codesParam(RideableTypes, RideableTypeChars))
  const [tripsRollingAvgs, setTripsRollingAvgs] = useUrlState('tavg', numberArrayParam([12]))
  const [tripsDocking, setTripsDocking] = useUrlState('td', codeParam<DockingFilter>('both', [['both', 'b'], ['start', 's'], ['end', 'e']]))
  const [tripsControlsClosed, setTripsControlsClosed] = useUrlState('tcc', boolParam)

  // Feature flag for the multi-scale rollup backend (phase 1 — Worker endpoint
  // currently returns 404 for most stations since the R2 dataset hasn't been
  // built yet). Gate the new path with `?rollup=1`; default (flag off) keeps
  // the legacy `useStationTrips`-backed monthly chart.
  const [rollupEnabled] = useUrlState('rollup', boolParam)
  // Separate time range for the rollup trips chart (`?tr=...`), mirroring the
  // availability chart's `?r=...` codec but with a longer default (1 year) —
  // the trips endpoint covers years of data.
  const [tripsRange, setTripsRange] = useUrlState('tr', timeRangeParam(365 * 24 * 60 * 60 * 1000))
  // Bin size (ms). 0 = auto; any other value is explicit (matches BinSelect).
  const [tripsBinMs, setTripsBinMs] = useUrlState('tbin', intParam(0))
  // Rides-table pair filter: counterpart short_name. No UI yet — set manually
  // for testing (clicking a fan edge is a future iteration).
  const [ridesPair] = useUrlState('rt_pair', stringParam())

  // Compute unix-seconds range for the rides table, mirroring `tripsRange`.
  const tripsRangeDuration = tripsRange.duration
  const tripsRangeTimestampMs = tripsRange.timestamp?.getTime() ?? null
  const { ridesFromS, ridesToS } = useMemo(() => {
    const toMs = tripsRangeTimestampMs ?? Date.now()
    return {
      ridesFromS: Math.floor((toMs - tripsRangeDuration) / 1000),
      ridesToS: Math.floor(toMs / 1000),
    }
  }, [tripsRangeDuration, tripsRangeTimestampMs])

  // Translate `tripsDocking` (`both/start/end`) to the rides table's `side`.
  const ridesSide: 'start' | 'end' | undefined =
    tripsDocking === 'start' || tripsDocking === 'end' ? tripsDocking : undefined

  // Preprocess rows for the shared `buildTraces` logic.
  // The per-station JSON has no Region column — default to NYC for all rows
  // (each station is in one region; cross-region filtering is a no-op here).
  const processedTripsRows = useMemo(() => {
    if (!tripsRows) return null
    return processData(tripsRows.map((r) => ({
      Year: r.Year, Month: r.Month, Count: r.Count, Duration: r.Duration,
      Region: 'NYC' as const,
      'User Type': r['User Type'],
      Gender: r.Gender,
      'Rideable Type': r['Rideable Type'],
      Docking: r.Docking,
    })))
  }, [tripsRows])

  // Rollup path — only active when `?rollup=1`. Translates `tripsDocking`
  // (`both`/`start`/`end`) to the endpoint's `side` param (undefined for both).
  const rollupSide: Side | undefined =
    tripsDocking === 'start' || tripsDocking === 'end' ? tripsDocking : undefined
  // Map the existing `tripsStackBy` URL state onto the rollup endpoint's
  // `dims` query param. Returns one row per `(bin × dim)` instead of one
  // row per bin → enables stacked traces in `<RollupTripsChart>`.
  const rollupDims: string[] | undefined = (() => {
    switch (tripsStackBy) {
      case 'Docking': return ['side']
      case 'User Type': return ['user_type']
      case 'Gender': return ['gender']
      case 'Rideable Type': return ['rideable_type']
      default: return undefined
    }
  })()
  const rollupQuery = useRollupQuery({
    kind: 'trips',
    // `useRollupQuery` is internally-gated on `!!station || !!regions` — we
    // additionally gate on the feature flag by only reading the hook's result
    // when `rollupEnabled`.
    station: rollupEnabled ? info?.short_name : undefined,
    end: tripsRange.timestamp,
    duration: tripsRange.duration,
    binMs: tripsBinMs > 0 ? tripsBinMs : undefined,
    side: rollupSide,
    dims: rollupDims,
  })
  const rollupData = rollupQuery.data
  const rollupError = rollupQuery.error
    ? (rollupQuery.error instanceof Error ? rollupQuery.error.message : String(rollupQuery.error))
    : null
  // Worker returns 404 ("no data") until R2 parquet is populated. Distinguish
  // that from other errors so we can show a friendlier placeholder.
  const rollupNoData = rollupError?.startsWith('HTTP 404') ?? false

  // Live refresh in Latest mode is handled via TSQ refetchInterval inside
  // useStationAvailability (see hook). The worker stitches today's WAL into
  // the in-progress bin so each refetch returns rows through `now`.

  // Load manifest once; default mapMonth to latestMonth
  useEffect(() => {
    fetch(MANIFEST_URL)
      .then((r) => r.json())
      .then((m: Manifest) => setManifest(m))
      .catch((err) => console.warn('Failed to load manifest:', err))
  }, [])

  // Default map month: the latest, or for a retired station its last month
  // with ride data (so its circle + destinations fan show). An explicit
  // pick (`mapMonth`) wins.
  const defaultMapMonth = useMemo(() => {
    if (!manifest) return null
    const lastYm = retired && info?.last_seen ? info.last_seen.slice(0, 7).replace('-', '') : null
    if (!lastYm) return manifest.latestMonth
    const upTo = Object.keys(manifest.stations).filter((m) => m <= lastYm).sort()
    return upTo.length ? upTo[upTo.length - 1] : manifest.latestMonth
  }, [manifest, retired, info?.last_seen])
  const effMapMonth = mapMonth ?? defaultMapMonth

  // (Re)load the month's stations when the map month changes
  useEffect(() => {
    if (!manifest || !effMapMonth) return
    const stationsUrl = manifest.stations[effMapMonth]
    if (!stationsUrl) return
    setStations(null)
    // The default month can change once `info` arrives (a retired station's
    // last month); drop a superseded month's late response.
    let stale = false
    fetch(stationsUrl)
      .then((r) => r.json())
      .then((stationsData: Stations) => { if (!stale) setStations(stationsData) })
      .catch((err) => console.warn('Failed to load month stations:', err))
    return () => { stale = true }
  }, [manifest, effMapMonth])

  // The month's station pairs (every station's destinations, ~1.5 MB
  // compressed) only draw the map's destination lines, and the map sits below
  // the charts: fetch them once the user scrolls the map near the viewport, or
  // points at it. Not an `IntersectionObserver`: while the sections above load,
  // the map renders near the top of the page, then drops ~1000px in steps.
  const [mapEl, setMapEl] = useState<HTMLElement | null>(null)
  const [mapNear, setMapNear] = useState(false)
  useEffect(() => {
    if (mapNear || !mapEl) return
    const onScroll = () => { if (mapEl.getBoundingClientRect().top < window.innerHeight + 400) setMapNear(true) }
    const onEnter = () => setMapNear(true)
    window.addEventListener('scroll', onScroll, { passive: true })
    mapEl.addEventListener('pointerenter', onEnter)
    return () => {
      window.removeEventListener('scroll', onScroll)
      mapEl.removeEventListener('pointerenter', onEnter)
    }
  }, [mapEl, mapNear])
  useEffect(() => {
    setPairCounts(null)
    if (!mapNear || !manifest || !effMapMonth || !stations) return
    const pairsUrl = manifest.pairs[effMapMonth]
    if (!pairsUrl) return
    let stale = false
    fetch(pairsUrl)
      .then((r) => r.json())
      .then((pairsData: Record<string, Record<string, number>>) => {
        if (stale) return
        // Pairs use index keys; convert to ID keys
        const idx2id = Object.keys(stations)
        const converted: StationPairCounts = {}
        for (const [srcIdx, dsts] of Object.entries(pairsData)) {
          const srcId = idx2id[+srcIdx]
          if (!srcId) continue
          converted[srcId] = {}
          for (const [dstIdx, count] of Object.entries(dsts)) {
            const dstId = idx2id[+dstIdx]
            if (dstId) converted[srcId][dstId] = count
          }
        }
        setPairCounts(converted)
      })
      .catch((err) => console.warn('Failed to load month pairs:', err))
    return () => { stale = true }
  }, [mapNear, manifest, effMapMonth, stations])

  // Sorted list of available months (newest first)
  const availableMonths = useMemo(() => {
    if (!manifest) return []
    return Object.keys(manifest.stations).sort().reverse()
  }, [manifest])

  // Set document title
  useEffect(() => {
    const name = info?.name ?? id
    document.title = name ? `${name} — ctbk.dev` : 'ctbk.dev'
    return () => { document.title = 'ctbk.dev - Citi Bike Dashboard' }
  }, [info?.name, id])

  // Redirect to canonical /s/<slug> URL if we landed on a non-canonical form
  // (covers: old /stations/:id route, UUID, short_name, or a pre-rename
  // slug — an alias).
  // Guard against firing with stale info from the previous station — when the
  // id changes we null out info first, but React runs effects together and
  // this effect's `info` snapshot may still be the previous station's until
  // the next render. So verify info identifies the current URL id.
  useEffect(() => {
    if (!info?.slug || !id) return
    const matchesCurrentId =
      info.slug === id || info.alias === id || info.short_name === id || info.gbfs_station_id === id
    if (!matchesCurrentId) return
    // Also normalizes the path's spelling: Workers Assets 307s a slug's `+`
    // to `%2B` (and stub paths may carry a trailing `/`); show `/s/a+b`.
    const canonical = `/s/${info.slug}`
    if (id !== info.slug || window.location.pathname !== canonical) {
      navigate(`${canonical}${window.location.search}${window.location.hash}`, { replace: true })
    }
  }, [info, id, navigate])

  if (!id) return <Box p={4}><Typography>No station ID in URL</Typography></Box>

  const title = info?.name ?? `Station ${id}`
  const subtitleParts: string[] = []
  if (info?.short_name) subtitleParts.push(`#${info.short_name}`)
  if (info?.capacity != null) subtitleParts.push(`${info.capacity} docks`)
  if (info?.station_type) subtitleParts.push(info.station_type)
  if (retired && info?.first_seen && info.last_seen) subtitleParts.push(`${info.first_seen} – ${info.last_seen}`)
  else if (info?.first_seen) subtitleParts.push(`since ${info.first_seen}`)

  // Use station-history-sourced lat/lon for the map (so the marker matches the
  // pair-data dataset). Fall back to GBFS info if not yet loaded.
  const mapStations = stations ?? {}
  const mapShortName = info?.short_name
  const mapCenter: [number, number] | null =
    mapShortName && mapStations[mapShortName]
      ? [mapStations[mapShortName].lat, mapStations[mapShortName].lng]
      : info?.lat != null && info?.lon != null
        ? [info.lat, info.lon]
        : null

  const mapsUrl = info?.lat != null && info?.lon != null
    ? `https://www.google.com/maps?q=${info.lat},${info.lon}`
    : null

  const section = new URLSearchParams(location.search).get(SECTION_PARAM)
  const sectionReady = section === 'trips' || section === 'rides'
    ? (rollupEnabled ? !!rollupData || rollupNoData : processedTripsRows !== null)
    : section === 'map' ? !!stations : true
  return (
    <Box p={{ xs: 1, sm: 2, md: 3 }} maxWidth={1200} mx="auto" data-og-page-ready={!!info && (!hasAvail || !!data) && sectionReady}>
      <Typography id="overview" variant="h5" gutterBottom>
        {title}
        {retired && (
          <Box
            component="span"
            sx={{
              ml: 1.5, px: 1, py: 0.25, borderRadius: 1, fontSize: '0.5em', verticalAlign: 'middle',
              letterSpacing: '0.04em', textTransform: 'uppercase',
              border: 1, borderColor: 'text.disabled', color: 'text.secondary',
            }}
          >
            retired{info?.last_seen ? ` ${info.last_seen.slice(0, 4)}` : ''}
          </Box>
        )}
      </Typography>
      {(subtitleParts.length > 0 || mapsUrl) && (
        <Typography variant="body2" color="text.secondary" gutterBottom>
          {subtitleParts.join(' · ')}
          {mapsUrl && (
            <>
              {subtitleParts.length > 0 ? ' · ' : ''}
              <a href={mapsUrl} target="_blank" rel="noopener noreferrer" style={{ color: 'inherit' }}>
                Google Maps ↗
              </a>
            </>
          )}
        </Typography>
      )}

      {!hasAvail && (
        <Typography variant="body2" color="text.secondary" sx={{ my: 2 }}>
          No availability data: {retired ? `this station was retired${info?.last_seen ? ` (last ride ${info.last_seen})` : ''}` : 'this station never appeared in the live feed'}
          {' '}before live tracking began ({new Date(GENESIS_S * 1000).toISOString().slice(0, 10)}).
          Ride history is below.
        </Typography>
      )}

      {hasAvail && (<>
        <Typography id="availability" variant="body2" color="text.secondary" gutterBottom>
          {data ? `${data.rows.length.toLocaleString()} snapshots · ` : ''}
          {formatTimeRange(range)}
          {data?.last_polled_at != null && (
            <>
              {' · '}
              <TimeAgo at={data.last_polled_at} prefix="updated" />
            </>
          )}
          {data && data.rows.length > 0 && fromS <= data.rows[0].ts + 0.05 * rangeDuration / 1000 && (
            <>
              {' · '}
              <span title="Scraping began on this date — no older data available">
                ⟵ start of data ({new Date(data.rows[0].ts * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })})
              </span>
            </>
          )}
        </Typography>

        <Box my={1} display="flex" alignItems="center" gap={2} flexWrap="wrap">
          {/* Clicking "Latest" while already tracking still kicks `nowMs` so a
              stale window jumps forward immediately (setRange alone would
              no-op — the param value is unchanged). */}
          <RangeWidthControl value={range} minMs={GENESIS_S * 1000} onChange={(r) => { if (r.timestamp === null) setNowMs(Date.now()); setRange(r) }} />
          <BinSelect
            value={binMs > 0 ? binMs : undefined}
            onChange={(ms) => setBinMs(ms ?? 0)}
            presets={AVAIL_BIN_PRESETS}
            disabledMs={availDisabledBins(rangeDuration)}
            disabledTitle={'Bin ≥ range — would render < 2 points.'}
          />
          {binMs === 0 && data?.binS != null && (
            <Typography variant="body2" sx={{ opacity: 0.7 }}>
              ({binLabel(data.binS)})
            </Typography>
          )}
        </Box>

        {error && (
          <Typography color="error">Error: {error}</Typography>
        )}

        {/* `chartContainerRef` measures the chart's available width for
          * `pickAvailBinAuto`. Wrapping the spinner + chart together keeps the
          * observed width stable across loading→loaded transitions.
          *
          * Negative `mx` cancels the page-level `Box p={{ xs: 1, sm: 2, md: 3 }}`
          * padding so the chart spans edge-to-edge — important on mobile where
          * the y-axis (40px) already eats a meaningful chunk. */}
        <Box ref={chartContainerRef} sx={{ mx: { xs: -1, sm: -2, md: -3 } }}>
          {!data && !error && (
            <Box display="flex" flexDirection="column" alignItems="center" gap={1} p={4}>
              <CircularProgress />
              <Typography variant="body2" sx={{ opacity: 0.7 }}>
                Loading availability — {formatDuration(rangeDuration)}
                {(() => {
                  const binS = binMs > 0
                    ? Math.floor(binMs / 1000)
                    : pickAvailBinAuto(rangeDuration / 1000, availViewportPx)
                  return ` × ${binLabel(binS)}`
                })()}
              </Typography>
            </Box>
          )}

          {data && data.rows.length > 0 && (
            <Box sx={{ position: 'relative' }}>
              <Box sx={{ opacity: rangeQuery.isFetching ? 0.4 : 1, transition: 'opacity 120ms' }}>
                <StationAvailabilityChart
                  rows={data.rows}
                  capacity={info?.capacity ?? null}
                  visibleFromS={fromS}
                  visibleToS={toS}
                  clampMinS={GENESIS_S}
                  binS={data.binS}
                  onPan={onAvailPan}
                />
              </Box>
              {rangeQuery.isFetching && (
                <Box sx={{
                  position: 'absolute', inset: 0,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  pointerEvents: 'none',
                }}>
                  <CircularProgress />
                </Box>
              )}
            </Box>
          )}

          {data && data.rows.length === 0 && (
            <Typography>No data yet for today.</Typography>
          )}
        </Box>

        {/* OverviewAvailabilityChart was a separate "Mean bikes — daily bins"
          * plot showing the full station history. It's been folded into the
          * main chart's controls (Range + Bin selectors above) — pick e.g.
          * Range=1y, Bin=1d to reproduce that view. Removed 2026-05-01. */}

        {/* Station-minute states (`smg-v1`): the same window as the chart
          * above (`r`), its own auto bin; drag-pan moves both. */}
        {info?.short_name && (
          <Box sx={{ mt: 2, mx: { xs: -1, sm: -2, md: -3 } }}>
            <Typography id="states" variant="h6" sx={{ px: { xs: 1, sm: 2, md: 3 }, mb: 0.5 }}>Station state</Typography>
            <Box sx={{ px: { xs: 1, sm: 2, md: 3 } }}>
              <SmgPanel
                sel={smgSel}
                fromS={fromS}
                toS={toS}
                onPan={onAvailPan}
                clampMinS={GENESIS_S}
                height={220}
                summary
              />
            </Box>
            <Typography id="by-day" variant="h6" sx={{ px: { xs: 1, sm: 2, md: 3 }, mt: 2, mb: 0.5 }}>By day and time</Typography>
            <Box sx={{ px: { xs: 1, sm: 2, md: 3 } }}>
              <SmgGrid sel={smgSel} fromS={fromS} toS={toS} />
            </Box>
            <Typography id="by-hour" variant="h6" sx={{ px: { xs: 1, sm: 2, md: 3 }, mt: 2, mb: 0.5 }}>By hour of day</Typography>
            <Box sx={{ px: { xs: 1, sm: 2, md: 3 } }}>
              <SmgByHour sel={smgSel} fromS={fromS} toS={toS} />
            </Box>
          </Box>
        )}
      </>)}

      {mapCenter && mapShortName && (
        <>
          <Box id="map"
            ref={setMapEl}
            sx={{
              height: mapHeight,
              width: '100%',
              mt: 3,
              borderRadius: 1,
              overflow: 'hidden',
            }}
          >
            <StationMap
              stations={mapStations}
              selectedId={mapShortName}
              setSelectedId={(sid) => { if (sid && sid !== mapShortName) navigate(`/s/${sid}`) }}
              onMarkerHover={onMarkerHover}
              pairCounts={pairCounts}
              center={mapCenter}
              focus={{
                lat: mapCenter[0],
                lng: mapCenter[1],
                // The selected circle's tooltip names stations present this
                // month; label the ring only when there's none.
                label: mapStations[mapShortName] ? undefined : `${title}${retired ? ' (retired)' : ''}`,
              }}
              zoom={15}
              scrollWheelZoom
              style={{ height: '100%', width: '100%' }}
              overlay={
                availableMonths.length > 0 && effMapMonth ? (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, pointerEvents: 'auto' }}>
                    Citi Bike rides,{' '}
                    <select
                      value={effMapMonth}
                      onChange={(e) => setMapMonth(e.target.value)}
                      style={{
                        background: 'transparent',
                        color: 'white',
                        border: '1px solid rgba(255,255,255,0.3)',
                        borderRadius: 3,
                        padding: '0 4px',
                        fontSize: 12,
                        cursor: 'pointer',
                      }}
                    >
                      {availableMonths.map((m) => (
                        <option key={m} value={m} style={{ color: 'black' }}>{formatMonth(m)}</option>
                      ))}
                    </select>
                  </span>
                ) : null
              }
            />
          </Box>
          {/* Drag handle: 14px-tall strip beneath the map with a centered
            * "grip" mark for visual affordance. Cursor changes to ns-resize
            * on hover. Drags adjust `mapHeight`, persisted in
            * `sessionStorage` via the `useEffect` above. */}
          <Box
            onMouseDown={handleResizeStart}
            sx={{
              height: 14,
              width: '100%',
              cursor: 'ns-resize',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: (theme) =>
                theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)',
              borderRadius: '0 0 4px 4px',
              '&:hover': {
                backgroundColor: (theme) =>
                  theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.12)',
              },
              userSelect: 'none',
            }}
            aria-label="Resize map"
            role="separator"
          >
            {/* Grip mark: a short horizontal bar centered in the strip */}
            <Box
              sx={{
                width: 40,
                height: 4,
                borderRadius: 2,
                backgroundColor: (theme) =>
                  theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.45)' : 'rgba(0,0,0,0.35)',
              }}
            />
          </Box>
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>
            <a href={`/stations?lat=${mapCenter[0].toFixed(4)}&lng=${mapCenter[1].toFixed(4)}&z=16&s=${mapShortName}`}>
              view on full map →
            </a>
          </Typography>
        </>
      )}

      {rollupEnabled && (
        <Box id="trips" sx={{ mt: 4 }}>
          <Typography variant="subtitle1" gutterBottom>
            Monthly trips <span style={{ fontSize: '0.75em', opacity: 0.6 }}>(rollup path)</span>
          </Typography>
          <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap', mb: 1 }}>
            <RangeWidthControl value={tripsRange} onChange={setTripsRange} />
            <BinSelect
              value={tripsBinMs > 0 ? tripsBinMs : undefined}
              onChange={(ms) => setTripsBinMs(ms ?? 0)}
            />
            <Toggle
              look="dots"
              className={controlCss.radios}
              legend="Include"
              options={[
                { label: 'Both', value: 'both' },
                { label: 'Starts', value: 'start' },
                { label: 'Ends', value: 'end' },
              ]}
              value={tripsDocking}
              onChange={setTripsDocking}
            />
          </Box>
          {rollupQuery.isPending && !rollupData && (
            <Typography variant="body2" sx={{ opacity: 0.65 }}>Loading rollup data…</Typography>
          )}
          {rollupNoData && (
            <Typography variant="body2" sx={{ opacity: 0.65 }}>
              No rollup data yet (backend in progress).
            </Typography>
          )}
          {rollupError && !rollupNoData && (
            <Typography color="error" variant="body2">Rollup error: {rollupError}</Typography>
          )}
          {rollupData && rollupData.rows.length > 0 && (
            <>
              <RollupTripsChart
                rows={rollupData.rows}
                binMs={rollupData.binMs}
                metric={tripsYAxis === 'Ride minutes' ? 'ride_minutes' : 'count'}
                height={500}
              />
              <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>
                tier: {rollupData.tier} · bin: {rollupData.binMs}ms · rows: {rollupData.rows.length.toLocaleString()}
              </Typography>
            </>
          )}
          {rollupData && rollupData.rows.length === 0 && !rollupQuery.isPending && (
            <Typography variant="body2" sx={{ opacity: 0.65 }}>No rows in window.</Typography>
          )}
          {info?.short_name && (
            <Box id="rides" sx={{ mt: 3 }}>
              <Typography variant="subtitle2" gutterBottom>
                Rides
                {ridesPair && (
                  <span style={{ fontSize: '0.75em', opacity: 0.7, marginLeft: 6 }}>
                    (paired with #{ridesPair})
                  </span>
                )}
              </Typography>
              <RidesTable
                station={info.short_name}
                counterpartStation={ridesPair}
                side={ridesSide}
                fromS={ridesFromS}
                toS={ridesToS}
              />
            </Box>
          )}
        </Box>
      )}

      {!rollupEnabled && processedTripsRows && processedTripsRows.length === 0 && (
        <Box id="trips" sx={{ mt: 4 }}>
          <Typography variant="subtitle1" gutterBottom>Monthly trips</Typography>
          <Typography variant="body2" sx={{ opacity: 0.65 }}>
            No monthly trip aggregations are indexed for this station yet.
          </Typography>
        </Box>
      )}

      {!rollupEnabled && processedTripsRows && processedTripsRows.length > 0 && (
        <Box id="trips" sx={{ mt: 4 }}>
          <Typography variant="subtitle1" gutterBottom>Monthly trips</Typography>
          <YmrgtbChart
            rows={processedTripsRows}
            closures={closures}
            style={{ width: '100%', height: 500 }}
            config={{
              yAxis: tripsYAxis,
              stackBy: tripsStackBy,
              stackPercents: tripsStackPercent,
              regions: Regions,  // per-station files collapse region; filter is no-op
              userTypes: tripsUserTypes,
              genders: tripsGenders,
              rideableTypes: tripsRideableTypes,
              start: '2013-06',
              end: '2099-01',
              rollingAvgs: tripsRollingAvgs,
              extraFilter: (r) => !r.Docking || tripsDocking === 'both' || r.Docking === tripsDocking,
            }}
            yAxisRevision={[
              tripsYAxis,
              tripsStackBy,
              tripsStackPercent,
              [...tripsUserTypes].sort().join(','),
              [...tripsGenders].sort().join(','),
              [...tripsRideableTypes].sort().join(','),
              tripsDocking,
              tripsRollingAvgs.join(','),
            ].join('|')}
          />
          <details
            className={css.controls}
            open={!tripsControlsClosed}
            onToggle={(e) => setTripsControlsClosed(!(e.target as HTMLDetailsElement).open)}
          >
            <summary style={{ paddingLeft: '1em' }}><span className={css.settingsGear}>⚙</span>️</summary>
            <div style={{ display: 'flex', flexWrap: 'wrap', paddingLeft: '1em' }}>
              <Toggle
                look="dots"
                className={controlCss.radios}
                legend="Stack by"
                options={[
                  { label: 'None', value: 'None' },
                  { label: 'Docking', value: 'Docking' },
                  { label: 'User Type', value: 'User Type' },
                  { label: 'Bike Type', value: 'Rideable Type' },
                  { label: 'Gender', value: 'Gender' },
                ]}
                value={tripsStackBy}
                onChange={setTripsStackBy}
              />
              <Toggle
                look="dots"
                className={controlCss.radios}
                legend="Y Axis"
                options={[
                  { label: 'Rides', value: 'Rides' },
                  { label: 'Minutes', value: 'Ride minutes' },
                ]}
                value={tripsYAxis}
                onChange={setTripsYAxis}
              />
              <div className={controlCss.control}>
                <Checkbox
                  label="12mo avg"
                  checked={tripsRollingAvgs.includes(12)}
                  cb={(v) => setTripsRollingAvgs(v ? [12] : [])}
                />
                <Checkbox
                  label="Stack %"
                  checked={tripsStackPercent}
                  cb={setTripsStackPercent}
                />
              </div>
              <Toggle
                look="dots"
                className={controlCss.radios}
                legend="Include"
                options={[
                  { label: 'Both', value: 'both' },
                  { label: 'Starts', value: 'start' },
                  { label: 'Ends', value: 'end' },
                ]}
                value={tripsDocking}
                onChange={setTripsDocking}
              />
              <Checklist
                label="User Type"
                data={UserTypes.map((ut) => ({
                  name: ut, label: UserTypeDisplayNames[ut], data: ut,
                  checked: tripsUserTypes.includes(ut),
                }))}
                cb={setTripsUserTypes}
              />
              <Checklist
                label="Bike Type"
                data={RideableTypes.map((rt) => ({
                  name: rt, label: rt, data: rt,
                  checked: tripsRideableTypes.includes(rt),
                }))}
                cb={setTripsRideableTypes}
              />
              <Checklist
                label="Gender"
                data={Genders.map((g) => ({
                  name: g, label: g, data: g,
                  checked: tripsGenders.includes(g),
                }))}
                cb={setTripsGenders}
              />
            </div>
          </details>
        </Box>
      )}
    </Box>
  )
}

/** Earliest UTC date for which any avail-agg shard exists (also the floor
 *  of any GBFS-availability query — older data simply doesn't exist). The
 *  compactor + backfill cover data from 2026-04-07 onward. */
const GENESIS_S = Math.floor(new Date('2026-04-07T00:00:00Z').getTime() / 1000)
/** Widest window that refetches every minute in Latest mode. */
const LIVE_REFRESH_MAX_MS = 24 * 60 * 60 * 1000
