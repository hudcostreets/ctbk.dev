import { describe, expect, it } from 'vitest'
import { agePicked, agePickRange, birthMonth, parseBirthDate } from './stationAge'

describe('parseBirthDate', () => {
  it('is UTC midnight, so days are 24 h apart across a DST change', () => {
    expect(parseBirthDate('200801')).toBe(Date.UTC(2020, 7, 1))
    expect(parseBirthDate('200309') - parseBirthDate('200307')).toBe(2 * 86_400_000)
  })
})

describe('birthMonth', () => {
  it('is the UTC month, as YYMM', () => {
    expect(birthMonth(Date.UTC(2020, 7, 1))).toBe('2008')
    expect(birthMonth(Date.UTC(2020, 6, 31, 23, 59))).toBe('2007')
    expect(birthMonth(Date.UTC(2009, 11, 31))).toBe('0912')
  })
})

describe('agePickRange', () => {
  it('near: ±5% of the range, clamped to the bar', () => {
    expect([agePickRange(0.5, 'near'), agePickRange(0.02, 'near'), agePickRange(1.3, 'near')]).toEqual([
      [0.45, 0.55],
      [0, 0.07],
      [0.95, 1],
    ])
  })

  it('above / below: from the value to the bar\'s end', () => {
    expect([agePickRange(0.25, 'above'), agePickRange(0.25, 'below'), agePickRange(-1, 'above')]).toEqual([
      [0.25, 1],
      [0, 0.25],
      [0, 1],
    ])
  })
})

describe('agePicked', () => {
  it('clamps stations newer than the births file to the newest end', () => {
    expect([0.3, 0.6, Infinity].map((t) => [agePicked(t, [0.5, 1]), agePicked(t, [0, 0.5]), agePicked(t, [0.95, 1])])).toEqual([
      [false, true, false],
      [true, false, false],
      [true, false, true],
    ])
  })
})
