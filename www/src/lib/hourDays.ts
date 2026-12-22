/**
 * The station page's hour-of-day days filter, `?hd=`: one code per day (`m t w r f s u`), and `d` / `e` for all of
 * Weekdays / Weekend. Omitted = all days.
 */
import { codesParam } from 'use-prms'

export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
export type Day = typeof DAYS[number]

export const DAY_LABEL: Record<Day, string> = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' }
export const WEEKDAYS: readonly Day[] = ['mon', 'tue', 'wed', 'thu', 'fri']
export const WEEKEND: readonly Day[] = ['sat', 'sun']

export const daysParam = codesParam<Day>(
  DAYS,
  { mon: 'm', tue: 't', wed: 'w', thu: 'r', fri: 'f', sat: 's', sun: 'u' },
  { groups: { d: WEEKDAYS, e: WEEKEND } },
)
