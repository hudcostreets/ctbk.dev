/**
 * The GL map shell: a MapLibre `<Map>` (raster basemap) with a deck.gl
 * `MapboxOverlay` on top, camera state in/out via `center`/`zoom`/`onMove`,
 * and a `ready` hook that hands the caller the underlying maplibre instance.
 *
 * Factored out of `StationMapGL` (`specs/timelapse-map.md` "Rendering") so
 * that `/stations` and `/timelapse` share one basemap/overlay/camera setup
 * while each owns its own deck layers and chrome. Deliberately minimal:
 * layers, cursor and any overlays are the caller's; this only owns the map.
 */
import { useCallback, useEffect, useMemo, useRef, type ReactNode } from 'react'
import { Map as MaplibreMap, useControl, useMap, type MapLayerMouseEvent } from 'react-map-gl/maplibre'
import { MapboxOverlay } from '@deck.gl/mapbox'
import { stadiaTiles } from './stadia'
import { useTheme } from '../contexts/ThemeContext'
import type { Layer } from '@deck.gl/core'
import type { Map as MaplibreMapInstance, StyleSpecification } from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'

const { round } = Math

/**
 * Raster basemap style (Stadia tiles — the same ones the react-leaflet map
 * uses, so they're already allowlisted for this origin; a dev server on the tailnet adds a key, see `./stadia`). Deliberately raster,
 * not a CARTO vector style: under Vite the maplibre vector-tile worker wasn't
 * running (style + TileJSON + sprite load 200, but zero .mvt tiles ever
 * requested → black map). Raster tiles decode on the main thread, so they
 * render regardless. Revisit CARTO vector once the worker is sorted.
 */
/** The basemap tiles' credit, wherever they show */
export const MAP_CREDIT = '© Stadia Maps © OpenMapTiles © OpenStreetMap'

