import { describe, expect, test } from 'vitest'
import { chartSubtitle, SubtitleState } from './subtitle'

const ALL: SubtitleState = {
  regions: ['JC', 'HOB', 'NYC'],
  rideableTypes: ['Classic', 'Electric', 'Unknown'],
  userTypes: ['Annual', 'Daily'],
  genders: ['Men', 'Women', 'Unknown'],
  stackBy: 'None',
  stackPercents: false,
}

describe('chartSubtitle', () => {
  test('summarizes narrowed filters and stacking', () => {
    const cases: Partial<SubtitleState>[] = [
      {},
      { genders: ['Women', 'Men'], stackBy: 'Gender', stackPercents: true },
      { regions: ['NYC', 'JC'], rideableTypes: ['Electric'], userTypes: ['Annual'], stackBy: 'Rideable Type' },
      { genders: ['Unknown'], userTypes: ['Daily'], stackBy: 'User Type', stackPercents: true },
      { regions: [], genders: [] },
    ]
    expect(cases.map(c => chartSubtitle({ ...ALL, ...c }))).toEqual([
      undefined,
      'Men/Women, % by Gender',
      'JC+NYC, Electric bikes, Members, by Bike Type',
      'Customers, Unknown gender, % by User Type',
      undefined,
    ])
  })
})
