/**
 * Drag-to-pan on a uPlot chart, by mouse, pen or finger. uPlot has no
 * built-in pan, so this listens for pointer events and live-shifts the
 * x-scale during the drag. The final position is committed to the caller's
 * `onPan` on release (matching pltly's `onRelayout`-after-drag behavior) —
 * intermediate URL/data updates would cause refetch flicker during the
 * gesture.
 *
 * Touch: the container gets `touch-action: pan-y`, so a vertical swipe still
 * scrolls the page (the browser then cancels the pointer, and the chart
 * snaps back) while a horizontal one pans. Moves under `DEAD_ZONE_PX` don't
 * count, so a tap never commits a pan.
 *
 * Designed to be reusable: this hook doesn't know about `TimeRange` or URL
 * state. Callers translate `(minS, maxS)` into their domain — e.g. "switch
 * to Latest mode when `maxS` is within N minutes of `now`".
 */
import { useEffect, useRef } from 'react'
import type uPlot from 'uplot'

const DEAD_ZONE_PX = 4

export interface DragPanOptions {
  enabled?: boolean
  /** Called on release with the new visible x-range (uPlot's scale units,
   *  typically unix seconds for time series). Not called if the drag stayed
   *  within the dead zone (a click or tap). */
  onPan: (minS: number, maxS: number) => void
  /** If set, prevent the pan from pushing `min` below this bound. Typically
   *  the start of the data. Duration is preserved — the window just stops
   *  flush against the edge. */
  clampMinS?: number
  /** Same for the upper bound — typically `now` or the latest available point. */
  clampMaxS?: number
}

export function useDragPan(
  plotRef: React.MutableRefObject<uPlot | null>,
  containerRef: React.RefObject<HTMLElement | null>,
  { enabled = true, onPan, clampMinS, clampMaxS }: DragPanOptions,
): void {
  // Capture onPan in a ref so handler identity is stable across renders.
  const onPanRef = useRef(onPan)
  useEffect(() => { onPanRef.current = onPan }, [onPan])
  const clampMinRef = useRef(clampMinS)
  const clampMaxRef = useRef(clampMaxS)
  useEffect(() => { clampMinRef.current = clampMinS }, [clampMinS])
  useEffect(() => { clampMaxRef.current = clampMaxS }, [clampMaxS])

  useEffect(() => {
    if (!enabled) return
    const container = containerRef.current
    if (!container) return

    // The one pointer driving the current drag; a second finger is ignored.
    let pointerId: number | null = null
    let moved = false
    let startPxX = 0
    let scaleMinAtStart = 0
    let scaleMaxAtStart = 0
    // Track last-set bounds in the hook's closure. If the plot is rebuilt
    // mid-drag (e.g. from a refetch updating the `rows` dep), `plot.scales.x`
    // resets — reading from it on release would skip the commit. Our own
    // tracked values survive plot rebuilds.
    let currentMin = 0
    let currentMax = 0

    const isOverPlotArea = (e: PointerEvent): boolean => {
      const over = plotRef.current?.over as HTMLElement | undefined
      if (!over) return false
      const rect = over.getBoundingClientRect()
      return (
        e.clientX >= rect.left && e.clientX <= rect.right &&
        e.clientY >= rect.top && e.clientY <= rect.bottom
      )
    }

    const onPointerDown = (e: PointerEvent) => {
      if (pointerId !== null || !e.isPrimary) return
      if (e.pointerType === 'mouse' && e.button !== 0) return
      const plot = plotRef.current
      if (!plot || !isOverPlotArea(e)) return
      const { min, max } = plot.scales.x
      if (min == null || max == null) return
      pointerId = e.pointerId
      moved = false
      startPxX = e.clientX
      scaleMinAtStart = currentMin = min
      scaleMaxAtStart = currentMax = max
      container.setPointerCapture?.(e.pointerId)
      container.style.cursor = 'grabbing'
      // Mouse: keep the drag from selecting text. Touch: leave the default,
      // so a vertical swipe can still scroll the page.
      if (e.pointerType === 'mouse') e.preventDefault()
    }

    const onPointerMove = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return
      const plot = plotRef.current
      if (!plot) return
      const deltaPx = e.clientX - startPxX
      if (!moved && Math.abs(deltaPx) < DEAD_ZONE_PX) return
      moved = true
      const bbox = plot.bbox
      if (!bbox.width) return
      // uPlot's bbox is in canvas pixels (devicePixelRatio-scaled); convert to CSS px.
      const plotPxWidth = bbox.width / devicePixelRatio
      const scaleRange = scaleMaxAtStart - scaleMinAtStart
      let deltaScale = -(deltaPx / plotPxWidth) * scaleRange
      // Clamp the shift so the window stays inside [clampMinS, clampMaxS],
      // preserving duration. If both clamps conflict (window wider than the
      // clamped range), direction of drag wins: dragging-backward stops at min,
      // dragging-forward stops at max.
      const clampMin = clampMinRef.current
      const clampMax = clampMaxRef.current
      if (deltaScale < 0 && clampMin != null && scaleMinAtStart + deltaScale < clampMin) {
        deltaScale = Math.min(0, clampMin - scaleMinAtStart)
      }
      if (deltaScale > 0 && clampMax != null && scaleMaxAtStart + deltaScale > clampMax) {
        deltaScale = Math.max(0, clampMax - scaleMaxAtStart)
      }
      currentMin = scaleMinAtStart + deltaScale
      currentMax = scaleMaxAtStart + deltaScale
      plot.setScale('x', { min: currentMin, max: currentMax })
    }

    const end = (e: PointerEvent, commit: boolean) => {
      if (e.pointerId !== pointerId) return
      pointerId = null
      container.style.cursor = 'grab'
      if (container.hasPointerCapture?.(e.pointerId)) container.releasePointerCapture(e.pointerId)
      if (!moved || (currentMin === scaleMinAtStart && currentMax === scaleMaxAtStart)) return
      if (commit) {
        onPanRef.current(currentMin, currentMax)
      } else {
        plotRef.current?.setScale('x', { min: scaleMinAtStart, max: scaleMaxAtStart })
      }
    }
    const onPointerUp = (e: PointerEvent) => end(e, true)
    // The browser took the gesture (e.g. a vertical page scroll): undo the shift.
    const onPointerCancel = (e: PointerEvent) => end(e, false)

    container.addEventListener('pointerdown', onPointerDown)
    container.addEventListener('pointermove', onPointerMove)
    container.addEventListener('pointerup', onPointerUp)
    container.addEventListener('pointercancel', onPointerCancel)
    container.style.cursor = 'grab'
    container.style.touchAction = 'pan-y'

    return () => {
      container.removeEventListener('pointerdown', onPointerDown)
      container.removeEventListener('pointermove', onPointerMove)
      container.removeEventListener('pointerup', onPointerUp)
      container.removeEventListener('pointercancel', onPointerCancel)
      container.style.cursor = ''
      container.style.touchAction = ''
    }
  }, [enabled, plotRef, containerRef])
}
