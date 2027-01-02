/** Station color-by-age (`/stations?c=1`): birth dates → a yellow→red ramp. */

/** Stations absent from the births file (opened after its last regen): the
 *  same neutral the flow lens gives non-destinations. */
export const NO_BIRTH_COLOR = '#888'

/** Parse a YYMMDD birth date string to a timestamp. */
export function parseBirthDate(yymmdd: string): number {
  const yy = parseInt(yymmdd.substring(0, 2))
  const mm = parseInt(yymmdd.substring(2, 4)) - 1
  const dd = parseInt(yymmdd.substring(4, 6))
  return new Date(2000 + yy, mm, dd).getTime()
}

/** Map a normalized t ∈ [0,1] to an HSL color string, yellow (hue 60) → red (hue 0). */
export function birthColor(t: number, lightness: number): string {
  const hue = 60 * (1 - t)
  return `hsl(${hue}, 100%, ${lightness}%)`
}
