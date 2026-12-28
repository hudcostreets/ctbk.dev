/**
 * Paints an element's subtree onto a 2D context where the browser laid it out: a movie frame recorded in the browser
 * (`__movie.draw`, `specs/tk-movie.md`). It's tk-movie's `paintDom` (backgrounds with their corner radius, canvases, and
 * text, word by word), plus what ctbk's movie headers need and `paintDom` leaves out:
 * - **opacity**, multiplied down the tree;
 * - **inline SVG**: shapes and text in their own fill and stroke, through each element's `getScreenCTM()`, with
 *   `vector-effect: non-scaling-stroke` (the day clock, the sparkline, the split legend's glyphs);
 * - **linear-gradient backgrounds** (the station-count legend bar).
 *
 * Like `paintDom`, it paints in document order, and skips borders, shadows, images, filters (a `backdrop-filter` blur)
 * and z-index. `scale` is canvas pixels per CSS pixel: by default, the context's width over `root`'s. `root`'s top left
 * goes at the context's.
 */
import type { MovieContext } from 'tk-movie'

const { abs, cos, max, min, PI, sin } = Math

type Box = { left: number; top: number; width: number; height: number }

const transparent = (color: string) => color === 'transparent' || color === 'none' || /(?:,\s*|\/\s*)0\)$/.test(color)

/** `8px`, or `50%` of the box */
const radius = (css: string, { width, height }: Box) =>
  min(css.endsWith('%') ? min(width, height) * parseFloat(css) / 100 : parseFloat(css) || 0, width / 2, height / 2)

/** Splits on commas outside parentheses: `rgb(1, 2, 3) 0%, red` → `['rgb(1, 2, 3) 0%', 'red']` */
export function splitTop(css: string): string[] {
  const parts: string[] = []
  let depth = 0, from = 0
  for (let i = 0; i < css.length; i++) {
    const c = css[i]
    if (c === '(') depth++
    else if (c === ')') depth--
    else if (c === ',' && !depth) {
      parts.push(css.slice(from, i).trim())
      from = i + 1
    }
  }
  parts.push(css.slice(from).trim())
  return parts
}

const SIDES: Record<string, number> = { 'to top': 0, 'to right': 90, 'to bottom': 180, 'to left': 270 }

export type GradientLine = { x0: number; y0: number; x1: number; y1: number; stops: [number, string][] }

/**
 * A CSS `linear-gradient(…)` over `box`, as a canvas gradient's line and stops: a side (`to right`) or an angle, and
 * color stops with optional `%` or `px` positions. Null for anything else (a corner, a repeating or radial gradient).
 */
export function linearGradient(css: string, box: Box): GradientLine | null {
  const m = /^linear-gradient\((.*)\)$/.exec(css.trim())
  if (!m) return null
  const parts = splitTop(m[1])
  let deg = 180
  if (parts[0] in SIDES) deg = SIDES[parts.shift()!]
  else if (/^-?[\d.]+deg$/.test(parts[0])) deg = parseFloat(parts.shift()!)
  else if (parts[0].startsWith('to ')) return null
  const a = deg * PI / 180
  const [dx, dy] = [sin(a), -cos(a)]
  const length = abs(box.width * dx) + abs(box.height * dy)
  const [cx, cy] = [box.left + box.width / 2, box.top + box.height / 2]
  const stops = parts.map((part) => {
    const s = /^(.*?)(?:\s+(-?[\d.]+)(%|px))?$/.exec(part)!
    return { color: s[1], at: s[2] === undefined ? null : s[3] === '%' ? parseFloat(s[2]) / 100 : parseFloat(s[2]) / length }
  })
  if (stops.length < 2) return null
  // Unpositioned stops: the first at 0, the last at 1, the rest spread evenly between their neighbors
  stops[0].at ??= 0
  stops[stops.length - 1].at ??= 1
  for (let i = 1; i < stops.length; i++) {
    if (stops[i].at !== null) continue
    let j = i
    while (stops[j].at === null) j++
    const [from, to] = [stops[i - 1].at!, stops[j].at!]
    for (let k = i; k < j; k++) stops[k].at = from + (to - from) * (k - i + 1) / (j - i + 1)
  }
  return {
    x0: cx - dx * length / 2, y0: cy - dy * length / 2,
    x1: cx + dx * length / 2, y1: cy + dy * length / 2,
    stops: stops.map(({ color, at }) => [min(1, max(0, at!)), color]),
  }
}

