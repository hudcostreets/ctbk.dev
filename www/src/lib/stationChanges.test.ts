import { codesParam } from 'use-prms'
import { describe, expect, it } from 'vitest'
import { dayLabel, eventKey, groupByMonth, kindCounts, KIND_CODES, KINDS, longDate, type ChangeEvent } from './stationChanges'

const ev = (date: string, kind: ChangeEvent['kind'], id: string): ChangeEvent =>
  ({ date, kind, id, name: `Station ${id}`, lat: 40.7, lng: -74, docks: 20 })

const EVENTS = [
  ev('2026-12-17', 'moved', '4116.03'),
  ev('2026-12-17', 'closed', '3460.01'),
  ev('2026-12-01', 'opened', '5769.08'),
  ev('2026-11-28', 'renumbered', '3593.11'),
  ev('2026-10-22', 'renamed', '6912.01'),
]

describe('stationChanges', () => {
  it('labels dates in UTC', () => {
    expect([dayLabel('2026-12-01'), dayLabel('2026-04-06'), longDate('2026-12-21')]).toEqual(['Dec 1', 'Apr 6', 'Dec 21, 2026'])
  })

  it('groups newest-first events by month', () => {
    expect(groupByMonth(EVENTS).map(g => [g.id, g.label, g.events.map(eventKey)])).toEqual([
      ['2026-12', 'December 2026', ['moved:4116.03:2026-12-17', 'closed:3460.01:2026-12-17', 'opened:5769.08:2026-12-01']],
      ['2026-11', 'November 2026', ['renumbered:3593.11:2026-11-28']],
      ['2026-10', 'October 2026', ['renamed:6912.01:2026-10-22']],
    ])
  })

  it('counts kinds', () => {
    expect(kindCounts(EVENTS)).toEqual({ moved: 1, renumbered: 1, opened: 1, reopened: 0, closed: 1, renamed: 1 })
  })

  it('encodes the kind filter as `?k=` codes, omitted when every kind is shown', () => {
    const k = codesParam(KINDS, KIND_CODES)
    expect([k.encode(['moved', 'closed']), k.encode([...KINDS]), k.decode('mc'), k.decode(undefined)])
      .toEqual(['mc', undefined, ['moved', 'closed'], [...KINDS]])
  })
})
