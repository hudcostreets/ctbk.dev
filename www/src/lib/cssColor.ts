/**
 * Parse the CSS color strings our station color producers emit into `[r, g, b]`
 * bytes, for the GL map (deck.gl takes numeric colors; Leaflet takes the
 * strings as-is). Covers `#rgb`, `#rrggbb`, `rgb(r, g, b)` and
 * `hsl(h, s%, l%)`; anything else throws, since a silent fallback hides a
 * producer the GL map can't draw.
 */
const { max, min, round } = Math

export type RGB = [number, number, number]

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i
const RGB_FN = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/i
const HSL_FN = /^hsl\(\s*(-?[\d.]+)(?:deg)?\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%\s*\)$/i

/** CSS Color 4 `hsl()` → sRGB bytes; `h` in degrees, `s`/`l` in [0, 1]. */
export function hslToRgb(h: number, s: number, l: number): RGB {
  const a = s * min(l, 1 - l)
  const f = (n: number) => {
    const k = (n + h / 30) % 12
    return round(255 * (l - a * max(-1, min(k - 3, 9 - k, 1))))
  }
  return [f(0), f(8), f(4)]
}

export function cssColorRgb(color: string): RGB {
  const c = color.trim()
  const hex = HEX.exec(c)
  if (hex) {
    const digits = hex[1].length === 3 ? hex[1].replace(/./g, (d) => d + d) : hex[1]
    const n = parseInt(digits, 16)
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  }
  const rgb = RGB_FN.exec(c)
  if (rgb) return [+rgb[1], +rgb[2], +rgb[3]]
  const hsl = HSL_FN.exec(c)
  if (hsl) return hslToRgb(((+hsl[1] % 360) + 360) % 360, +hsl[2] / 100, +hsl[3] / 100)
  throw new Error(`Unsupported station color: ${JSON.stringify(color)}`)
}
