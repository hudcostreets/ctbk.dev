import { describe, expect, it } from 'vitest'
import { linearGradient as gradient, splitTop, type GradientLine } from './paintPage'

const box = { left: 10, top: 20, width: 200, height: 6 }
// The line's ends come from sines and cosines: `cos(90°)` isn't quite 0
const r = (v: number) => Math.round(v * 1e9) / 1e9 + 0
const linearGradient = (css: string, b: typeof box): GradientLine | null => {
  const g = gradient(css, b)
  return g && { ...g, x0: r(g.x0), y0: r(g.y0), x1: r(g.x1), y1: r(g.y1) }
}

describe('splitTop', () => {
  it('splits on commas outside parentheses', () => {
    expect(splitTop('to right, rgb(1, 2, 3) 0%, rgba(4, 5, 6, 0.5) 50%, red')).toEqual(['to right', 'rgb(1, 2, 3) 0%', 'rgba(4, 5, 6, 0.5) 50%', 'red'])
    expect(splitTop('linear-gradient(red, blue), url("a,b.png")')).toEqual(['linear-gradient(red, blue)', 'url("a,b.png")'])
    expect(splitTop('4px, 2px')).toEqual(['4px', '2px'])
  })
})

describe('linearGradient', () => {
  it('spreads unpositioned stops evenly along a side', () => {
    // The legend bar's computed style
    expect(linearGradient('linear-gradient(to right, rgb(43, 131, 186), rgb(230, 230, 230), rgb(215, 25, 28))', box)).toEqual({
      x0: 10, y0: 23, x1: 210, y1: 23,
      stops: [[0, 'rgb(43, 131, 186)'], [0.5, 'rgb(230, 230, 230)'], [1, 'rgb(215, 25, 28)']],
    })
  })

  it('places stops at percentages and pixels, and between positioned ones', () => {
    expect(linearGradient('linear-gradient(to right, red 10%, green, blue 50px, black)', box)).toEqual({
      x0: 10, y0: 23, x1: 210, y1: 23,
      stops: [[0.1, 'red'], [0.175, 'green'], [0.25, 'blue'], [1, 'black']],
    })
  })

  it('runs down by default, and along an angle', () => {
    expect(linearGradient('linear-gradient(red, blue)', box)).toEqual({ x0: 110, y0: 20, x1: 110, y1: 26, stops: [[0, 'red'], [1, 'blue']] })
    expect(linearGradient('linear-gradient(270deg, red, blue)', box)).toEqual({ x0: 210, y0: 23, x1: 10, y1: 23, stops: [[0, 'red'], [1, 'blue']] })
  })

  it('leaves out what it can\'t paint', () => {
    expect(linearGradient('linear-gradient(to top right, red, blue)', box)).toBeNull()
    expect(linearGradient('radial-gradient(red, blue)', box)).toBeNull()
    expect(linearGradient('linear-gradient(to right, red)', box)).toBeNull()
  })
})
