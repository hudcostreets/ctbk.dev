/**
 * The homepage rides chart's URL state and figure, shared by `Home` and the worker's share card
 * (`server/home-card.ts`), so a card draws exactly what the page does.
 */
import { boolParam, codeParam, codesParam, numberArrayParam } from 'use-prms/core'
import {
  GenderQueryStrings, Genders, RegionQueryStrings, Regions, RideableTypeChars, RideableTypes,
  toYM, UserTypeQueryStrings, UserTypes, YAxisQueryStrings, yAxisLabelDict,
  type Gender, type Region, type RideableType, type StackBy, type UserType, type YAxis,
} from '../data'
import { DateRange2Dates, dateRangeParam, type DateRange } from '../date-range'
import { chartSubtitle } from './subtitle'
import { buildTraces, type BuildTracesResult, type ProcessedRow } from './ymrgtb-traces'

/** `Docking` is per-station-only, irrelevant on the system page. */
export type HomeStackBy = Exclude<StackBy, 'Docking'>
const HomeStackByQueryStrings: [HomeStackBy, string][] = [
  ['None', 'n'],
  ['Region', 'r'],
  ['Gender', 'g'],
  ['User Type', 'u'],
  ['Rideable Type', 'b'],
]

/** The chart's URL params, by key. */
export const homeParams = {
  y: codeParam<YAxis>('Rides', YAxisQueryStrings),
  s: codeParam<HomeStackBy>('None', HomeStackByQueryStrings),
  pct: boolParam,
  r: codesParam(Regions, RegionQueryStrings),
  u: codesParam(UserTypes, UserTypeQueryStrings),
  g: codesParam(Genders, GenderQueryStrings),
  rt: codesParam(RideableTypes, RideableTypeChars),
  d: dateRangeParam(),
  avg: numberArrayParam([12]),
}

export interface HomeChartState {
  yAxis: YAxis
  stackBy: HomeStackBy
  stackRelative: boolean
  regions: Region[]
  userTypes: UserType[]
  genders: Gender[]
  rideableTypes: RideableType[]
  dateRange: DateRange
  rollingAvgs: number[]
}

/** The chart state a page URL's query encodes (as `useUrlState` decodes it). */
export function homeChartState(sp: URLSearchParams): HomeChartState {
  const get = (key: keyof typeof homeParams) => sp.get(key) ?? undefined
  return {
    yAxis: homeParams.y.decode(get('y')),
    stackBy: homeParams.s.decode(get('s')),
    stackRelative: homeParams.pct.decode(get('pct')),
    regions: homeParams.r.decode(get('r')),
    userTypes: homeParams.u.decode(get('u')),
    genders: homeParams.g.decode(get('g')),
    rideableTypes: homeParams.rt.decode(get('rt')),
    dateRange: homeParams.d.decode(get('d')),
    rollingAvgs: homeParams.avg.decode(get('avg')),
  }
}

/** Visible months, `[start, end)` as YYYY-MM: `dateRange` against the data's last month. */
export function homeMonths(data: readonly ProcessedRow[] | null | undefined, dateRange: DateRange): { start: string, end: string } {
  if (!data || data.length === 0) return { start: '', end: '' }
  const maxDate = data.reduce((max, r) => {
    const d = new Date(r.Year, r.Month - 1)
    return d > max ? d : max
  }, new Date(0))
  const lastPlusOne = new Date(maxDate)
  lastPlusOne.setMonth(lastPlusOne.getMonth() + 1)
  const { start, end } = DateRange2Dates(dateRange, lastPlusOne)
  return { start: toYM(start), end: toYM(end) }
}

export interface HomeTheme {
  isDark: boolean
  rollingAvgColor: string
  lineOutlineColor: string
  lineDarkenFactor: number
  gridcolor: string
  tickcolor: string
}

export function homeTheme(isDark: boolean): HomeTheme {
  return {
    isDark,
    rollingAvgColor: isDark ? '#e0e0e0' : 'black',
    lineOutlineColor: isDark ? 'rgba(255,255,255,0.6)' : 'rgba(0,0,0,0.15)',
    lineDarkenFactor: isDark ? 0.6 : 0.75,
    gridcolor: isDark ? '#505050' : '#ccc',
    tickcolor: isDark ? '#e0e0e0' : '#333',
  }
}

export const stackPercentsOf = ({ stackRelative, stackBy }: Pick<HomeChartState, 'stackRelative' | 'stackBy'>) => stackRelative && stackBy !== 'None'

/** The legend shows by default when stacking or averaging. */
export const defaultShowLegend = ({ stackBy, rollingAvgs }: Pick<HomeChartState, 'stackBy' | 'rollingAvgs'>) => stackBy !== 'None' || rollingAvgs.length > 0

export function homeTitles(state: HomeChartState): { title: string, subtitle: string | undefined } {
  const { yAxis, regions, rideableTypes, userTypes, genders, stackBy } = state
  return {
    title: yAxisLabelDict[yAxis].title,
    subtitle: chartSubtitle({ regions, rideableTypes, userTypes, genders, stackBy, stackPercents: stackPercentsOf(state) }),
  }
}

export function homeTraces(data: ProcessedRow[] | null, state: HomeChartState, { start, end }: { start: string, end: string }, theme: HomeTheme): BuildTracesResult {
  const { yAxis, stackBy, regions, userTypes, genders, rideableTypes, rollingAvgs } = state
  const { isDark, rollingAvgColor, lineOutlineColor, lineDarkenFactor } = theme
  return buildTraces(data, {
    yAxis, stackBy, stackPercents: stackPercentsOf(state),
    regions, userTypes, genders, rideableTypes,
    start, end, rollingAvgs,
    isDark, rollingAvgColor, lineOutlineColor, lineDarkenFactor,
  })
}
