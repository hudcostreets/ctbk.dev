/**
 * `station-changes.json` (written monthly by `ctbk station-luc-build`, see `ctbk/station_changes.py`):
 * stations opened, closed, moved, renumbered and renamed in the daily GBFS feed, newest first.
 */
import type { CodeMap } from 'use-prms'

export type Kind = 'moved' | 'renumbered' | 'opened' | 'reopened' | 'closed' | 'renamed'
export const KINDS: readonly Kind[] = ['moved', 'renumbered', 'opened', 'reopened', 'closed', 'renamed']

export const KIND_LABEL: Record<Kind, string> = {
  moved: 'Moved',
  renumbered: 'Renumbered',
  opened: 'Opened',
  reopened: 'Reopened',
  closed: 'Closed',
  renamed: 'Renamed',
}

/** `?k=` codes: `?k=mc` shows moves and closures. */
export const KIND_CODES: CodeMap<Kind> = { moved: 'm', renumbered: 'n', opened: 'o', reopened: 'r', closed: 'c', renamed: 'a' }

export interface StationRef {
  id: string
  name: string
  lat: number
  lng: number
  docks: number | null
}

export interface ChangeEvent extends StationRef {
  date: string
  kind: Kind
  /** moved / renumbered: the station it replaced (and the day that one closed); renamed: the old name. */
  from?: Partial<StationRef> & { name: string, closed?: string }
  /** reopened: the day it had closed. */
  closed?: string
  /** moved / renumbered: meters between the old and new station. */
  m?: number
}

export interface StationChanges {
  first: string
  through: string
  events: ChangeEvent[]
}

export const eventKey = (e: ChangeEvent) => `${e.kind}:${e.id}:${e.date}`

const utc = (date: string) => new Date(`${date}T00:00:00Z`)
const fmt = (opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { ...opts, timeZone: 'UTC' })
const DAY = fmt({ month: 'short', day: 'numeric' })
const LONG = fmt({ month: 'short', day: 'numeric', year: 'numeric' })
const MONTH = fmt({ month: 'long', year: 'numeric' })

/** `2026-12-17` → `Dec 17` */
export const dayLabel = (date: string) => DAY.format(utc(date))
/** `2026-12-17` → `Dec 17, 2026` */
export const longDate = (date: string) => LONG.format(utc(date))

export interface MonthGroup {
  /** `2026-12`: the section's anchor, which the Slack notice links to. */
  id: string
  label: string
  events: ChangeEvent[]
}

/** Consecutive runs of same-month events (input is newest first). */
export function groupByMonth(events: ChangeEvent[]): MonthGroup[] {
  const groups: MonthGroup[] = []
  for (const e of events) {
    const id = e.date.slice(0, 7)
    const last = groups[groups.length - 1]
    if (last?.id === id) last.events.push(e)
    else groups.push({ id, label: MONTH.format(utc(`${id}-01`)), events: [e] })
  }
  return groups
}

export function kindCounts(events: ChangeEvent[]): Record<Kind, number> {
  const counts = Object.fromEntries(KINDS.map(k => [k, 0])) as Record<Kind, number>
  for (const e of events) counts[e.kind] += 1
  return counts
}
