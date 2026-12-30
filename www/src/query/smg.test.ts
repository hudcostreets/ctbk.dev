import { describe, expect, it } from 'vitest'
import { smgEmptyNote } from './smg'

const NOW = Date.UTC(2026, 11, 30, 1) / 1000
const H = 3600
const LAG = "station states are classified once a day, so the latest day isn't in yet; widen the window to see recent days"

describe('smgEmptyNote', () => {
  it('blames the daily lag only when the window reaches into the last 36 hours', () => {
    expect([NOW, NOW - 35 * H, NOW - 37 * H].map((toS) => smgEmptyNote(toS, 'none here', NOW)))
      .toEqual([LAG, LAG, 'none here'])
  })
})
