import { describe, expect, it } from 'vitest'
import { cssColorRgb } from './cssColor'
import { birthColor } from './stationAge'

describe('cssColorRgb', () => {
  it('parses hex, rgb() and hsl()', () => {
    expect([
      cssColorRgb('#3b4cc0'),
      cssColorRgb('#fa0'),
      cssColorRgb(' rgb(12, 34, 56) '),
      cssColorRgb('hsl(120, 100%, 25%)'),
      cssColorRgb('hsl(210deg, 50%, 50%)'),
      cssColorRgb('hsl(-60, 100%, 50%)'),
    ]).toEqual([
      [59, 76, 192],
      [255, 170, 0],
      [12, 34, 56],
      [0, 128, 0],
      [64, 128, 191],
      [255, 0, 255],
    ])
  })

  it('parses every color-by-age ramp stop, in both themes', () => {
    expect([0, 0.5, 1].flatMap((t) => [55, 45].map((l) => cssColorRgb(birthColor(t, l))))).toEqual([
      [255, 255, 26],
      [230, 230, 0],
      [255, 140, 26],
      [230, 115, 0],
      [255, 26, 26],
      [230, 0, 0],
    ])
  })

  it('throws on anything else', () => {
    expect(() => cssColorRgb('orange')).toThrow('Unsupported station color: "orange"')
  })
})
