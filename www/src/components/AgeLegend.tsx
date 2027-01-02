/**
 * `/stations?c=1`'s color bar (station birth dates, yellow → red). Scrubbing
 * it picks out the stations born near the value under the pointer, at or
 * after it, or at or before it (`AgePick`, like crashes' `/days` color bar):
 * the rest of the map dims. The ≈ / ≥ / ≤ button cycles the pick (`?cbp=`);
 * on desktop, holding ⇧ picks "at or after" and ⌥ / Ctrl "at or before" for
 * as long as they're held. A click or tap (or the end of a touch drag) pins
 * the value (`?cbv=`), so the highlight survives the pointer leaving, and
 * shows in shared links and page previews.
 */
import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react'
import { Tip } from './Tip'
import { agePickRange, birthColor, NO_BIRTH_COLOR, type AgePick } from '../lib/stationAge'
import css from '../stations.module.css'

const { max, min } = Math

export type AgeScale = { minT: number; maxT: number }
export type AgePreview = { t: number; mode: AgePick }

const GLYPH: Record<AgePick, string> = { near: '≈', above: '≥', below: '≤' }
const NEXT: Record<AgePick, AgePick> = { near: 'above', above: 'below', below: 'near' }
const PICK_TIP: Record<AgePick, string> = {
  near: 'Scrubbing the bar picks out stations born near a date (click: on or after it)',
  above: 'Scrubbing the bar picks out stations born on or after a date (click: on or before it)',
  below: 'Scrubbing the bar picks out stations born on or before a date (click: near it)',
}

const fmt = (ms: number) => new Date(ms).toLocaleDateString('default', { month: 'short', year: 'numeric', timeZone: 'UTC' })

/** A held modifier overrides the cycled pick: ⇧ = at or after, ⌥ / Ctrl = at or before. */
function modeOf(e: { shiftKey: boolean; altKey: boolean; ctrlKey: boolean }, pick: AgePick): AgePick {
  return e.shiftKey ? 'above' : e.altKey || e.ctrlKey ? 'below' : pick
}

export default function AgeLegend({ scale, lightness, noBirthCount, pick, setPick, active, pinned, matched, onPreview, onPin }: {
  scale: AgeScale
  lightness: number
  noBirthCount: number
  pick: AgePick
  setPick: (p: AgePick) => void
  /** The pick in effect (hovered, else pinned), if any */
  active: AgePreview | null
  pinned: boolean
  /** Stations the active pick matches */
  matched: number
  onPreview: (p: AgePreview | null) => void
  /** Pin `t` with `mode`; `null` unpins */
  onPin: (p: AgePreview | null) => void
}) {
  const barRef = useRef<HTMLDivElement>(null)
  const hoverT = useRef<number | null>(null)
  const dragging = useRef(false)
  const { minT, maxT } = scale
  const gradient = `linear-gradient(to right, ${birthColor(0, lightness)}, ${birthColor(0.5, lightness)}, ${birthColor(1, lightness)})`

  const tAt = (clientX: number) => {
    const r = barRef.current!.getBoundingClientRect()
    return r.width > 0 ? min(max((clientX - r.left) / r.width, 0), 1) : 0
  }

  // Pressing or releasing ⇧ / ⌥ / Ctrl while hovering re-picks in place.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (hoverT.current !== null) onPreview({ t: hoverT.current, mode: modeOf(e, pick) })
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKey)
    }
  }, [onPreview, pick])

  const onMove = (e: ReactPointerEvent) => {
    if (e.pointerType !== 'mouse' && !dragging.current) return
    const t = tAt(e.clientX)
    hoverT.current = t
    onPreview({ t, mode: modeOf(e, pick) })
  }
  const onDown = (e: ReactPointerEvent) => {
    dragging.current = true
    e.currentTarget.setPointerCapture(e.pointerId)
    onMove(e)
  }
  const onUp = (e: ReactPointerEvent) => {
    dragging.current = false
    onPin({ t: tAt(e.clientX), mode: modeOf(e, pick) })
    if (e.pointerType !== 'mouse') {
      hoverT.current = null
      onPreview(null)
    }
  }
  const onLeave = (e: ReactPointerEvent) => {
    if (e.pointerType !== 'mouse' || dragging.current) return
    hoverT.current = null
    onPreview(null)
  }

  const range = active && agePickRange(active.t, active.mode)
  const at = active && minT + active.t * (maxT - minT)
  const caption = !active || at === null ? 'Station birth date'
    : `${active.mode === 'near' ? `≈ ${fmt(at)}` : `${fmt(at)} or ${active.mode === 'above' ? 'later' : 'earlier'}`}: ${matched.toLocaleString()} station${matched === 1 ? '' : 's'}`

  return (
    <div className={`${css.legend} ${css.ageLegend}`} data-testid="age-legend">
      <div
        ref={barRef}
        className={css.legendBarWrap}
        onPointerMove={onMove}
        onPointerDown={onDown}
        onPointerUp={onUp}
        onPointerLeave={onLeave}
        onPointerCancel={() => { dragging.current = false; hoverT.current = null; onPreview(null) }}
      >
        <div className={css.legendBar} style={{ background: gradient }} />
        {range && active && <>
          <div className={css.legendBand} style={{ left: `${100 * range[0]}%`, width: `${100 * (range[1] - range[0])}%` }} />
          <div className={css.legendMark} style={{ left: `${100 * active.t}%` }} />
        </>}
      </div>
      <div className={css.legendLabels}>
        <span>{fmt(minT)}</span>
        <span>{fmt(maxT)}</span>
      </div>
      <div className={css.legendCaption}>
        <Tip content={<>{PICK_TIP[pick]}. Hold ⇧ for on or after, ⌥ / Ctrl for on or before; click the bar to pin.</>} placement="top">
          <button type="button" className={css.legendPickBtn} aria-label={PICK_TIP[pick]} onClick={() => setPick(NEXT[pick])}>{GLYPH[pick]}</button>
        </Tip>
        <span data-testid="age-legend-caption">{caption}</span>
        {pinned && <button type="button" className={css.legendClear} aria-label="Clear the picked date" onClick={() => onPin(null)}>×</button>}
      </div>
      {noBirthCount > 0 && <div className={css.legendNoBirth}>
        <span className={css.legendSwatch} style={{ background: NO_BIRTH_COLOR }} />
        {noBirthCount} newer station{noBirthCount === 1 ? '' : 's'} (birth dates end {fmt(maxT)})
      </div>}
    </div>
  )
}
