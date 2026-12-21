import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import type { StationChanges } from '../lib/stationChanges'

export function useStationChanges(): UseQueryResult<StationChanges> {
  return useQuery<StationChanges>({
    queryKey: ['station-changes'],
    staleTime: Infinity,
    queryFn: async () => {
      const res = await fetch('/assets/station-changes.json')
      if (!res.ok) throw new Error(`station-changes: HTTP ${res.status}`)
      return res.json() as Promise<StationChanges>
    },
  })
}
