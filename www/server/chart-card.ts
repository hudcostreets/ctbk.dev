/**
 * Browser-free share cards for chart views: the page's own traces and layout (`buildTraces` /
 * `buildLayout`), laid out by `pltly/svg` (`layoutScene` → `SceneSvg`), framed with the title and
 * filters, and rasterized by resvg-wasm. Text is set in Inter (OFL, served from `public/fonts/`),
 * measured from the same font files resvg draws with, so layout and raster agree.
 */
import { Resvg, initWasm } from '@resvg/resvg-wasm'
import { parse, type Font } from 'opentype.js'
import { layoutScene, SceneSvg, type Layout, type MeasureText, type Scene, type Trace } from 'pltly/svg'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { exportCredit, exportPalette } from '../src/chart/exportImage'

/** Logical card size; rasterized at `CARD_ZOOM` (1200x630). */
export const CARD_WIDTH = 800
export const CARD_HEIGHT = 420
export const CARD_ZOOM = 1.5
export const CARD_FONT = 'Inter'
export const FONT_FILES = { regular: '/fonts/Inter-400.ttf', bold: '/fonts/Inter-600.ttf' } as const

export interface CardFonts { regular: Font, bold: Font, buffers: Uint8Array[] }

export function parseFonts(regular: ArrayBuffer, bold: ArrayBuffer): CardFonts {
  return { regular: parse(regular), bold: parse(bold), buffers: [new Uint8Array(regular), new Uint8Array(bold)] }
}

/** pltly's `MeasureText` from the card's font files (all text is set in `CARD_FONT`). */
export function fontMeasureText({ regular, bold }: Pick<CardFonts, 'regular' | 'bold'>): MeasureText {
  const cache = new Map<string, ReturnType<MeasureText>>()
  return (text, font) => {
    const key = `${font.weight ?? ''}\u0000${font.size}\u0000${text}`
    let m = cache.get(key)
    if (!m) {
      const face = font.weight === 'bold' ? bold : regular
      const scale = font.size / face.unitsPerEm
      m = {
        width: face.getAdvanceWidth(text, font.size, { kerning: true }),
        height: font.size,
        ascent: face.ascender * scale,
        descent: -face.descender * scale,
      }
      cache.set(key, m)
    }
    return m
  }
}

/** resvg doesn't do CSS custom properties: resolve pltly's `var(--pltly-*, <default>)` theme hooks
 *  to their defaults. */
export function resolveThemeVars(svg: string): string {
  return svg.replace(/var\(--pltly-[\w-]+,\s*((?:[^()]|\([^()]*\))*)\)/g, (_, fallback: string) => fallback.trim())
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export interface CardInput {
  title: string
  subtitle?: string
  traces: Trace[]
  layout: Layout
  isDark: boolean
}

const PAD = 20
const HEADER = 62

/** Width and height of the chart within the card. */
export const CARD_CHART = { width: CARD_WIDTH - 2 * PAD, height: CARD_HEIGHT - HEADER - PAD / 2 }

/** The chart's scene within the card, its text in `CARD_FONT`. Attributes `pltly/svg` doesn't
 *  draw (interaction-only ones, e.g. `dragmode`) are passed to `warn`. */
export function cardScene({ traces, layout }: Pick<CardInput, 'traces' | 'layout'>, measureText: MeasureText, warn: (msg: string) => void = () => {}): Scene {
  return layoutScene(traces, { ...layout, font: { ...layout.font, family: CARD_FONT } }, { ...CARD_CHART, measureText, strict: false, warn })
}

/** The card as one standalone SVG document: the title block of a downloaded chart
 *  (`exportLayout`), over the chart. */
export function chartCardSvg(input: CardInput, measureText: MeasureText): string {
  const { title, subtitle, isDark } = input
  const scene = cardScene(input, measureText)
  const chart = resolveThemeVars(renderToStaticMarkup(createElement(SceneSvg, { scene })))
  const { fg, muted, bg } = exportPalette(isDark)
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}" font-family="${CARD_FONT}">`,
    `<rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="${bg}"/>`,
    `<text x="${CARD_WIDTH / 2}" y="${PAD + 22}" text-anchor="middle" font-size="26" font-weight="600" fill="${fg}">${esc(title)}</text>`,
    `<text x="${CARD_WIDTH / 2}" y="${PAD + 44}" text-anchor="middle" font-size="15" fill="${muted}">${esc(exportCredit(subtitle))}</text>`,
    `<g transform="translate(${PAD} ${HEADER})">${chart}</g>`,
    `</svg>`,
  ].join('')
}

let wasmReady: Promise<unknown> | null = null

/** Initialize resvg once per isolate. A Worker can't compile wasm from bytes, so it passes the
 *  build-time-compiled module; Node (tests) passes the bytes. */
export function ensureWasm(source: WebAssembly.Module | BufferSource): Promise<unknown> {
  wasmReady ??= initWasm(source)
  return wasmReady
}

/** `ensureWasm` must have resolved first. */
export function svgToPng(svg: string, fonts: Uint8Array[], zoom = CARD_ZOOM): Uint8Array {
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'zoom', value: zoom },
    font: { fontBuffers: fonts, defaultFontFamily: CARD_FONT, sansSerifFamily: CARD_FONT, loadSystemFonts: false },
  })
  try {
    return resvg.render().asPng()
  } finally {
    resvg.free()
  }
}
