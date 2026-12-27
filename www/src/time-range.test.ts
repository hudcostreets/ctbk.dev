import { describe, expect, it } from 'vitest'
import { canStepRange, decodeTimeRange, stepRange } from './time-range'

const DAY = 86_400_000

describe('decodeTimeRange', () => {
  it('reads `-<dur>` and a bare `<dur>` as latest + that width', () => {
    expect(decodeTimeRange('-14d', 7 * DAY)).toEqual({ timestamp: null, duration: 14 * DAY })
    expect(decodeTimeRange('14d', 7 * DAY)).toEqual({ timestamp: null, duration: 14 * DAY })
    expect(decodeTimeRange('1mo2d', 7 * DAY)).toEqual({ timestamp: null, duration: 32 * DAY })
  })
  it('falls back to the default width when absent', () => {
    expect(decodeTimeRange(undefined, 7 * DAY)).toEqual({ timestamp: null, duration: 7 * DAY })
  })
})

describe('stepRange', () => {
  // Sat Dec 26 2026 16:05:30 UTC; Latest windows end at the floored minute.
  const now = Date.UTC(2026, 11, 26, 16, 5, 30)
  const at = (iso: string) => new Date(iso)
  const latest7d = { timestamp: null, duration: 7 * DAY }

  it('steps Latest back one window, ending a window before now', () => {
    expect(stepRange(latest7d, -1, now)).toEqual({ timestamp: at('2026-12-19T16:05:00Z'), duration: 7 * DAY })
  })
  it('steps a pinned window back and forward by its duration', () => {
    const r = { timestamp: at('2026-12-12T00:00:00Z'), duration: 7 * DAY }
    expect(stepRange(r, -1, now)).toEqual({ timestamp: at('2026-12-05T00:00:00Z'), duration: 7 * DAY })
    expect(stepRange(r, 1, now)).toEqual({ timestamp: at('2026-12-19T00:00:00Z'), duration: 7 * DAY })
  })
  it('returns Latest when stepping forward reaches within 10 minutes of now', () => {
    const r = { timestamp: at('2026-12-19T16:00:00Z'), duration: 7 * DAY }
    expect(stepRange(r, 1, now)).toEqual(latest7d)
  })
  it('stops stepping back flush against the start of the data', () => {
    const minMs = Date.UTC(2026, 3, 7)
    const r = { timestamp: at('2026-04-20T00:00:00Z'), duration: 7 * DAY }
    expect(stepRange(r, -1, now, minMs)).toEqual({ timestamp: at('2026-04-14T00:00:00Z'), duration: 7 * DAY })
  })
  it('knows when a step would not move', () => {
    const minMs = Date.UTC(2026, 3, 7)
    expect([
      canStepRange(latest7d, 1, now, minMs),
      canStepRange(latest7d, -1, now, minMs),
      canStepRange({ timestamp: at('2026-04-14T00:00:00Z'), duration: 7 * DAY }, -1, now, minMs),
      canStepRange({ timestamp: at('2026-04-14T00:00:00Z'), duration: 7 * DAY }, 1, now, minMs),
    ]).toEqual([false, true, false, true])
  })
})
