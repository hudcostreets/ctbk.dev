import { describe, expect, test } from 'vitest'
import { exportLayout, slug } from './exportImage'

describe('plot image export', () => {
  test('adds a title block and solid background, keeping the on-screen layout', () => {
    const onScreen = { barmode: 'stack' as const, margin: { t: 10, r: 10, b: 60, l: 40 }, paper_bgcolor: 'rgba(0,0,0,0)' }
    expect(exportLayout(onScreen, { title: 'Citi Bike Rides per Month', subtitle: 'Men/Women, % by Gender', isDark: true })).toEqual({
      barmode: 'stack',
      margin: { t: 90, r: 10, b: 60, l: 40 },
      paper_bgcolor: '#1a1a1a',
      plot_bgcolor: '#1a1a1a',
      title: {
        text: 'Citi Bike Rides per Month<br><span style="font-size: 15px; color: #a8a8a8">Men/Women, % by Gender · ctbk.dev</span>',
        x: 0.5, xanchor: 'center', y: 1, yanchor: 'top', pad: { t: 36 },
        font: { size: 24, color: '#e0e0e0' },
      },
    })
    expect(exportLayout({}, { title: 'Citi Bike Rides per Month', isDark: false }).title).toEqual({
      text: 'Citi Bike Rides per Month<br><span style="font-size: 15px; color: #666">ctbk.dev</span>',
      x: 0.5, xanchor: 'center', y: 1, yanchor: 'top', pad: { t: 36 },
      font: { size: 24, color: '#222' },
    })
  })
  test('slugs titles into filenames', () => {
    expect(['Citi Bike Rides per Month Men/Women, % by Gender', 'JC+NYC, Electric bikes'].map(slug)).toEqual([
      'citi-bike-rides-per-month-men-women-pct-by-gender',
      'jc-nyc-electric-bikes',
    ])
  })
})