function geometry(el: SVGGeometryElement): Path2D | null {
  const p = new Path2D()
  if (el instanceof SVGPathElement) return new Path2D(el.getAttribute('d') ?? '')
  if (el instanceof SVGLineElement) {
    p.moveTo(el.x1.baseVal.value, el.y1.baseVal.value)
    p.lineTo(el.x2.baseVal.value, el.y2.baseVal.value)
  } else if (el instanceof SVGCircleElement) {
    p.arc(el.cx.baseVal.value, el.cy.baseVal.value, el.r.baseVal.value, 0, 2 * PI)
  } else if (el instanceof SVGEllipseElement) {
    p.ellipse(el.cx.baseVal.value, el.cy.baseVal.value, el.rx.baseVal.value, el.ry.baseVal.value, 0, 0, 2 * PI)
  } else if (el instanceof SVGRectElement) {
    p.rect(el.x.baseVal.value, el.y.baseVal.value, el.width.baseVal.value, el.height.baseVal.value)
  } else if (el instanceof SVGPolylineElement || el instanceof SVGPolygonElement) {
    const pts = el.points
    for (let i = 0; i < pts.numberOfItems; i++) {
      const { x, y } = pts.getItem(i)
      if (i) p.lineTo(x, y)
      else p.moveTo(x, y)
    }
    if (el instanceof SVGPolygonElement) p.closePath()
  } else return null
  return p
}

const BASELINES: Record<string, CanvasRenderingContext2D['textBaseline']> = { central: 'middle', middle: 'middle', hanging: 'hanging', 'text-before-edge': 'top', 'text-after-edge': 'bottom' }
const ALIGNS: Record<string, CanvasRenderingContext2D['textAlign']> = { start: 'left', middle: 'center', end: 'right' }

