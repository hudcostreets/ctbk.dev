import { describe, expect, test } from 'vitest'
import { homeChartState, homeMonths, homeTitles } from './homeChart'
import type { ProcessedRow } from './ymrgtb-traces'

describe('homepage chart state', () => {
  test('defaults: all rides, unstacked, all time, 12mo average', () => {
    expect(homeChartState(new URLSearchParams(''))).toEqual({
      yAxis: 'Rides', stackBy: 'None', stackRelative: false,
      regions: ['JC', 'HOB', 'NYC'], userTypes: ['Annual', 'Daily'], genders: ['Men', 'Women', 'Unknown'], rideableTypes: ['Classic', 'Electric', 'Unknown'],
      dateRange: 'All', rollingAvgs: [12],
    })
  })
  test('decodes the URL as the page does', () => {
    const state = homeChartState(new URLSearchParams('y=m&s=b&pct&r=jh&u=a&rt=ce&d=2y&avg=3,12'))
    expect(state).toEqual({
      yAxis: 'Ride minutes', stackBy: 'Rideable Type', stackRelative: true,
      regions: ['JC', 'HOB'], userTypes: ['Annual'], genders: ['Men', 'Women', 'Unknown'], rideableTypes: ['Classic', 'Electric'],
      dateRange: { duration: '2y' }, rollingAvgs: [3, 12],
    })
    expect(homeTitles(state)).toEqual({ title: 'Citi Bike Ride Minutes per Month', subtitle: 'JC+HOB, Classic/Electric bikes, Members, % by Bike Type' })
    const rows = ['2024-11', '2024-12', '2025-01'].map(m => ({ Year: +m.slice(0, 4), Month: +m.slice(5) }) as ProcessedRow)
    expect(homeMonths(rows, state.dateRange)).toEqual({ start: '2023-02', end: '2025-02' })
  })
})
