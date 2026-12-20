/**
 * `/api/rides` (pyrmts-geo rides pyramid), framework-free: shared by the page's TSQ hooks
 * (`ridesV1.ts`) and the worker's share cards (`server/home-card.ts`).
 *
 * Two modes:
 * - `regions` omitted → one system-wide query (bbox = NYC+JC+HOB+buffer).
 *   Every output row gets `Region: 'NYC'` as a stub (region-stack-by /
 *   region-filter are no-ops). For "I just want totals" use cases.
 * - `regions: ['NYC', 'JC', 'HOB']` (or any subset) → N parallel queries,
 *   each with `cells=<region's S2 cover>` so the pyramid sums only
 *   that region's cells. Output rows carry the matching `Region`, so
 *   downstream `buildTraces` can stack/filter by region naturally.
 */
import { minimalCover, s2Index, type SpatialSet } from 'pyrmts-geo'
import type { ProcessedRow } from '../chart/ymrgtb-traces'
import type { Region } from '../data'

/** bbox covering NYC + JC + HOB + a generous buffer. */
export const SYSTEM_BBOX = '40.5,-74.2,41.0,-73.7' as const

/** Earliest tripdata month — Citi Bike launched mid-2013. */
const DATA_START_ISO = '2013-06-01T00:00:00Z'

export type Anchor = 'start' | 'end'
export type Pyramid = 'rides'

/** Which CFW worker to hit. `prod` = `ctbk-gbfs-api`, `dev` =
 *  `ctbk-gbfs-api-dev`. Use `dev` for iterating on backend changes
 *  (set up via `[env.dev]` in `gbfs/api/wrangler.toml`). Routed only for
 *  rides hits — avail, station, totals stay on prod. */
export type ApiTarget = 'prod' | 'dev'
export const RIDES_API: Record<ApiTarget, string> = {
  prod: 'https://ctbk-gbfs-api.hccs-ctbk.workers.dev',
  dev: 'https://ctbk-gbfs-api-dev.hccs-ctbk.workers.dev',
}

interface RidesV1Row {
  dt: number             // unix ms (bucket start)
  gender: string         // 'unknown' | 'male' | 'female'
  user_type: string      // 'Subscriber' | 'Customer'
  bike_type: string      // 'classic_bike' | 'electric_bike' | 'docked_bike'
  count: number
  duration: number       // seconds
  [k: string]: number | string | undefined
}

interface RidesV1Response {
  records: RidesV1Row[]
  reducer: string
  anchor: Anchor
  plan: {
    outputTier: string
    outputBin: string
    outputRes: number
    outputCells: string[]
  }
}

export type RegionCovers = Record<Region, SpatialSet<string>>

/** Stations static asset shape (`/assets/stations-regional.json`, written by `ctbk stations-regional`). */
type Station = { lat: number; lng: number; region: Region; name?: string }
export type StationsRegional = Record<string, Station>
export const STATIONS_REGIONAL = '/assets/stations-regional.json'

/** S2 levels materialized in the v3 pyramid (see `specs/done/rides-pyramid-v3.md`).
 *  `finestLevel` = where stations get cell-ified before minimalCover compacts.
 *  `coarsestLevel` = highest the cover is allowed to roll up to (= shallowest
 *  materialized level — going coarser would have no shard to query). */
export const V3_FINEST_LEVEL = 15
export const V3_COARSEST_LEVEL = 10

/** Citi Bike's `user_type` → ctbk's `User Type`. */
const USER_TYPE_MAP: Record<string, 'Annual' | 'Daily'> = {
  Subscriber: 'Annual',
  Customer: 'Daily',
}

/** API gender string → ctbk's Gender int (matches static JSON's `Gender` column). */
const GENDER_MAP: Record<string, number> = {
  unknown: 0,
  male: 1,
  female: 2,
}

/** v3 region covers via `s2Index.minimalCover`. For each region R:
 *  - include = stations in R (mapped to leaf cells at `V3_FINEST_LEVEL`)
 *  - system  = ALL stations (across all regions) at the same level
 *  - cover   = minimalCover(...) — mixed-resolution + lineage-disjoint, with
 *              `coarsestLevel = V3_COARSEST_LEVEL` (= shallowest materialized
 *              level in the pyramid). Returned as `{ include, exclude }` per
 *              region; the endpoint accepts both via `cells=` + `cells.exclude=`. */
export function regionCovers(stations: StationsRegional): RegionCovers {
  const leafByStation = Object.values(stations).map((s) => ({
    region: s.region,
    cell: s2Index.latLngToCell(s.lat, s.lng, V3_FINEST_LEVEL),
  }))
  const system = Array.from(new Set(leafByStation.map((x) => x.cell)))
  const out: RegionCovers = {
    NYC: { include: [], exclude: [] },
    JC:  { include: [], exclude: [] },
    HOB: { include: [], exclude: [] },
  } as RegionCovers
  for (const r of Object.keys(out) as Region[]) {
    const include = Array.from(new Set(
      leafByStation.filter((x) => x.region === r).map((x) => x.cell),
    ))
    if (include.length === 0) continue
    out[r] = minimalCover(s2Index, include, system, {
      allowSubtraction: true,
      coarsestLevel: V3_COARSEST_LEVEL,
    })
  }
  return out
}

