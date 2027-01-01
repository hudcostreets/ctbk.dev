import { noteHoverTrace, noteLayers } from 'pltly/plotly'
import { describe, expect, it } from 'vitest'
import { activeFractions, activeRollingAvg, inactiveNotes, inactiveSpans, spanDays, spanLabel, spanText, type InactiveSpan } from './inactive'

const closure: InactiveSpan = { from: '2023-09-01', to: '2023-09-30', exact: true }
const gap: InactiveSpan = { from: '2024-02-01', to: '2024-11-30', exact: false }

describe('inactiveNotes', () => {
  it('notes a closure by day and an inferred gap by month', () => {
    expect(inactiveNotes([closure, gap]).map(({ id, title, x0, x1 }) => ({ id, title, x0, x1 }))).toEqual([
      { id: '2023-09-01', title: 'Station inactive', x0: '2023-09-01', x1: '2023-09-30' },
      { id: '2024-02-01', title: 'Station inactive', x0: '2024-02', x1: '2024-11' },
    ])
  })
  it("bands each from midpoint to midpoint of its months' slots on the monthly bars", () => {
    const { shapes, annotations } = noteLayers(inactiveNotes([closure, gap]), { period: 'month' })
    expect(shapes.map(({ x0, x1 }) => [x0, x1])).toEqual([
      ['2023-08-16 12:00', '2023-09-16'],
      ['2024-01-16 12:00', '2024-11-16'],
    ])
    expect(annotations.map(({ x, text }) => [x, text])).toEqual([['2023-09-16', 'ⓘ'], ['2024-11-16', 'ⓘ']])
  })
  it('adds a hover line on each month a span touches', () => {
    const trace = noteHoverTrace(inactiveNotes([closure, gap]), ['2023-08', '2023-09', '2023-10', '2024-02', '2024-11', '2024-12'])
    expect(trace?.x).toEqual(['2023-09', '2024-02', '2024-11'])
  })
})

describe('inactiveSpans', () => {
  it('keeps exact closures, drops inferred runs they overlap, sorts', () => {
    expect(inactiveSpans(
      [['2023-08-31', '2023-10-29'], ['2021-03-05', '2021-03-20']],
      [['2023-09', '2023-09'], ['2019-02', '2019-04']],
    )).toEqual([
      { from: '2019-02-01', to: '2019-04-30', exact: false },
      { from: '2021-03-05', to: '2021-03-20', exact: true },
      { from: '2023-08-31', to: '2023-10-29', exact: true },
    ])
  })
})

describe('spanText', () => {
  it('says what the span is, with a day count when exact', () => {
    expect(spanText({ from: '2023-08-31', to: '2023-10-29', exact: true })).toBe('no rides Aug 31 – Oct 29, 2023 (60 days)')
    expect(spanText(gap)).toBe("no rides Feb '24 – Nov '24")
  })
})

describe('spanLabel / spanDays', () => {
  it('formats exact and whole-month spans', () => {
    expect(spanLabel({ from: '2023-08-31', to: '2023-10-29', exact: true })).toBe('Aug 31 – Oct 29, 2023')
    expect(spanLabel({ from: '2024-01-13', to: '2025-02-02', exact: true })).toBe('Jan 13, 2024 – Feb 2, 2025')
    expect(spanLabel({ from: '2024-02-01', to: '2024-11-30', exact: false })).toBe("Feb '24 – Nov '24")
    expect(spanLabel({ from: '2024-02-01', to: '2024-02-29', exact: false })).toBe("Feb '24")
  })
  it('counts calendar days inclusively', () => {
    expect(spanDays({ from: '2023-08-31', to: '2023-10-29', exact: true })).toBe(60)
    expect(spanDays({ from: '2024-01-13', to: '2024-12-04', exact: true })).toBe(327)
  })
})

describe('activeFractions', () => {
  it('fraction of each month outside the spans', () => {
    const spans = [{ from: '2024-01-13', to: '2024-12-04', exact: true }]
    expect(activeFractions(['2023-12', '2024-01', '2024-06', '2024-12', '2025-01'], spans)).toEqual([1, 12 / 31, 0, 27 / 31, 1])
  })
})

describe('activeRollingAvg', () => {
  it('skips inactive months and weights partial ones', () => {
    // n=2: [10, 20, (off), 5 over half a month, 30]
    expect(activeRollingAvg([10, 20, 0, 5, 30], [1, 1, 0, 0.5, 1], 2)).toEqual([null, 15, null, 25 / 1.5, 35 / 1.5])
  })
})
