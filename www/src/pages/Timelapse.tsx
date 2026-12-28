/**
 * `/timelapse` (`specs/timelapse-map.md`, P1–P3): every station, one bin
 * (any `/api/tl` tier, `1h` … `1mo`) per frame, on the shared `GLMap`. `ScatterplotLayer`s with
 * binary per-frame attributes in one of three presets (`st=`: `flow` =
 * diverging color on damped net share, `act` = single-hue glow, `split` =
 * disk/ring for starts/ends), all sized against one per-bin scale frozen for
 * the session. Frames are lerped in JS from a continuous playhead `t` (frame
 * index + φ) driven by one rAF loop that stalls (badge) while the next chunk
 * isn't cached; an idle fill prefetches the rest of the range behind it.
 * Selection (`sel=`; the shared `lib/mapSelection` model, as on
 * `/stations`): tap selects one station, long-press enters multi-select
 * mode, shift/⌘-click toggles, and a long-press- or shift-drag rectangle
 * adds (fed native pointer events from the map's canvas container, so
 * overlays never start a gesture); selected stations get a
 * ring and a row in the selection panel (docked right on desktop, a bottom
 * sheet on phones). Mobile-first chrome: a header strip (date + color bar,
 * tap to expand the legend) and a control bar (prev / play / next +
 * scrubber, with a ⚙ panel for range, bin, speed, style, loop and circle
 * size `sz=`; always expanded on wide screens). The scrubber's totals
 * sparkline previews a frame on hover (click commits `t`).
 * Movie mode (`mv=1`): chrome and interaction off, and `window.__movie` (tk-movie's contract: `seek(i)` by frame, and
 * `draw(ctx)` for recording in the browser; `specs/tk-movie.md`). `px` sets the canvases' pixel ratio. `window.__tl`
 * stays for the Batch image's `render-timelapse.mjs` until the shared movie service replaces it.
 *
 * Chunks come from `query/timelapse.ts` (`/api/tl` first, interim sources
 * where it has no coverage yet); station positions/names from the static
 * assets (`stations-regional.json` + `station-luc.json`) until the
 * `tl-stations.json` sidecar exists.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { paintDom, type MovieContext } from 'tk-movie'
import { useMoviePage } from 'tk-movie/react'
import { useAction } from 'use-kbd'
import { boolParam, intParam, llzParam, optFloatParam, stringParam, useUrlState, type LLZ } from 'use-prms'
import GLMap, { MAP_CREDIT } from '../components/GLMap'
import {
  Chevron, HoverCard, Legend, LegendBar, PIN_RGB, rgbCss, scaleNote, sparkPath, Stats, TlSettings, TlTransport, WIDE, WindowNote,
} from '../components/timelapse/controls'
import { pinIndices, timelapseLayers } from '../components/timelapse/layers'
import { useTimelapse } from '../components/timelapse/useTimelapse'
import { selParam, stationsInRect, useSelection, useSelectionGestures, type Pt, type Rect } from '../lib/mapSelection'
import { useCanHover, useMediaQuery } from '../lib/useMediaQuery'
import { parseHide } from '../query/movieStudio'
import { ensureChunk, useTlStationSeries, type SourceMode } from '../query/timelapse'
import { clockLabel, shortLabel, binUnit } from '../query/timelapseControls'
import { ANCHORS, chunksCovering, chunkOf, formatT, formatYmd, frameStartMs, type Bin, type StationTable } from '../query/timelapseFrames'
import { radiusFactor } from '../query/timelapseSize'
import { movieGrid, movieRange } from '../query/timelapseMovie'
import { useRideAnimation } from '../query/useRideAnimation'
import { BIKE_COLORS, movingRideLayers, ridePathColors, ridePaths, rideRouteOrigins, type RideHeads } from '../components/timelapse/rideLayers'
import { DayClock } from '../components/timelapse/DayClock'
import { MovieTimeline } from '../components/timelapse/MovieTimeline'
import { useFlowRoutes } from '../query/flowRoutes'
import { stage, useMovieSeek } from 'tk-replay'
import css from '../timelapse.module.css'
import type { Layer, PickingInfo } from '@deck.gl/core'
import type { MapboxOverlay } from '@deck.gl/mapbox'
import type { Map as MaplibreMapInstance } from 'maplibre-gl'

const { floor, max, round } = Math

declare global {
  interface Window {
    /** Movie-mode seek resolves after data, deck redraw, and map idle. */
    __tl?: { frames: number; fps: number; seconds: number; start: string; end: string; seek: (i: number) => Promise<void> }
  }
}

