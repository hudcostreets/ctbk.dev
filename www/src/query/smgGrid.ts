/**
 * Day × time-of-day layout for `smg-v1` bins (the station page's state grid):
 * each bin lands in the row of its Eastern-time calendar day, at the column
 * of its ET minute-of-day / bin width. DST days just leave a slot empty (spring)
 * or merge two bins into one slot (fall).
 */
import { N_STATES, type SmgBin } from './smg'

export interface GridRow {
  /** ET calendar day, `YYYY-MM-DD`. */
  day: string
  /** Per column: the slot's station-minutes by state id, or null (no bin). */
  cells: (number[] | null)[]
}

const etParts = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
})

/** ET `[day, minute of day]` at the start of each UTC hour seen so far. ET's
 *  offsets are whole hours and its DST switches land on UTC hour boundaries,
 *  so one `formatToParts` per UTC hour serves every minute in it (a year of
 *  5-minute bins: 6.6k calls instead of 77k). */
const hourStarts = new Map<number, [string, number]>()
const HOUR_CACHE_MAX = 200_000

/** ET `[YYYY-MM-DD, minute of day]` of a unix-seconds instant. */
export function etDayMinute(tS: number): [string, number] {
  const h = Math.floor(tS / 3600)
  let start = hourStarts.get(h)
  if (!start) {
    const p: Record<string, string> = {}
    for (const x of etParts.formatToParts(new Date(h * 3600_000))) p[x.type] = x.value
    start = [`${p.year}-${p.month}-${p.day}`, Number(p.hour) * 60 + Number(p.minute)]
    if (hourStarts.size >= HOUR_CACHE_MAX) hourStarts.clear()
    hourStarts.set(h, start)
  }
  return [start[0], start[1] + Math.floor((tS - h * 3600) / 60)]
}

/** Start (unix s) of the ET calendar day containing `tS` (midnight is never
 *  a DST transition in ET, so minute-of-day × 60 back from `tS` lands on it). */
export function etDayStartS(tS: number): number {
  const t = Math.floor(tS / 60) * 60
  return t - etDayMinute(t)[1] * 60
}

const DAY_S = 86400
/** Slot width by window span, keeping the grid near 10k cells at most: 5
 *  minutes up to 5 weeks, 15 minutes up to 15 weeks, hourly beyond. (A year
 *  of 5-minute slots was 77k cells, a 238 KB response and a 1–1.7 s stall on
 *  a mid-range phone.) */
export const gridSlotS = (spanS: number): number =>
  spanS <= 35 * DAY_S ? 300 : spanS <= 105 * DAY_S ? 900 : 3600

/** Rows newest-first; `binS` must divide a day. */
export function smgGrid(bins: readonly SmgBin[], binS: number, ff: boolean): GridRow[] {
  const nCols = Math.round(86400 / binS)
  const byDay = new Map<string, (number[] | null)[]>()
  for (const b of bins) {
    const [day, minute] = etDayMinute(b.dtS)
    let cells = byDay.get(day)
    if (!cells) { cells = new Array(nCols).fill(null); byDay.set(day, cells) }
    const col = Math.floor((minute * 60) / binS)
    const src = ff ? b.ff : b.state
    const cur = cells[col]
    if (cur) for (let i = 0; i < N_STATES; i++) cur[i] += src[i]
    else cells[col] = [...src]
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => (a < b ? 1 : -1))
    .map(([day, cells]) => ({ day, cells }))
}
