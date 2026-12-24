/**
 * TSQ hooks for `/api/rides` — pyrmts-geo rides pyramid (fetching and covers: `rides.ts`).
 */
import { keepPreviousData, useQuery, type UseQueryResult } from '@tanstack/react-query'
import {
  fetchRides, regionCovers, ridesWindow, RIDES_API, STATIONS_REGIONAL, V3_COARSEST_LEVEL, V3_FINEST_LEVEL,
  type Anchor, type ApiTarget, type Pyramid, type RegionCovers, type StationsRegional,
} from './rides'
import { localToPageHost } from '../lib/apiBase'
import type { ProcessedRow } from '../chart/ymrgtb-traces'
import type { Region } from '../data'

const API_BASE_BY_TARGET: Record<ApiTarget, string> = {
  prod: localToPageHost(import.meta.env.VITE_API_BASE ?? RIDES_API.prod),
  dev: import.meta.env.VITE_API_BASE_DEV ?? RIDES_API.dev,
}

/** v3 region covers (`regionCovers`) from `stations-regional.json`, computed once per page. */
export function useRegionCoversV3(enabled: boolean = true): UseQueryResult<RegionCovers> {
  return useQuery<RegionCovers>({
    queryKey: ['region-covers', 's2', V3_FINEST_LEVEL, V3_COARSEST_LEVEL],
    enabled,
    staleTime: Infinity,
    queryFn: async () => {
      const res = await fetch(STATIONS_REGIONAL)
      if (!res.ok) throw new Error(`stations-regional: HTTP ${res.status}`)
      return regionCovers((await res.json()) as StationsRegional)
    },
  })
}

interface UseRidesV1Args {
  /** Inclusive start; defaults to data start (2013-06). */
  from?: Date
  /** Exclusive end; defaults to "now + 1mo" so the current incomplete month
   *  is included. */
  to?: Date
  anchor?: Anchor
  /** If provided, fan out one query per region (each filtered to that
   *  region's cell cover). Output rows tagged with `Region`. If omitted,
   *  a single system-wide query runs and every row is tagged `'NYC'`. */
  regions?: readonly Region[]
  /** Pyramid route to query: `/api/rides` (canonical station rows;
   *  `specs/rides-rekey.md`). Kept as a pin for future pyramids. */
  pyramid?: Pyramid
  /** Which worker URL to hit. Default `'prod'`. `'dev'` points at the
   *  `ctbk-gbfs-api-dev` sibling worker for backend iteration without
   *  touching prod. Use via `?api=dev` URL param on `/v2`. */
  api?: ApiTarget
}

export function useRidesV1({
  from,
  to,
  anchor = 'start',
  regions,
  pyramid = 'rides',
  api = 'prod',
}: UseRidesV1Args = {}): UseQueryResult<ProcessedRow[]> {
  const apiBase = API_BASE_BY_TARGET[api]
  const { fromIso, toIso } = ridesWindow(from, to)
  // Region covers: live minimalCover (mixed res + exclude) computed from
  // stations-regional.json at FE startup, cached by TSQ. v5 sends the
  // same raw-S2 covers; the worker translates them to the station
  // vocabulary (`v5UserCover`).
  const minCovers = useRegionCoversV3()
  const covers = minCovers.data
  // Until the covers are in, the query is disabled: `isPending`, not `isLoading`. If they fail, it runs anyway, to
  // fail with their error instead of pending forever.
  const enabled = !regions || !!covers || minCovers.isError

  return useQuery<ProcessedRow[]>({
    queryKey: ['rides', api, pyramid, anchor, fromIso, toIso, regions?.join(',') ?? '__system__'],
    enabled,
    placeholderData: keepPreviousData,
    queryFn: () => {
      if (regions && !covers) throw minCovers.error
      return fetchRides({ apiBase, from: new Date(fromIso), to: new Date(toIso), anchor, regions, covers, pyramid })
    },
  })
}