const SYSTEM_LLZ: LLZ = { lat: 40.735, lng: -73.975, zoom: 11 }
const viewParam = llzParam({ default: SYSTEM_LLZ, latLngDecimals: 6, zoomDecimals: 3 })

export default function Timelapse() {
  const [mv] = useUrlState('mv', boolParam)
  const [pv] = useUrlState('pv', boolParam)
  const [pxRaw] = useUrlState('px', optFloatParam({ encoding: 'string' }))
  const px = mv && pxRaw !== null && pxRaw > 0 ? pxRaw : undefined
  const location = useLocation()
  const [anim] = useUrlState('anim', boolParam)
  const [flow, setFlow] = useUrlState('flow', stringParam())
  const routeMode = flow === 'routes'
  const [colorRaw, setColorRaw] = useUrlState('clr', stringParam())
  const [trailRaw, setTrailRaw] = useUrlState('trail', intParam(120))
  const colorBy = colorRaw === 'user' ? 'user' : 'bike'
  const trail = Math.min(600, max(5, trailRaw))
  const animationReady = useRef(false)
  const tl = useTimelapse({ mv, defaultBin: anim ? '1m' : '1d', clockReady: anim ? animationReady : undefined })
  const {
    qc, src, bin, range, iStart, iEnd, tUrl, tToI, setT, playing, peek, table, frames, shown: countShown, shownFrames, frame,
    scale, scaleFrozen, preset, sz, sp, shownWindows, windowWidth, planSettled,
  } = tl
  const shown = anim ? tl.tView : countShown
  const frameMs = frameStartMs(bin, floor(shown))
  const shownMs = frameMs + (shown - floor(shown)) * (frameStartMs(bin, floor(shown) + 1) - frameMs)
  const animation = useRideAnimation(shownMs, anim)
  const bucket = floor(animation.seconds / 900) * 900
  const routeOrigins = useMemo(() => rideRouteOrigins(animation.day, bucket, trail), [animation.day, bucket, trail])
  const routeData = useFlowRoutes(anim && routeMode, routeOrigins, 'out', { city: false })
  const ready = animation.ready && (!routeMode || !!routeData.data || !!routeData.error)
  animationReady.current = ready
  const midnight = floor(shownMs / 86400000) * 86400
  const rides = useMemo(() => animation.day ? ridePaths(animation.day, bucket, trail, routeMode ? routeData.data : undefined, midnight) : null, [animation.day, bucket, trail, routeMode, routeData.data, midnight])
  const steadyColors = useMemo(() => rides && ridePathColors(rides.steady, colorBy), [rides, colorBy])
  // The last frame's heads, whose arrays `headsAt` reuses: the memo keys on the moment, not on them
  const heads = useRef<RideHeads>({})
  const moving = useMemo(() => rides && steadyColors
    ? movingRideLayers(rides, steadyColors, heads.current, animation.seconds, trail, colorBy)
    : { active: 0, routed: 0, layers: [] }, [rides, steadyColors, animation.seconds, trail, colorBy])
  const [view, setView] = useUrlState('ll', viewParam)
  useEffect(() => {
    if (mv && pv) window.parent.postMessage({ type: 'ctbk-movie-view', view: viewParam.encode(view) ?? '' }, window.location.origin)
  }, [mv, pv, view])
  const [pins, setPins] = useUrlState('sel', selParam)
  const [fpbRaw] = useUrlState('fpb', stringParam())
  const [captureFps] = useUrlState('cfps', intParam(30))
  const [clip] = useUrlState('clip', stringParam())
  const [captureStart, captureAfter] = useMemo(() => movieRange(bin, iStart, iEnd, mv ? clip : undefined), [bin, iStart, iEnd, mv, clip])
  const liveMovieSeries = useMemo(() => tl.totals.slice(captureStart - iStart, captureAfter - iStart), [tl.totals, captureStart, captureAfter, iStart])
  const movieSeriesKey = `${src}:${bin}:${captureStart}:${captureAfter}`
  const [movieSnapshot, setMovieSnapshot] = useState<{ key: string; values: Float64Array }>()
  useEffect(() => {
    // A capture can outlive the inactive query chunks' GC interval. Retain only
    // the complete totals vector, rather than pinning every station chunk.
    if (mv && liveMovieSeries.length && liveMovieSeries.every(Number.isFinite)) {
      setMovieSnapshot((previous) => previous?.key === movieSeriesKey ? previous : { key: movieSeriesKey, values: liveMovieSeries })
    }
  }, [mv, movieSeriesKey, liveMovieSeries])
  const movieSeries = mv && movieSnapshot?.key === movieSeriesKey ? movieSnapshot.values : liveMovieSeries
  const movieTotalsReady = movieSeries.every(Number.isFinite)
  const fpb = /^\d+$/.test(fpbRaw ?? '') ? max(1, Number(fpbRaw)) : undefined
  const grid = useMemo(() => movieGrid(captureAfter - captureStart, sp, max(1, captureFps), fpb), [captureStart, captureAfter, sp, captureFps, fpb])
  const [cap] = useUrlState('cap', stringParam())
  const [tileBase] = useUrlState('tileBase', stringParam())
  const [hideRaw] = useUrlState('hide', stringParam())
  const hide = parseHide(mv ? hideRaw : undefined)
  const wide = useMediaQuery(WIDE)
  const canHover = useCanHover()

  // Selection: `sel=` (URL) + multi-select mode (session-local).
  const { multi, apply: applySel } = useSelection(pins, setPins)
  useAction('tl:unpin', { label: 'Clear selection', group: 'Timelapse', defaultBindings: ['escape'], handler: () => applySel({ t: 'clear' }), enabled: !mv && (pins.length > 0 || multi) })

  const pinIdx = useMemo(() => pinIndices(table, pins), [table, pins])

  // Hovered station (mouse only) + where, for the floating hover card.
  const [hover, setHover] = useState<{ i: number; x: number; y: number } | null>(null)
  // Circle size: `sz` × a zoomed-out shrink, on top of the presets' radii.
  const rf = radiusFactor(sz, view.zoom)
  const circleLayers = useMemo<Layer[]>(() => (table && frame
    ? timelapseLayers({
      table,
      frame,
      preset,
      rf,
      pinIdx,
      pickable: !mv,
      onHover: canHover ? (info: PickingInfo) => setHover(info.index >= 0 ? { i: info.index, x: info.x, y: info.y } : null) : undefined,
    })
    : []), [table, frame, preset, pinIdx, mv, canHover, rf])
  const layers = anim ? moving.layers : circleLayers

  // ---- Movie mode: `window.__movie` (and `__tl`) ---------------------------
  // Each seek: fetch what the frame needs (the range's totals; outside `anim`, the station chunks under it), then
  // tk-replay's staged seek: a committed render showing exactly that `t` with its data ready, a deck draw of those
  // layers, then MapLibre idle; then set `data-tl-frame`.
  const pageRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<MaplibreMapInstance | null>(null)
  const [, setMapMounted] = useState(false)
  const frameReady = (!mv || movieTotalsReady) && (anim ? ready : shownFrames.ready && (windowWidth === 1 || shownWindows.ready) && scaleFrozen && layers.length > 0)
  const rendered = useRef({ t: NaN, ready: false, totalsReady: false })
  const movie = useMovieSeek({
    on: mv,
    setT,
    ready: (tt) => rendered.current.t === tt && rendered.current.ready,
    map: () => mapRef.current,
  })
  // What deck drew, and the moment of the layers that are ready: deck's frame counts for a seek only if it drew those
  // layers. Layers made while a frame's data loaded may be the same objects once it's ready, and deck doesn't draw again
  // for the same layers, so a frame already drawn counts when its layers become ready.
  const drawn = useRef<Layer[] | null>(null)
  const readyLayers = useRef<{ layers: Layer[]; t: number } | null>(null)
  useLayoutEffect(() => {
    rendered.current = { t: shown, ready: frameReady, totalsReady: movieTotalsReady }
    readyLayers.current = frameReady ? { layers, t: shown } : null
    if (mv && frameReady && drawn.current === layers) movie.onFrame(shown)
  })
  const onAfterRender = useCallback((layersDrawn: Layer[]) => {
    drawn.current = layersDrawn
    const r = readyLayers.current
    movie.onFrame(r && r.layers === layersDrawn ? r.t : null)
  }, [movie])
  // Seeks run one at a time: frame i + 1's fetches don't start before frame i is drawn.
  const seekChain = useRef<Promise<void>>(Promise.resolve())
  const seekRef = useRef<((i: number) => Promise<void>) | null>(null)
  useEffect(() => {
    // Exporters read the frame count once: none until `len` has settled it
    if (!mv || !planSettled) return
    const totalsReady = Promise.all(chunksCovering(bin, captureStart, captureAfter - 1).map((k) => ensureChunk(qc, src, 'start', bin, k)))
    const doSeek = async (i: number) => {
      const tt = captureStart + grid.offset(i)
      const diagnostic = () => ({ requested: tt, rendered: rendered.current.t, totalsReady: rendered.current.totalsReady })
      try {
        await stage('totals data', () => totalsReady, diagnostic)
        const a = floor(tt)
        const ks = Array.from(new Set([chunkOf(bin, a), chunkOf(bin, a + 1)]))
        if (!anim) await stage('station data', () => Promise.all(ks.flatMap((k) => ANCHORS.map((anchor) => ensureChunk(qc, src, anchor, bin, k)))), diagnostic)
        await movie.seek(tt)
      } catch (e) {
        throw new Error(`Frame ${i}: ${e instanceof Error ? e.message : String(e)}`)
      }
      pageRef.current?.setAttribute('data-tl-frame', String(i))
    }
    const seek = (i: number) => {
      const p = seekChain.current.then(() => doSeek(i))
      seekChain.current = p.catch(() => {})
      return p
    }
    seekRef.current = seek
    window.__tl = { frames: grid.frames, fps: grid.fps, seconds: grid.seconds, start: formatT(frameStartMs(bin, captureStart)), end: formatT(frameStartMs(bin, captureAfter)), seek }
    // Land on the URL's `t` so `[data-tl-frame]` appears without a caller.
    seek(Math.max(0, Math.min(grid.frames - 1, round((tToI(tUrl) - captureStart) / grid.step)))).catch((e) => console.error('Movie seek', e))
    return () => {
      seekRef.current = null
      delete window.__tl
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mv, planSettled, bin, captureStart, captureAfter, grid, src, anim, movie])

  // The frame shown, painted where the page lays it out: the map's and deck's canvases, then the header and timeline
  const draw = useCallback((ctx: MovieContext) => {
    if (!pageRef.current) throw new Error('The movie page isn\'t mounted')
    paintDom(ctx, pageRef.current)
  }, [])
  useMoviePage(mv && planSettled ? {
    frames: grid.frames,
    fps: grid.fps,
    seek: (i) => seekRef.current ? seekRef.current(i) : Promise.reject(new Error('Movie mode isn\'t ready')),
    draw,
  } : null)

  // ---- Selection gestures (`lib/mapSelection`) -----------------------------
  // Taps pick with deck's `pickObject` (a wider radius for fingers);
  // rectangles test projected station positions (`stationsInRect`).
  const overlayRef = useRef<MapboxOverlay | null>(null)
  const [gestureMap, setGestureMap] = useState<MaplibreMapInstance | null>(null)
  const dragRect = useSelectionGestures(gestureMap, {
    pickAt: (at: Pt, touch: boolean) => {
      const o = overlayRef.current
      if (!o || !table) return null
      const info = o.pickObject({ x: at.x, y: at.y, radius: touch ? 12 : 3 })
      return info && info.index >= 0 ? table.ids[info.index] : null
    },
    pickRect: (r: Rect) => {
      const m = gestureMap
      if (!m || !table || !frame) return []
      // Current (named) stations, plus any retired one active this frame.
      const keep = (j: number) => table.names[j] !== table.ids[j] || frame.starts[j] + frame.ends[j] > 0
      const project = (lng: number, lat: number): [number, number] => {
        const p = m.project([lng, lat])
        return [p.x, p.y]
      }
      return stationsInRect(table.positions, project, r, keep).map((j) => table.ids[j])
    },
    apply: applySel,
  }, !mv && !anim)

  // Control-bar height → `--tl-controls-h`, so the selection panel / bottom
  // sheet sits just above it.
  const controlsRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const c = controlsRef.current
    const page = pageRef.current
    if (!c || !page) return
    const set = () => page.style.setProperty('--tl-controls-h', `${c.offsetHeight}px`)
    set()
    const ro = new ResizeObserver(set)
    ro.observe(c)
    return () => ro.disconnect()
  }, [mv])

  const [legendOpen, setLegendOpen] = useState(() => mv || window.matchMedia(WIDE).matches)
  const [settingsOpen, setSettingsOpen] = useState(false)

  const i = floor(shown)
  const stalled = playing && !(anim ? ready : frames.ready)
  const iMs = frameStartMs(bin, i + (!anim && tl.windowWidth > 1 ? 1 : 0))
  const dateStr = wide || mv ? clockLabel(bin, iMs) : shortLabel(bin, iMs)
  const nFramesRange = iEnd - iStart + 1
  const fmt = (n: number) => round(n).toLocaleString('en-US')
  const unit = binUnit(tl.windowCode)
  const note = scaleNote(scale, scaleFrozen, sz, view.zoom)
  const showSettings = wide || settingsOpen

  return (
    <div ref={pageRef} className={css.page} data-og-page-ready={anim ? ready : shownFrames.ready && (windowWidth === 1 || shownWindows.ready)} data-tl-frame={mv ? undefined : i} onMouseLeave={() => setHover(null)}>
      {mv && pv && <MoviePreviewKeys />}
      <GLMap
        layers={layers}
        center={[view.lat, view.lng]}
        zoom={view.zoom}
        onMove={mv && !pv ? undefined : (la, ln, z) => setView({ lat: la, lng: ln, zoom: z })}
        onReady={(m) => { mapRef.current = m; setMapMounted(true) }}
        onOverlay={(o, m) => { overlayRef.current = o; setGestureMap(m) }}
        onAfterRender={mv ? onAfterRender : undefined}
        interactive={!mv || pv}
        preciseCamera={pv}
        preserveDrawingBuffer={mv}
        pixelRatio={px}
        tileBase={tileBase}
        basemap={!hide.map}
        cursor={hover !== null ? 'pointer' : 'grab'}
        className={css.map}
      >
        {!hide.header && <div className={`${css.header}${anim ? ` ${css.withClock}` : ''}${mv ? ` ${css.movieHeader}` : ''}`} data-testid="tl-header">
          {anim && <DayClock ms={shownMs} />}
          <div className={css.headerCopy}>
            <div className={css.headRow}>
              <span className={css.clockDate} data-testid="tl-clock">{dateStr}</span>
              {!anim && <WindowNote tl={tl} />}
              <div className={css.badges}>
                {(anim ? animation.missing : frame?.missing) && <span className={`${css.badge} ${css.badgeWarn}`} data-testid="tl-no-data">no data</span>}
                {!mv && <>
                  {stalled && <span className={`${css.badge} ${css.badgeWarn}`}>buffering…</span>}
                  {!(anim ? ready : frames.ready) && !playing && <span className={css.badge}>loading…</span>}
                  {anim && routeMode && routeData.error && <span className={`${css.badge} ${css.badgeWarn}`}>routes unavailable · straight paths</span>}
                  {(anim ? animation.error : frames.error) && <span className={`${css.badge} ${css.badgeError}`}>error: {(anim ? animation.error : frames.error)!.message}</span>}
                  {!anim && frame?.source === 'synth' && <span className={`${css.badge} ${css.badgeWarn}`}>synthetic</span>}
                </>}
              </div>
              {!mv && (
                <button type="button" className={css.info} onClick={() => setLegendOpen(!legendOpen)} aria-expanded={legendOpen} aria-label={legendOpen ? 'Hide legend' : 'Show legend'}>
                  {legendOpen ? '×' : 'i'}
                </button>
              )}
            </div>
            {!anim && <button type="button" className={css.barBtn} onClick={() => setLegendOpen(!legendOpen)} aria-label="Toggle legend" disabled={mv}>
              <LegendBar preset={preset} />
            </button>}
            {anim && <div className={css.legendBody}>
              <div data-testid="ride-active">{moving.active.toLocaleString('en-US')} rides in progress</div>
              {mv && colorBy === 'bike' && <div className={css.movieBikeLegend}>
                <span><i style={{ background: rgbCss(BIKE_COLORS.electric) }} /> electric</span>
                <span><i style={{ background: rgbCss(BIKE_COLORS.classic) }} /> classic</span>
              </div>}
              {legendOpen && !mv && <>
              <div className={css.clockSub}>Animation preview · {routeMode ? <><span data-testid="ride-routed">{moving.routed.toLocaleString('en-US')} active rides on inferred bike routes</span> · {routeData.city ? 'city catalog' : routeData.nj ? 'JC/Hoboken catalog + NYC sample' : 'sample coverage'}; other rides use straight paths</> : 'inferred straight paths'} · round-trip loops · rides over 3h fade out</div>
              <div className={css.clockSub}>{colorBy === 'bike' ? 'light purple: electric · blue: classic · gray: unknown' : 'green: member · pink: casual · gray: unknown'}</div>
              {animation.month && (animation.month.invalidDuration > 0 || animation.month.unmapped > 0) && <div className={css.clockSub} data-testid="ride-exclusions">
                This month excludes {animation.month.invalidDuration.toLocaleString('en-US')} invalid-duration records and {animation.month.unmapped.toLocaleString('en-US')} rides with unmapped stations.
              </div>}
              {animation.month && !animation.month.final && <div className={css.clockSub}>Provisional month · late-ending rides may be added with the next data release.</div>}
              {!mv && <div className={css.group}>
                <label><input type="checkbox" checked={routeMode} onChange={(e) => setFlow(e.target.checked ? 'routes' : undefined)} /> Inferred bike routes</label>
                <label>Color <select className={css.select} aria-label="Ride color" value={colorBy} onChange={(e) => setColorRaw(e.target.value)}><option value="bike">Bike type</option><option value="user">User type</option></select></label>
                <label>Trail <select className={css.select} aria-label="Trail length" value={trail} onChange={(e) => setTrailRaw(Number(e.target.value))}>{[30, 60, 120, 300, 600].map((n) => <option key={n} value={n}>{n}s</option>)}</select></label>
                <Link to={`/timelapse?b=${bin}&d=${formatYmd(range[0])}-${formatYmd(range[1])}&t=${formatT(shownMs)}&len=${tl.length}&sp=${sp}&ll=${viewParam.encode(view) ?? ''}`}>Station counts</Link>
              </div>}
              </>}
            </div>}
            {!anim && legendOpen && (
              <div className={css.legendBody} data-testid="tl-legend">
                <Legend preset={preset} unit={unit} note={note} />
                <div className={css.clockSub}>
                  {mv
                    ? <>{frame && !frame.missing && <>{fmt(frame.starts.reduce((a, b) => a + b, 0))} rides started</>}</>
                    : <>
                      {formatYmd(range[0])} – {formatYmd(range[1])} · {bin} bins · frame {i - iStart + 1} of {nFramesRange}
                      {peek !== null && <> · preview</>}
                      {frame && !frame.missing && <> · {fmt(frame.starts.reduce((a, b) => a + b, 0))} starts</>}
                    </>}
                </div>
                {!mv && frame && (
                  <div className={css.chips}>
                    {frame.missing && <span className={css.chip}>no data: past the last published month</span>}
                    {frame.source === 'api' && <span className={css.chip}>source: rides-tl (/api/tl)</span>}
                    {frame.source === 'shard' && <span className={css.chip}>source: live pyramid shard (interim)</span>}
                    {frame.source === 'synth' && <span className={css.chip}>synthesized from monthly station totals (interim)</span>}
                    {frame.unmapped > 0 && <span className={css.chip}>{fmt(frame.unmapped)} rides at unmapped stations</span>}
                  </div>
                )}
                {!mv && <Link to={`/timelapse?anim=1&b=1m&d=${formatYmd(shownMs)}-${formatYmd(shownMs)}&t=${formatT(shownMs)}&len=60&ll=${viewParam.encode(view) ?? ''}`}>Animate this day</Link>}
              </div>
            )}
          </div>
        </div>}
        {cap && <div className={css.caption}>{cap}</div>}
        {mv && !hide.timeline && <MovieTimeline series={movieSeries} start={frameStartMs(bin, captureStart)} end={frameStartMs(bin, captureAfter)} frame={shown - captureStart} unit={binUnit(bin)} credit={!hide.map} />}
        {mv && hide.timeline && !hide.map && <div className={css.movieCredit} data-testid="movie-credit">{MAP_CREDIT}</div>}
        {dragRect && (
          <div className={css.dragRect} style={{ left: dragRect.x0, top: dragRect.y0, width: dragRect.x1 - dragRect.x0, height: dragRect.y1 - dragRect.y0 }} />
        )}
        {!mv && !anim && canHover && table && frame && hover !== null && !dragRect && (
          <HoverCard
            x={hover.x}
            y={hover.y}
            w={pageRef.current?.clientWidth ?? 0}
            name={table.names[hover.i]}
            starts={frame.starts[hover.i]}
            ends={frame.ends[hover.i]}
            selected={pinIdx.includes(hover.i)}
            multi={multi}
          />
        )}
        {!mv && !anim && table && frame && (pinIdx.length > 0 || multi) && (
          <SelPanel
            src={src}
            bin={bin}
            table={table}
            idx={pinIdx}
            starts={frame.starts}
            ends={frame.ends}
            iStart={iStart}
            iEnd={iEnd}
            i={i}
            multi={multi}
            wide={wide}
            onRemove={(id) => applySel({ t: 'remove', id })}
            onClear={() => applySel({ t: 'clear' })}
            onDone={() => applySel({ t: 'done' })}
          />
        )}
        {!anim && !table && <div className={css.loading}>Loading stations…</div>}
        {!mv && (
          <div className={css.controls} ref={controlsRef} data-testid="tl-controls">
            <Link className={css.movieLink} to={`/movie${location.search}`}>Movie preview & export</Link>
            {showSettings && <TlSettings tl={tl} animation={anim} />}
            <TlTransport tl={tl} wide={wide} settingsOpen={settingsOpen} onToggleSettings={() => setSettingsOpen(!settingsOpen)} />
          </div>
        )}
      </GLMap>
    </div>
  )
}