export function paintPage(ctx: MovieContext, root: Element, scale = ctx.canvas.width / root.getBoundingClientRect().width): void {
  const origin = root.getBoundingClientRect()
  const page = ctx.getTransform().scale(scale, scale).translate(-origin.left, -origin.top)
  const range = root.ownerDocument.createRange()
  ctx.save()

  const font = (style: CSSStyleDeclaration) => `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`

  // Word by word, each where the layout put it, so that wrapping and spacing come out as on screen
  const text = (node: Text, style: CSSStyleDeclaration, alpha: number) => {
    const words = [...node.data.matchAll(/\S+/g)]
    if (!words.length) return
    ctx.setTransform(page)
    ctx.globalAlpha = alpha
    ctx.font = font(style)
    if ('letterSpacing' in ctx) ctx.letterSpacing = style.letterSpacing === 'normal' ? '0px' : style.letterSpacing
    ctx.fillStyle = style.color
    ctx.textAlign = 'left'
    ctx.textBaseline = 'alphabetic'
    // A text range's box is the font's ascent plus descent
    const ascent = ctx.measureText(node.data).fontBoundingBoxAscent
    const upper = style.textTransform === 'uppercase'
    for (const { 0: word, index } of words) {
      range.setStart(node, index)
      range.setEnd(node, index + word.length)
      const box = range.getBoundingClientRect()
      if (box.width) ctx.fillText(upper ? word.toUpperCase() : word, box.left, box.top + ascent)
    }
  }

  const background = (style: CSSStyleDeclaration, box: DOMRect, alpha: number) => {
    const images = style.backgroundImage === 'none' ? [] : splitTop(style.backgroundImage).map((css) => linearGradient(css, box))
    if (transparent(style.backgroundColor) && !images.some(Boolean)) return
    ctx.setTransform(page)
    ctx.globalAlpha = alpha
    const r = radius(style.borderTopLeftRadius, box)
    const fill = (paint: string | CanvasGradient) => {
      ctx.fillStyle = paint
      ctx.beginPath()
      ctx.roundRect(box.left, box.top, box.width, box.height, r)
      ctx.fill()
    }
    if (!transparent(style.backgroundColor)) fill(style.backgroundColor)
    // The first image listed is on top
    for (const g of images.reverse()) {
      if (!g) continue
      const gradient = ctx.createLinearGradient(g.x0, g.y0, g.x1, g.y1)
      for (const [at, color] of g.stops) gradient.addColorStop(at, color)
      fill(gradient)
    }
  }

  const svgText = (el: SVGTextElement, style: CSSStyleDeclaration, alpha: number) => {
    const ctm = el.getScreenCTM()
    const content = el.textContent ?? ''
    if (!ctm || !content.trim() || transparent(style.fill)) return
    ctx.setTransform(page.multiply(ctm))
    ctx.globalAlpha = alpha * parseFloat(style.fillOpacity)
    ctx.font = font(style)
    if ('letterSpacing' in ctx) ctx.letterSpacing = '0px'
    ctx.fillStyle = style.fill
    ctx.textAlign = ALIGNS[style.textAnchor] ?? 'left'
    ctx.textBaseline = BASELINES[style.dominantBaseline] ?? 'alphabetic'
    ctx.fillText(content, el.x.baseVal.numberOfItems ? el.x.baseVal.getItem(0).value : 0, el.y.baseVal.numberOfItems ? el.y.baseVal.getItem(0).value : 0)
  }

  const shape = (el: SVGGeometryElement, style: CSSStyleDeclaration, alpha: number) => {
    const ctm = el.getScreenCTM()
    const path = geometry(el)
    if (!ctm || !path) return
    // A non-scaling stroke is as wide in CSS pixels however the shape is scaled: stroke its path mapped to the page
    const fixed = style.vectorEffect === 'non-scaling-stroke'
    const onPage = new Path2D()
    if (fixed) onPage.addPath(path, ctm)
    ctx.setTransform(fixed ? page : page.multiply(ctm))
    const p = fixed ? onPage : path
    if (!transparent(style.fill) && !style.fill.startsWith('url(')) {
      ctx.globalAlpha = alpha * parseFloat(style.fillOpacity)
      ctx.fillStyle = style.fill
      ctx.fill(p, style.fillRule === 'evenodd' ? 'evenodd' : 'nonzero')
    }
    const width = parseFloat(style.strokeWidth)
    if (!transparent(style.stroke) && !style.stroke.startsWith('url(') && width > 0) {
      ctx.globalAlpha = alpha * parseFloat(style.strokeOpacity)
      ctx.strokeStyle = style.stroke
      ctx.lineWidth = width
      ctx.lineCap = style.strokeLinecap as CanvasRenderingContext2D['lineCap']
      ctx.lineJoin = style.strokeLinejoin === 'arcs' || style.strokeLinejoin === 'miter-clip' ? 'miter' : style.strokeLinejoin as CanvasRenderingContext2D['lineJoin']
      // SVG's default is 4, the canvas's 10: a jagged line (the sparkline) would get longer spikes
      ctx.miterLimit = parseFloat(style.strokeMiterlimit) || 4
      ctx.setLineDash(style.strokeDasharray === 'none' ? [] : splitTop(style.strokeDasharray).map(parseFloat))
      ctx.stroke(p)
      ctx.setLineDash([])
    }
  }

  const paint = (el: Element, alpha: number) => {
    const style = getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden') return
    const a = alpha * parseFloat(style.opacity)
    if (!a) return
    if (el instanceof SVGElement) {
      if (el instanceof SVGTextElement) return svgText(el, style, a)
      if (el instanceof SVGGeometryElement) shape(el, style, a)
      // `defs`, `clipPath` and the like hold no painted content
      else if (el instanceof SVGDefsElement || el instanceof SVGClipPathElement || el instanceof SVGMaskElement) return
      for (const child of el.children) paint(child, a)
      return
    }
    const box = el.getBoundingClientRect()
    if (el instanceof HTMLCanvasElement) {
      if (box.width && box.height) {
        ctx.setTransform(page)
        ctx.globalAlpha = a
        ctx.drawImage(el, box.left, box.top, box.width, box.height)
      }
      return
    }
    if (box.width && box.height) background(style, box, a)
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) text(node as Text, style, a)
      else if (node.nodeType === Node.ELEMENT_NODE) paint(node as Element, a)
    }
  }
  paint(root, 1)
  ctx.restore()
}
