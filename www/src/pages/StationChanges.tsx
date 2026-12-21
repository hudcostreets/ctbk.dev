/**
 * `/changes` — stations opened, closed, moved, renumbered and renamed in Citi Bike's daily GBFS feed, by month,
 * beside a map of them. Data: `station-changes.json`, rewritten by the monthly `ctbk station-luc-build`, whose
 * Slack notice links here (`#YYYY-MM`). `?k=` filters kinds (`KIND_CODES`).
 */
import { Fragment, useEffect, useMemo, useState, type CSSProperties } from 'react'
import { CircleMarker, MapContainer, Polyline, TileLayer, Tooltip as LTooltip, useMap } from 'react-leaflet'
import { Link, useLocation } from 'react-router-dom'
import 'leaflet/dist/leaflet.css'
import { codesParam, useUrlState } from 'use-prms'
import css from './StationChanges.module.css'
import { Footer } from '../components/Footer'
import { TILE_STYLES, resolveTileStyle } from '../components/stationMapCommon'
import { useTheme } from '../contexts/ThemeContext'
import {
  dayLabel, eventKey, groupByMonth, kindCounts, KIND_CODES, KIND_LABEL, KINDS, longDate,
  type ChangeEvent, type Kind, type StationRef,
} from '../lib/stationChanges'
import { useStationChanges } from '../query/stationChanges'

const KIND_COLORS: Record<'light' | 'dark', Record<Kind, string>> = {
  light: { moved: '#1f6fb4', renumbered: '#5c6bc0', opened: '#2e7d32', reopened: '#00796b', closed: '#c62828', renamed: '#6d6d6d' },
  dark: { moved: '#6cb4ee', renumbered: '#a5b0e8', opened: '#7cc47f', reopened: '#4db6ac', closed: '#ef7a7a', renamed: '#b0b0b0' },
}

const kindParam = codesParam(KINDS, KIND_CODES)

function StationLink({ st }: { st: Pick<StationRef, 'id' | 'name'> }) {
  return (
    <>
      <Link to={`/s/${encodeURIComponent(st.id)}`}>{st.name}</Link>
      {' '}<span className={css.id}>{st.id}</span>
    </>
  )
}

function What({ e }: { e: ChangeEvent }) {
  if ((e.kind === 'moved' || e.kind === 'renumbered') && e.from?.id) {
    return <><StationLink st={{ id: e.from.id, name: e.from.name }} /> <span className={css.arrow}>→</span> <StationLink st={e} /></>
  }
  if (e.kind === 'renamed' && e.from) {
    return <><span className={css.oldName}>{e.from.name}</span> <span className={css.arrow}>→</span> <StationLink st={e} /></>
  }
  if (e.kind === 'reopened' && e.closed) {
    return <><StationLink st={e} /> <span className={css.dim}>(closed {dayLabel(e.closed)})</span></>
  }
  return <StationLink st={e} />
}

const showDocks = (e: ChangeEvent) => e.docks !== null && e.kind !== 'closed' && e.kind !== 'renamed'

/** Matches the stylesheet's breakpoint, below which the map stacks above the list. */
const STACKED = '(max-width: 900px)'

/** Wheel zoom: always on in the side-by-side layout, where the map is its own sticky pane; in the stacked layout,
 *  where it sits in the page's scroll, only once it's clicked (focused), so scrolling past it doesn't zoom it. */
function WheelZoom() {
  const map = useMap()
  useEffect(() => {
    const stacked = matchMedia(STACKED)
    const sync = () => stacked.matches ? map.scrollWheelZoom.disable() : map.scrollWheelZoom.enable()
    const enable = () => map.scrollWheelZoom.enable()
    sync()
    stacked.addEventListener('change', sync)
    map.on('focus', enable)
    map.on('blur', sync)
    return () => {
      stacked.removeEventListener('change', sync)
      map.off('focus', enable)
      map.off('blur', sync)
    }
  }, [map])
  return null
}

function FitBounds({ pts }: { pts: [number, number][] }) {
  const map = useMap()
  useEffect(() => {
    if (pts.length === 1) map.setView(pts[0], 16)
    else if (pts.length > 1) map.fitBounds(pts, { padding: [24, 24], maxZoom: 16 })
  }, [map, pts])
  return null
}