function MoviePreviewKeys() {
  const send = (action: string) => window.parent.postMessage({ type: 'ctbk-movie-key', action }, window.location.origin)
  useAction('movie-preview:play', { label: 'Play / pause movie preview', group: 'Movie', defaultBindings: ['space'], handler: () => send('play') })
  useAction('movie-preview:prev', { label: 'Previous movie frame', group: 'Movie', defaultBindings: ['arrowleft'], handler: () => send('prev') })
  useAction('movie-preview:next', { label: 'Next movie frame', group: 'Movie', defaultBindings: ['arrowright'], handler: () => send('next') })
  return null
}

/** Selected stations: docked right (desktop) or a collapsible bottom sheet
 *  (phone), with a count, Clear, and Done while in multi-select mode. */
function SelPanel({ src, bin, table, idx, starts, ends, iStart, iEnd, i, multi, wide, onRemove, onClear, onDone }: {
  src: SourceMode
  bin: Bin
  table: StationTable
  idx: number[]
  starts: Float32Array
  ends: Float32Array
  iStart: number
  iEnd: number
  i: number
  multi: boolean
  wide: boolean
  onRemove: (id: string) => void
  onClear: () => void
  onDone: () => void
}) {
  const [collapsed, setCollapsed] = useState(false)
  const n = idx.length
  const single = n === 1 && !multi
  return (
    <div className={`${css.panel} ${collapsed && !wide ? css.panelCollapsed : ''}`} data-testid="tl-sel-panel">
      <div className={css.panelHead}>
        {!wide && (
          <button type="button" className={css.collapse} onClick={() => setCollapsed(!collapsed)} aria-expanded={!collapsed} aria-label={collapsed ? 'Expand selection' : 'Collapse selection'}>
            <Chevron dir={collapsed ? 'right' : 'left'} />
          </button>
        )}
        <span className={css.panelCount} data-testid="tl-sel-count">
          {n} selected
          {multi && <span className={css.modeTag}>multi-select</span>}
        </span>
        <span className={css.panelBtns}>
          {multi && <button type="button" className={`${css.btn} ${css.done}`} onClick={onDone} data-testid="tl-sel-done">Done</button>}
          {n > 0 && <button type="button" className={css.btn} onClick={onClear} data-testid="tl-sel-clear">Clear</button>}
        </span>
      </div>
      {multi && !collapsed && <div className={css.panelHint}>Tap stations to add / remove; long-press + drag to box-select.</div>}
      {!(collapsed && !wide) && (
        <div className={css.rows}>
          {idx.map((s) => (
            <SelRow
              key={table.ids[s]}
              src={src}
              bin={bin}
              id={table.ids[s]}
              name={table.names[s]}
              linkable={table.names[s] !== table.ids[s]}
              starts={starts[s]}
              ends={ends[s]}
              iStart={iStart}
              iEnd={iEnd}
              i={i}
              big={single}
              onRemove={() => onRemove(table.ids[s])}
            />
          ))}
        </div>
      )}
    </div>
  )
}