export function rasterStyle(dark: boolean, tileBase?: string, basemap = true): StyleSpecification {
  if (!basemap) return { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#000' } }] }
  const url = tileBase
    ? `${tileBase}/{z}/{x}/{y}.png`
    : dark
      ? stadiaTiles('alidade_smooth_dark')
      : stadiaTiles('alidade_smooth')
  return {
    version: 8,
    sources: { base: { type: 'raster', tiles: [url], tileSize: 256 } },
    layers: [{ id: 'base', type: 'raster', source: 'base' }],
  }
}

/** deck.gl layers as a MapLibre control, updated in place each render. */
function DeckOverlay({ layers, pixelRatio, onAfterRender, onOverlay }: {
  layers: Layer[]
  pixelRatio?: number
  onAfterRender?: (layers: Layer[]) => void
  onOverlay?: (o: MapboxOverlay, map: MaplibreMapInstance) => void
}) {
  // Overlaid (not interleaved): deck renders in its own canvas ABOVE maplibre's
  // basemap canvas. Interleaved mode (deck drawing into maplibre's GL context)
  // left the basemap unpainted here — tiles fetched 200 but never composited.
  // Overlaid is exactly the stacking we want (marks over basemap) anyway.
  const useDevicePixels = pixelRatio ?? true
  const overlay = useControl(() => new MapboxOverlay({ interleaved: false, layers, useDevicePixels }))
  // The layers last given to deck, which its next draw shows: set where deck gets them.
  const given = useRef(layers)
  given.current = layers
  const afterRef = useRef(onAfterRender)
  afterRef.current = onAfterRender
  const afterRender = useCallback(() => afterRef.current?.(given.current), [])
  // deck calls `props.onAfterRender` unconditionally: an explicit
  // `undefined` would replace its no-op default and throw on every draw.
  overlay.setProps(onAfterRender ? { layers, useDevicePixels, onAfterRender: afterRender } : { layers, useDevicePixels })
  const onOverlayRef = useRef(onOverlay)
  onOverlayRef.current = onOverlay
  const { current: mapRef } = useMap()
  useEffect(() => { if (mapRef) onOverlayRef.current?.(overlay, mapRef.getMap()) }, [overlay, mapRef])
  return null
}

export interface GLMapProps {
  /** deck.gl layers, re-applied every render (deck diffs them). */
  layers: Layer[]
  /** `[lat, lng]` (Leaflet order, as the `ll` URL param stores it). */
  center: [number, number]
  zoom: number
  /** Camera changes, rounded to 3 decimals / integer zoom (URL-friendly). */
  onMove?: (lat: number, lng: number, zoom: number) => void
  /** Movie preview preserves fractional zoom and sub-meter camera coordinates. */
  preciseCamera?: boolean
  /** Any click on the map (deck picks fire alongside it; see `StationMapGL`
   *  for the "just picked" guard). */
  onClick?: (e: MapLayerMouseEvent) => void
  /** Called once with the maplibre instance after `load`. */
  onReady?: (map: MaplibreMapInstance) => void
  cursor?: string
  /** Movie mode (`specs/timelapse-map.md`): keep the basemap's drawing buffer
   *  so a screenshot right after render isn't black. Off by default (a
   *  buffer copy per frame). */
  preserveDrawingBuffer?: boolean
  /** Canvas pixels per CSS pixel, for the basemap and deck's overlay: movie mode's `px`, so that a recording gets
   *  canvases at exactly the video's size on any screen. The device's by default; read once, at load. */
  pixelRatio?: number
  /** Pan/zoom/rotate enabled (default). Movie mode fixes the camera. */
  interactive?: boolean
  /** After every deck redraw, with the layers it drew (movie mode's "frame rendered" signal). */
  onAfterRender?: (layers: Layer[]) => void
  /** Local raster tile cache root (`{tileBase}/{z}/{x}/{y}.png`), as in
   *  `StationMap` (`specs/done/deterministic-screenshots.md`). */
  tileBase?: string
  /** False: no tiles, black behind the overlay (movie mode's `hide=m`) */
  basemap?: boolean
  /** `position: relative` wrapper class (sizing is the caller's). */
  className?: string
  /** Rendered inside the wrapper, above the map (overlays, drawers, chrome). */
  children?: ReactNode
  /** Wrapper element ref (e.g. for capture-phase mouse listeners). */
  containerRef?: React.RefObject<HTMLDivElement>
  /** Called once with the deck overlay (imperative `pickObject`) and the
   *  maplibre instance, as soon as they exist: unlike `onReady`, without
   *  waiting for `load` (which waits on basemap tiles). */
  onOverlay?: (overlay: MapboxOverlay, map: MaplibreMapInstance) => void
}

export default function GLMap({
  layers,
  center,
  zoom,
  onMove,
  preciseCamera = false,
  onClick,
  onReady,
  cursor = 'grab',
  preserveDrawingBuffer = false,
  pixelRatio,
  interactive = true,
  onAfterRender,
  tileBase,
  basemap = true,
  className,
  children,
  containerRef,
  onOverlay,
}: GLMapProps) {
  const { actualTheme } = useTheme()
  const dark = actualTheme === 'dark'
  const mapStyle = useMemo(() => rasterStyle(dark, tileBase, basemap), [dark, tileBase, basemap])
  const onReadyRef = useRef(onReady)
  onReadyRef.current = onReady
  const observerRef = useRef<ResizeObserver | null>(null)
  useEffect(() => () => observerRef.current?.disconnect(), [])

  return (
    <div ref={containerRef} style={{ position: 'relative' }} className={className}>
      <MaplibreMap
        initialViewState={{ longitude: center[1], latitude: center[0], zoom }}
        mapStyle={mapStyle}
        attributionControl={false}
        cursor={cursor}
        interactive={interactive}
        canvasContextAttributes={{ preserveDrawingBuffer }}
        pixelRatio={pixelRatio}
        dragRotate={!preciseCamera}
        touchPitch={!preciseCamera}
        onMove={(e) => onMove?.(...(preciseCamera
          ? [e.viewState.latitude, e.viewState.longitude, e.viewState.zoom] as const
          : [round(e.viewState.latitude * 1000) / 1000, round(e.viewState.longitude * 1000) / 1000, round(e.viewState.zoom)] as const))}
        onClick={onClick}
        // maplibre renders black until it's resized to the settled flex/100vh
        // container size; resize on load + keep in sync with a ResizeObserver.
        onLoad={(e) => {
          const m = e.target
          if (preciseCamera) m.touchZoomRotate.disableRotation()
          m.resize()
          observerRef.current?.disconnect()
          observerRef.current = new ResizeObserver(() => m.resize())
          observerRef.current.observe(m.getContainer())
          onReadyRef.current?.(m)
        }}
        style={{ width: '100%', height: '100%' }}
      >
        <DeckOverlay layers={layers} pixelRatio={pixelRatio} onAfterRender={onAfterRender} onOverlay={onOverlay} />
      </MaplibreMap>
      {children}
    </div>
  )
}
