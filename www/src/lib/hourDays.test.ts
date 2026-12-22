import { describe, expect, it } from 'vitest'
import { DAYS, daysParam, WEEKDAYS, WEEKEND, type Day } from './hourDays'

const { decode, encode } = daysParam

describe('`?hd=`', () => {
  it('encodes each selection as one URL value, naming whole groups by their code', () => {
    const cases: [readonly Day[], string | undefined][] = [
      [DAYS, undefined],
      [WEEKDAYS, 'd'],
      [WEEKEND, 'e'],
      [[], ''],
      [['mon'], 'm'],
      [['sat'], 's'],
      [['sun', 'mon'], 'mu'],
      [['mon', 'tue', 'wed', 'thu', 'fri', 'sat'], 'ds'],
      [['fri', 'sat', 'sun'], 'fe'],
      [['sun', 'sat', 'fri', 'thu', 'wed', 'tue'], 'twrfe'],
      [['tue', 'wed', 'thu', 'fri', 'mon'], 'd'],
    ]
    expect(cases.map(([days]) => encode([...days]))).toEqual(cases.map(([, hd]) => hd))
  })

  it('round-trips all 128 selections, each to its own URL value', () => {
    const all = Array.from({ length: 1 << DAYS.length }, (_, bits) => DAYS.filter((_, i) => bits & (1 << i)))
    const encoded = all.map(encode)
    expect(encoded.map(decode)).toEqual(all)
    expect(new Set(encoded).size).toBe(all.length)
  })

  it('decodes old links, any order and unknown codes', () => {
    const cases: [string | undefined, readonly Day[]][] = [
      [undefined, DAYS],
      ['', []],
      ['mtwrf', WEEKDAYS],
      ['su', WEEKEND],
      ['us', WEEKEND],
      ['ed', DAYS],
      ['de', DAYS],
      ['mtwrfsu', DAYS],
      ['dm', WEEKDAYS],
      ['ux', ['sun']],
      ['xyz', DAYS],
    ]
    expect(cases.map(([hd]) => decode(hd))).toEqual(cases.map(([, days]) => [...days]))
  })
})