/** One selected station: current-frame stats + a sparkline of starts + ends
 *  over the range from whatever chunks are cached (gaps where they aren't);
 *  `big` (a lone selection): a taller sparkline and a station-page link. */
function SelRow({ src, bin, id, name, linkable, starts, ends, iStart, iEnd, i, big, onRemove }: {
  src: SourceMode
  bin: Bin
  id: string
  name: string
  linkable: boolean
  starts: number
  ends: number
  iStart: number
  iEnd: number
  i: number
  big: boolean
  onRemove: () => void
}) {
  const series = useTlStationSeries(src, bin, id, iStart, iEnd)
  const W = big ? 280 : 90
  const H = big ? 48 : 22
  const path = useMemo(() => sparkPath(series, W, H), [series, W, H])
  const n = series.length
  const x = n ? ((i - iStart + 0.5) / n) * W : 0
  const spark = (
    <svg className={big ? css.sparkBig : css.sparkMini} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
      {path && <path d={path} fill="none" stroke={rgbCss(PIN_RGB)} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />}
      <line x1={x} x2={x} y1={0} y2={H} stroke="rgba(255,255,255,0.6)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
    </svg>
  )
  return (
    <div className={`${css.selRow} ${big ? css.selRowBig : ''}`} data-testid="tl-pin">
      <div className={css.selMain}>
        <span className={css.selName}>{name}</span>
        <span className={css.cardStat}><Stats starts={starts} ends={ends} /></span>
      </div>
      {!big && spark}
      <button type="button" className={css.unpin} onClick={onRemove} aria-label={`Remove ${name}`}>×</button>
      {big && spark}
      {big && linkable && <Link className={css.stationLink} to={`/s/${id}`}>Station page →</Link>}
    </div>
  )
}

