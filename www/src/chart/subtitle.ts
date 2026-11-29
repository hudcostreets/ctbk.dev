import {
  Gender,
  Genders,
  Region,
  Regions,
  RideableType,
  RideableTypes,
  StackBy,
  UserType,
  UserTypeDisplayNames,
  UserTypes,
} from '../data'

export interface SubtitleState {
  regions: Region[]
  rideableTypes: RideableType[]
  userTypes: UserType[]
  genders: Gender[]
  stackBy: StackBy
  stackPercents: boolean
}

/** Selected values in canonical order, if the filter excludes some (but not all) of them. */
function narrowed<T>(selected: T[], all: T[]): T[] | null {
  return selected.length > 0 && selected.length < all.length ? all.filter(v => selected.includes(v)) : null
}

/** One-line summary of the homepage chart's filters and stacking, shown under its title. */
export function chartSubtitle({ regions, rideableTypes, userTypes, genders, stackBy, stackPercents }: SubtitleState): string | undefined {
  const parts: string[] = []
  const r = narrowed(regions, Regions)
  if (r) parts.push(r.join('+'))
  const b = narrowed(rideableTypes, RideableTypes)
  if (b) parts.push(`${b.join('/')} bikes`)
  const u = narrowed(userTypes, UserTypes)
  if (u) parts.push(u.map(t => `${UserTypeDisplayNames[t]}s`).join('/'))
  const g = narrowed(genders, Genders)
  if (g) parts.push(g.map(v => v === 'Unknown' ? 'Unknown gender' : v).join('/'))
  const by = stackBy === 'None' ? null : stackBy === 'Rideable Type' ? 'Bike Type' : stackBy
  if (by) parts.push(stackPercents ? `% by ${by}` : `by ${by}`)
  return parts.length ? parts.join(', ') : undefined
}
