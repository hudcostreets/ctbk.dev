/** Station color-by-age (`/stations?c=1`): birth dates → a yellow→red ramp. */

/** Stations absent from the births file (opened after its last regen): the
 *  same neutral the flow lens gives non-destinations. */
export const NO_BIRTH_COLOR = '#888'

/** Parse a YYMMDD birth date string to a UTC-midnight timestamp. UTC, not
 *  local time: local midnights are an hour apart across a DST change, which
 *  moves a date at the edge of a pick in or out depending on the viewer's
 *  time zone. */
export function parseBirthDate(yymmdd: string): number {
  const yy = parseInt(yymmdd.substring(0, 2))
  const mm = parseInt(yymmdd.substring(2, 4)) - 1
  const dd = parseInt(yymmdd.substring(4, 6))
  return Date.UTC(2000 + yy, mm, dd)
}

/** A `parseBirthDate` timestamp's month, as YYMM (`?cbv=`). */
export function birthMonth(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getUTCFullYear() % 100).padStart(2, '0')}${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

/** Map a normalized t ∈ [0,1] to an HSL color string, yellow (hue 60) → red (hue 0). */
export function birthColor(t: number, lightness: number): string {
  const hue = 60 * (1 - t)
  return `hsl(${hue}, 100%, ${lightness}%)`
}

/** What scrubbing the age legend's bar picks out (`?cbp=`): stations born
 *  near the value, at or after it, or at or before it. Same semantics as
 *  pltly's `colorbar.highlight` (crashes' `/days` color bar). */
export type AgePick = 'near' | 'above' | 'below'

/** `'near'`'s half-width, as a fraction of the births' date range (pltly's
 *  `DEFAULT_HIGHLIGHT_BAND`): ≈ ±8 months over 2013–2026. */
export const AGE_PICK_BAND = 0.05

const clamp01 = (t: number) => Math.min(Math.max(t, 0), 1)

/** The normalized birth times `[lo, hi]` a bar position `t` ∈ [0, 1] picks. */
export function agePickRange(t: number, mode: AgePick, band = AGE_PICK_BAND): [number, number] {
  const c = clamp01(t)
  if (mode === 'above') return [c, 1]
  if (mode === 'below') return [0, c]
  return [Math.max(0, c - band), Math.min(1, c + band)]
}

/** Whether a station at normalized birth time `t` falls in `range`. `t` is
 *  clamped to the bar, so a station newer than the births file (`Infinity`)
 *  counts as its newest end, as pltly clamps values to the color range. */
export function agePicked(t: number, [lo, hi]: readonly [number, number]): boolean {
  const c = clamp01(t)
  return c >= lo && c <= hi
}