function ChangesMap({ events, hover, onHover }: { events: ChangeEvent[], hover: string | null, onHover: (key: string | null) => void }) {
  const { actualTheme } = useTheme()
  const tiles = TILE_STYLES[resolveTileStyle(undefined, actualTheme)]
  const colors = KIND_COLORS[actualTheme]
  const pts = useMemo(() => events.flatMap((e): [number, number][] => (
    e.from?.lat !== undefined && e.from.lng !== undefined ? [[e.lat, e.lng], [e.from.lat, e.from.lng]] : [[e.lat, e.lng]]
  )), [events])
  const hovered = events.find(e => eventKey(e) === hover)
  const reveal = (e: ChangeEvent) => {
    onHover(eventKey(e))
    document.getElementById(`ev-${eventKey(e)}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }
  return (
    <MapContainer className={css.map} center={[40.73, -73.97]} zoom={12} scrollWheelZoom={false}>
      <WheelZoom />
      <TileLayer key={tiles.url} url={tiles.url} attribution={tiles.attribution} />
      <FitBounds pts={pts} />
      {events.map(e => {
        const k = eventKey(e)
        const color = colors[e.kind]
        const from = e.from?.lat !== undefined && e.from.lng !== undefined ? [e.from.lat, e.from.lng] as [number, number] : null
        return (
          <Fragment key={k}>
            {from && <Polyline positions={[from, [e.lat, e.lng]]} pathOptions={{ color, weight: 2, opacity: 0.8 }} />}
            {from && <CircleMarker center={from} radius={3} pathOptions={{ color, weight: 1.5, fillOpacity: 0, dashArray: '2 2' }} />}
            <CircleMarker
              center={[e.lat, e.lng]}
              radius={5}
              pathOptions={{ color, weight: 1.5, fillColor: color, fillOpacity: 0.6 }}
              eventHandlers={{ mouseover: () => onHover(k), mouseout: () => onHover(null), click: () => reveal(e) }}
            >
              <LTooltip>{KIND_LABEL[e.kind]} {dayLabel(e.date)} · {e.name}</LTooltip>
            </CircleMarker>
          </Fragment>
        )
      })}
      {hovered && (
        <CircleMarker
          key={`hover-${hover}`}
          center={[hovered.lat, hovered.lng]}
          radius={11}
          interactive={false}
          pathOptions={{ color: colors[hovered.kind], weight: 3, fillOpacity: 0 }}
        />
      )}
    </MapContainer>
  )
}

export default function StationChanges() {
  const { data, isError, error } = useStationChanges()
  const { actualTheme } = useTheme()
  const { hash } = useLocation()
  const [kinds, setKinds] = useUrlState('k', kindParam)
  const [hover, setHover] = useState<string | null>(null)
  const all = useMemo(() => data?.events ?? [], [data])
  const counts = useMemo(() => kindCounts(all), [all])
  const shown = useMemo(() => all.filter(e => kinds.includes(e.kind)), [all, kinds])
  const months = useMemo(() => groupByMonth(shown), [shown])
  const filtered = kinds.length < KINDS.length

  // The Slack notice links a month (`#2026-12`); its section exists only once the data has loaded.
  useEffect(() => {
    if (data && hash) document.getElementById(hash.slice(1))?.scrollIntoView({ block: 'start' })
  }, [data, hash])

  // Solo a kind from the full set; otherwise toggle it (an empty set means all again).
  const pick = (k: Kind) => {
    if (!filtered) return setKinds([k])
    const next = kinds.includes(k) ? kinds.filter(x => x !== k) : KINDS.filter(x => x === k || kinds.includes(x))
    setKinds(next.length ? next : [...KINDS])
  }

  return (
    <div className={css.page}>
      <header className={css.head}>
        <h1>Station changes</h1>
        <p className={css.lede}>
          Citi Bike stations that opened, closed, moved or were renamed, from daily snapshots of the system's station
          feed{data && <> since {longDate(data.first)}, through {longDate(data.through)}</>}. Updated monthly.
        </p>
      </header>
      {isError && <p className={css.error}>Couldn't load <code>station-changes.json</code>: {String(error)}</p>}
      <div className={css.chips} role="group" aria-label="Kinds of change">
        {KINDS.map(k => (
          <button
            key={k}
            type="button"
            className={`${css.chip} ${kinds.includes(k) ? '' : css.chipOff}`}
            style={{ '--kind': KIND_COLORS[actualTheme][k] } as CSSProperties}
            aria-pressed={kinds.includes(k)}
            onClick={() => pick(k)}
          >
            {KIND_LABEL[k]} <span className={css.count}>{counts[k]}</span>
          </button>
        ))}
        {filtered && <button type="button" className={css.reset} onClick={() => setKinds([...KINDS])}>Show all</button>}
      </div>
      <div className={css.body}>
        <main className={css.list}>
          {!data && !isError && <p className={css.dim}>Loading…</p>}
          {data && !shown.length && <p className={css.dim}>No changes of these kinds.</p>}
          {months.map(g => (
            <section key={g.id} id={g.id} className={css.month} aria-labelledby={`h-${g.id}`}>
              <h2 id={`h-${g.id}`}>{g.label} <span className={css.count}>{g.events.length}</span></h2>
              <ol className={css.events}>
                {g.events.map(e => {
                  const k = eventKey(e)
                  return (
                    <li
                      key={k}
                      id={`ev-${k}`}
                      className={`${css.event} ${hover === k ? css.hovered : ''}`}
                      style={{ '--kind': KIND_COLORS[actualTheme][e.kind] } as CSSProperties}
                      onMouseEnter={() => setHover(k)}
                      onMouseLeave={() => setHover(null)}
                    >
                      <span className={css.date}>{dayLabel(e.date)}</span>
                      <span className={css.badge}>{KIND_LABEL[e.kind]}{e.m !== undefined && <> · {e.m} m</>}</span>
                      <span className={css.what}><What e={e} /></span>
                      <span className={css.docks}>{showDocks(e) && `${e.docks} docks`}</span>
                    </li>
                  )
                })}
              </ol>
            </section>
          ))}
          {data && (
            <dl className={css.notes}>
              <dt>Moved</dt>
              <dd>A station closed and another opened within 250 m and a week of each other: most likely the same station relocated under a new ID.</dd>
              <dt>Renumbered</dt>
              <dd>The feed kept the station's ID but gave it a new short name.</dd>
              <dt>Closed</dt>
              <dd>Gone from the feed for two days or more. A station that comes back is listed as reopened.</dd>
              <dt>Data</dt>
              <dd><a href="/assets/station-changes.json">station-changes.json</a></dd>
            </dl>
          )}
        </main>
        <aside className={css.mapPane} aria-label="Map of the listed changes">
          {data && <ChangesMap events={shown} hover={hover} onHover={setHover} />}
        </aside>
      </div>
      <Footer showHome />
    </div>
  )
}
