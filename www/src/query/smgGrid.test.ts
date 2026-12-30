import { describe, expect, it } from 'vitest'
import { N_STATES, type SmgBin } from './smg'
import { etDayMinute, etDayStartS, gridSlotS, smgGrid } from './smgGrid'

const bin = (dtS: number, counts: Record<number, number>): SmgBin => {
  const state = Array.from({ length: N_STATES }, (_, i) => counts[i] ?? 0)
  return { dtS, state, ff: state }
}

// 2026-09-21 00:00 EDT = 04:00Z.
const MON = Date.UTC(2026, 8, 21, 4) / 1000
const H = 3600

describe('etDayMinute', () => {
  it('maps to the ET calendar day and minute', () => {
    expect(etDayMinute(MON)).toEqual(['2026-09-21', 0])
    expect(etDayMinute(MON + 8.5 * H)).toEqual(['2026-09-21', 510])
    expect(etDayMinute(MON - 60)).toEqual(['2026-09-20', 1439])
  })

  it('matches formatToParts at every minute across both 2026 DST switches', () => {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
    })
    const direct = (tS: number): [string, number] => {
      const p: Record<string, string> = {}
      for (const x of fmt.formatToParts(new Date(tS * 1000))) p[x.type] = x.value
      return [`${p.year}-${p.month}-${p.day}`, Number(p.hour) * 60 + Number(p.minute)]
    }
    // 2026-03-08 and 2026-11-01, 00:00–08:00Z each (the switch is at 06:00Z / 07:00Z).
    const mismatches: number[] = []
    for (const day0 of [Date.UTC(2026, 2, 8) / 1000, Date.UTC(2026, 10, 1) / 1000]) {
      for (let t = day0; t < day0 + 8 * H; t += 60) {
        const [d, m] = etDayMinute(t)
        const [dd, mm] = direct(t)
        if (d !== dd || m !== mm) mismatches.push(t)
      }
    }
    expect(mismatches).toEqual([])
  })
})

describe('gridSlotS', () => {
  it('5 minutes to 5 weeks, 15 minutes to 15 weeks, hourly beyond', () => {
    const D = 24 * H
    expect([7 * D, 35 * D, 35 * D + 1, 105 * D, 105 * D + 1, 365 * D].map(gridSlotS))
      .toEqual([300, 300, 900, 900, 3600, 3600])
  })
})

describe('etDayStartS', () => {
  it('floors to ET midnight', () => {
    expect(etDayStartS(MON)).toBe(MON)
    expect(etDayStartS(MON + 8.5 * H + 17)).toBe(MON)
    expect(etDayStartS(MON - 1)).toBe(MON - 24 * H)
  })
})

describe('smgGrid', () => {
  it('rows newest-first, cells at ET slot, empty slots null', () => {
    const rows = smgGrid([
      bin(MON, { 9: 60 }),
      bin(MON + 2 * H, { 5: 60 }),
      bin(MON + 24 * H + H, { 9: 30, 5: 20, 10: 10 }),
    ], H, false)
    expect(rows.map((r) => r.day)).toEqual(['2026-09-22', '2026-09-21'])
    expect(rows[1].cells.slice(0, 3)).toEqual([
      [0, 0, 0, 0, 0, 0, 0, 0, 0, 60, 0],
      null,
      [0, 0, 0, 0, 0, 60, 0, 0, 0, 0, 0],
    ])
    expect(rows[0].cells[1]).toEqual([0, 0, 0, 0, 0, 20, 0, 0, 0, 30, 10])
    expect(rows[0].cells.length).toBe(24)
  })
})