export interface FetchRidesArgs {
  apiBase: string
  /** Inclusive start; defaults to data start (2013-06). */
  from?: Date
  /** Exclusive end; defaults to "now + 1mo" so the current incomplete month
   *  is included. */
  to?: Date
  anchor?: Anchor
  /** One query per region (each filtered to its cell cover), rows tagged
   *  with `Region`; omitted: one system-wide query, every row tagged `'NYC'`. */
  regions?: readonly Region[]
  /** Required with `regions`. */
  covers?: RegionCovers
  /** Pyramid route to query: `/api/rides` (canonical station rows;
   *  `specs/rides-rekey.md`). Kept as a pin for future pyramids. */
  pyramid?: Pyramid
}

/** The request window, as `useRidesV1`'s query key and `fetchRides` use it. */
export function ridesWindow(from?: Date, to?: Date): { fromIso: string, toIso: string } {
  return {
    fromIso: (from ?? new Date(DATA_START_ISO)).toISOString(),
    toIso: (to ?? defaultTo()).toISOString(),
  }
}

/** Region calls fan out in parallel — total wall time = slowest region. Cold
 *  ~5-9s (the api worker fetches shards from R2), warm via its edge cache <100ms. */
export async function fetchRides({ apiBase, from, to, anchor = 'start', regions, covers, pyramid = 'rides' }: FetchRidesArgs): Promise<ProcessedRow[]> {
  const { fromIso, toIso } = ridesWindow(from, to)
  type Spec = { region: Region | null; include: string[] | null; exclude: string[] }
  const specs: Spec[] = !regions
    ? [{ region: null, include: null, exclude: [] }]
    : regions.map((r) => {
      if (!covers) throw new Error('fetchRides: `regions` needs `covers`')
      const cov = covers[r]
      return { region: r, include: cov.include, exclude: cov.exclude }
    })
  const perRegion = await Promise.all(specs.map(async ({ region, include, exclude }) => {
    const url = new URL(`${apiBase}/api/${pyramid}`)
    const sp = url.searchParams
    sp.set('anchor', anchor)
    sp.set('from', fromIso)
    sp.set('to', toIso)
    sp.set('bbox', SYSTEM_BBOX)
    sp.set('reducer', 'sum')
    if (pyramid === 'rides') {
      // `rides` materializes a calendar family ({1,2,3,6}mo + 1y), so `1mo`
      // is served from the `1mo` tier where sealed; the un-closed tip
      // het-tiles from finer tiers at serve time (`specs/rides-v5.md`).
      // `bin=` accepts any pyrmts Duration now — not just calendar ones.
      sp.set('bin', '1mo')
    } else {
      sp.set('bin_budget', '200')
    }
    sp.set('cell_budget', '16')
    if (include) sp.set('cells', include.join(','))
    if (exclude.length) sp.set('cells.exclude', exclude.join(','))
    const res = await fetch(url.toString())
    if (!res.ok) throw new Error(`/api/${pyramid}: HTTP ${res.status}`)
    const body = (await res.json()) as RidesV1Response
    const regionTag: Region = region ?? 'NYC'
    return body.records.map((row) => apiRowToProcessed(row, regionTag))
  }))
  return perRegion.flat()
}

function defaultTo(): Date {
  const d = new Date()
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))
}

export function apiRowToProcessed(row: RidesV1Row, region: Region): ProcessedRow {
  const d = new Date(row.dt)
  const year = d.getUTCFullYear()
  const month = d.getUTCMonth() + 1
  const m = `${year}-${String(month).padStart(2, '0')}`
  const userType = USER_TYPE_MAP[row.user_type] ?? 'Annual'
  const genderInt = GENDER_MAP[row.gender] ?? 0
  const rideableRaw = row.bike_type
  return {
    Year: year,
    Month: month,
    Count: row.count,
    Duration: row.duration,
    Region: region,
    'User Type': userType,
    Gender: genderInt,
    'Rideable Type': rideableRaw,
    m,
    Rides: row.count,
    'Ride minutes': row.duration / 60,
    GenderStr: genderInt === 1 ? 'Men' : genderInt === 2 ? 'Women' : 'Unknown',
    RideableTypeStr:
      rideableRaw === 'classic_bike' || rideableRaw === 'docked_bike' ? 'Classic'
        : rideableRaw === 'electric_bike' ? 'Electric'
          : 'Unknown',
  }
}
