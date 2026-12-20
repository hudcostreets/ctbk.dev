/**
 * Homepage: system-wide rides chart, powered by `/api/rides`
 * (pyrmts-geo, engine-built `s:`-keyed — `specs/rides-v5.md`) — one
 * parallel call per selected region, each passing that region's cell
 * covering as `cells=`. Output rows carry their region tag so
 * `buildTraces` filters/stacks naturally. (rides-v3/v2/v1 predecessors
 * retired; h3 v1/v2 GC'd 2026-08-15, S2 v3 excised 2026-09-13.)
 *
 * `?api=prod` (default) routes against the prod worker, `?api=dev` the
 * dev worker. `?screenshot` hides controls for OG/screenshot
 * harness use (see `www/scrns.config.json`).
 */
import { useUrlState, boolParam, numberArrayParam } from 'use-prms'
import { useSectionSpy } from 'use-prms/sections'
import { embedViewParam } from '../query/embedMap'
import { selParam } from '../lib/mapSelection'
import { PlotRelayoutEvent } from 'plotly.js'
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Plot } from 'pltly/react'
import { Link, useLocation, useNavigationType } from 'react-router-dom'
import css from "../index.module.css"
import controlCss from "../controls.module.css"
import { Checkbox } from "../components/Checkbox"
import { Checklist } from "../components/Checklist"
import { Footer } from "../components/Footer"
import { Tip } from "../components/Tip"
import { PlotDownload } from "../components/PlotDownload"
import { useCaptureMode } from "../components/OgCapture"
import MonthRangePicker from "../components/MonthRangePicker"
import { Radios } from "../components/Radios"
import { useIsInView } from "../hooks/useIsInView"
import { useTheme } from "../contexts/ThemeContext"
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts"
import { DateRange2Dates, dateRangeParam, parseDuration, isDurationBased, isExplicitRange, formatDuration } from "../date-range"
import {
  Gender,
  GenderQueryStrings,
  Genders,
  codesParam,
  Regions,
  RegionQueryStrings,
  RideableType,
  RideableTypeChars,
  RideableTypes,
  codeParam,
  StackBy,
  toYM,
  UserTypeDisplayNames,
  UserTypeQueryStrings,
  UserTypes,
  YAxis,
  YAxisQueryStrings,
  yAxisLabelDict,
} from '../data'
import { buildTraces, monthToDate } from '../chart/ymrgtb-traces'
import { buildLayout } from '../chart/ymrgtb-layout'
import { chartSubtitle } from '../chart/subtitle'
import { useRidesV1, type Pyramid, type ApiTarget } from '../query/ridesV1'
import SmgPanel from '../components/SmgPanel'
import { BrushProvider } from '../components/smgBrush'
import { RangeWidthControl, type DurationPreset } from '../components/RangeWidthControl'
import { SMG_GENESIS_S, SMG_POLLER_V2_S, SYSTEM_BBOX } from '../query/smg'
import { rangeToUnixSeconds, roundDuration, timeRangeParam } from '../time-range'

const { floor, max } = Math
const DAY_MS = 24 * 60 * 60 * 1000
const SMG_RANGE_PRESETS: readonly DurationPreset[] = [
  { label: '1d', ms: DAY_MS },
  { label: '7d', ms: 7 * DAY_MS },
  { label: '1mo', ms: 30 * DAY_MS },
  { label: '3mo', ms: 90 * DAY_MS },
  { label: 'All', ms: 2 * 365 * DAY_MS },
]
const SMG_SYSTEM_SEL = { kind: 'bbox', bbox: SYSTEM_BBOX } as const
// Default system station-states window: poller-v2 epoch → now (so it grows
// over time instead of a rolling 30d). Latest-anchored, so the duration is
// baked once at load; the clamp floor stays `SMG_GENESIS_S`, so panning left
// / the "All" preset still reach pre-v2 (measurement-limited) data.
const SMG_DEFAULT_DURATION_MS = Date.now() - SMG_POLLER_V2_S * 1000


export const RideableTypesExample = "/?y=m&s=b&rt=ce&d=2002-"

const StationMapEmbed = lazy(() => import("../components/StationMapEmbed"))

/** Mounts `children` once they near the viewport, so a below-the-fold panel
 *  loads (and fetches) only on approach. A capture (`__og`, `?screenshot`)
 *  mounts only what's inside its frame, so off-frame queries don't hold up
 *  `ogReady`; while `capturing` (the capture's target section), the
 *  placeholder reports not-ready until the real content replaces it. */
function WhenInView({ section, margin, placeholder, children }: { section: string; margin: string; placeholder: string; children: ReactNode }) {
  const capture = useCaptureMode()
  const location = useLocation()
  const capturing = new URLSearchParams(location.search).get('section') === section
  const [ref, isInView] = useIsInView<HTMLDivElement>(capture ? '0px' : margin)
  const empty = <div className={placeholder} data-og-page-ready={capturing ? false : undefined} />
  return <div ref={ref}>{isInView ? <Suspense fallback={empty}>{children}</Suspense> : empty}</div>
}

function LazyStationMap() {
  const [selection, setSelection] = useUrlState('mapSel', selParam, { push: true })
  const [view, setView] = useUrlState('mapLl', embedViewParam)
  const fullScreen = (href: string) => <Link to={href}>Full screen version →</Link>
  // Small lead margin: the GL map's chunks (deck.gl + MapLibre, ~0.5 MB gz)
  // should load only once the map is about to scroll into view, not with the
  // above-the-fold content (the map starts ~850px down on desktop and phone).
  return (
    <WhenInView section="map" margin="100px" placeholder={css.map}>
      <StationMapEmbed mapClassName={css.map} captionTrailing={fullScreen} selection={selection} onSelectionChange={setSelection} view={view} onViewChange={setView} />
    </WhenInView>
  )
}

function dateToMonth(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

// `Docking` is per-station-only, irrelevant on the system page.
type StackByV2 = Exclude<StackBy, 'Docking'>
const StackByV2QueryStrings: [StackByV2, string][] = [
  ['None', 'n'],
  ['Region', 'r'],
  ['Gender', 'g'],
  ['User Type', 'u'],
  ['Rideable Type', 'b'],
]

export default function Home() {
  const location = useLocation()
  const navType = useNavigationType()
  const { actualTheme, toggleTheme } = useTheme()

  const [yAxis, setYAxis] = useUrlState('y', codeParam<YAxis>('Rides', YAxisQueryStrings))
  const [stackBy, setStackBy] = useUrlState('s', codeParam<StackByV2>('None', StackByV2QueryStrings))
  const [stackRelative, setStackRelative] = useUrlState('pct', boolParam)
  const [regions, setRegions] = useUrlState('r', codesParam(Regions, RegionQueryStrings))
  const [pyramid] = useUrlState<Pyramid>('pyramid', codeParam<Pyramid>('rides', [['rides', 'rides']]))
  const [api, setApi] = useUrlState<ApiTarget>('api', codeParam<ApiTarget>('prod', [['prod', 'prod'], ['dev', 'dev']]))
  const [userTypes, setUserTypes] = useUrlState('u', codesParam(UserTypes, UserTypeQueryStrings))
  const [genders, setGenders] = useUrlState('g', codesParam(Genders, GenderQueryStrings))
  const [rideableTypes, setRideableTypes] = useUrlState('rt', codesParam(RideableTypes, RideableTypeChars))
  const [dateRange, setDateRange] = useUrlState('d', dateRangeParam())
  const [rollingAvgs, setRollingAvgs] = useUrlState('avg', numberArrayParam([12]))
  const [controlsClosed, setControlsClosed] = useUrlState('cc', boolParam)
  const controlsOpen = !controlsClosed
  const setControlsOpen = (open: boolean) => setControlsClosed(!open)
  const [screenshotMode] = useUrlState('screenshot', boolParam)  // Hides gear/controls for screenshots
  const capture = useCaptureMode()
  const [showLegend, setShowLegend] = useState<boolean | null>(null)
  const showLegendValue = showLegend === null ? (stackBy !== 'None' || rollingAvgs.length > 0) : showLegend
  const [windowWidth, setWindowWidth] = useState(() => typeof window !== 'undefined' ? window.innerWidth : 800)
  const [snapCounter, setSnapCounter] = useState(0)

  // System-wide station-state chart (`smg-v1`; `specs/avail-smg-pyramid.md`
  // §5 "L"): own window param `ar` (Latest-anchored, default = since poller
  // v2, see `SMG_DEFAULT_DURATION_MS`). "Now" is 15-min quantized so the TSQ
  // key and the worker's edge-cache key stay stable across renders; the
  // pyramid's tip is a day old anyway.
  const [smgRange, setSmgRange] = useUrlState('ar', timeRangeParam(SMG_DEFAULT_DURATION_MS))
  const smgNowS = floor(Date.now() / 900_000) * 900
  const [smgFromS, smgToS] = useMemo(() => {
    const [f, t] = smgRange.timestamp === null
      ? [smgNowS - floor(smgRange.duration / 1000), smgNowS]
      : rangeToUnixSeconds(smgRange)
    return [max(SMG_GENESIS_S, f), t]
  }, [smgRange, smgNowS])
  const onSmgPan = useCallback((minS: number, maxS: number) => {
    const duration = roundDuration((maxS - minS) * 1000)
    const timestamp = maxS >= floor(Date.now() / 1000) - 600 ? null : new Date(Math.ceil(maxS) * 1000)
    setSmgRange({ timestamp, duration })
  }, [setSmgRange])

  // Keyboard shortcuts (use-kbd) — registers Date Range / Stack By /
  // Y-Axis / Toggle / Other action groups. The `?` shortcut to open
  // the ShortcutsModal works without this, but the actions themselves
  // (e.g. press `1` for "1 year" date range) need the registration.
  // Dropped in the HomeV2 → Home cutover (`a1c21c8f`), restored as part
  // of #126.
  useKeyboardShortcuts({
    dateRange,
    setDateRange,
    // Home uses a narrowed StackByV2 (no 'Docking'); the hook signature
    // takes the broader StackBy. Safe cast — all hook bindings call
    // setStackBy with values in StackByV2.
    setStackBy: setStackBy as (s: import('../data').StackBy) => void,
    setYAxis,
    setRollingAvgs,
    rollingAvgs,
    setStackRelative,
    stackRelative,
    setShowLegend,
    showLegendValue,
    setControlsOpen,
    controlsOpen,
    toggleTheme,
    setRegions,
    regions,
    setUserTypes,
    userTypes,
    setGenders,
    genders,
    setRideableTypes,
    rideableTypes,
  })

  useEffect(() => {
    const handleResize = () => setWindowWidth(window.innerWidth)
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  // Always fetch per-region — region picker / region stack-by need the
  // tagged rows. When the user has all 3 regions checked + isn't stacking
  // by region, the chart still looks identical to a single system-wide
  // query (rows get summed). 3 parallel queries → TSQ caches them
  // independently, so toggling regions off doesn't re-fetch.
  const { data, isLoading, error } = useRidesV1({ regions: Regions, pyramid, api })
  useSectionSpy({
    sections: ['plot', 'map', 'states', 'pipeline'],
    mode: { kind: 'param', key: 'section' },
    nav: { location, navType },
    deps: [data],
  })

  const { start, end } = useMemo(() => {
    if (!data || data.length === 0) return { start: '', end: '' }
    const maxDate = data.reduce((max, r) => {
      const d = new Date(r.Year, r.Month - 1)
      return d > max ? d : max
    }, new Date(0))
    const lastPlusOne = new Date(maxDate)
    lastPlusOne.setMonth(lastPlusOne.getMonth() + 1)
    const { start: startD, end: endD } = DateRange2Dates(dateRange, lastPlusOne)
    return { start: toYM(startD), end: toYM(endD) }
  }, [data, dateRange])

  const stackPercents = stackRelative && stackBy !== 'None'
  const { title } = yAxisLabelDict[yAxis]
  const plotRef = useRef<HTMLDivElement>(null)
  const subtitle = useMemo(
    () => chartSubtitle({ regions, rideableTypes, userTypes, genders, stackBy, stackPercents }),
    [regions, rideableTypes, userTypes, genders, stackBy, stackPercents],
  )

  const isDark = actualTheme === 'dark'
  const rollingAvgColor = isDark ? '#e0e0e0' : 'black'
  const lineOutlineColor = isDark ? 'rgba(255,255,255,0.6)' : 'rgba(0,0,0,0.15)'
  const lineDarkenFactor = isDark ? 0.6 : 0.75

  const { traces, months, allMonths } = useMemo(() => buildTraces(data ?? null, {
    yAxis, stackBy: stackBy as StackBy, stackPercents,
    regions, userTypes, genders, rideableTypes,
    start, end, rollingAvgs,
    isDark, rollingAvgColor, lineOutlineColor, lineDarkenFactor,
  }), [data, yAxis, stackBy, stackPercents, regions, userTypes, genders, rideableTypes, start, end, rollingAvgs, isDark, rollingAvgColor, lineOutlineColor, lineDarkenFactor])

  const dataBounds = useMemo(() => {
    if (allMonths.length === 0) return null
    return {
      start: monthToDate(allMonths[0]),
      end: monthToDate(allMonths[allMonths.length - 1]),
    }
  }, [allMonths])

  const handleRelayout = useCallback((event: PlotRelayoutEvent) => {
    const x0 = event['xaxis.range[0]']
    const x1 = event['xaxis.range[1]']
    if (x0 === undefined || x1 === undefined || !dataBounds) return
    if (dateRange === "All") {
      setSnapCounter(c => c + 1)
      return
    }
    const newEnd = new Date(x1 as unknown as string)
    let durationMonths: number
    let durationStr: string
    if (isDurationBased(dateRange)) {
      durationStr = dateRange.duration
      durationMonths = parseDuration(durationStr)
    } else if (isExplicitRange(dateRange)) {
      const explicitEnd = dateRange.end || dataBounds.end
      durationMonths = (explicitEnd.getFullYear() - dateRange.start.getFullYear()) * 12 +
        (explicitEnd.getMonth() - dateRange.start.getMonth())
      durationStr = formatDuration(durationMonths)
    } else {
      return
    }
    const minEnd = new Date(dataBounds.start)
    minEnd.setMonth(minEnd.getMonth() + durationMonths)
    let clampedEnd = newEnd
    let snapped = false
    if (clampedEnd < minEnd) { clampedEnd = minEnd; snapped = true }
    if (clampedEnd > dataBounds.end) { clampedEnd = dataBounds.end; snapped = true }
    const fullDurationMonths = (dataBounds.end.getFullYear() - dataBounds.start.getFullYear()) * 12 +
      (dataBounds.end.getMonth() - dataBounds.start.getMonth())
    if (durationMonths >= fullDurationMonths) {
      setDateRange("All")
      return
    }
    const endMonth = dateToMonth(clampedEnd)
    const endDate = monthToDate(endMonth)
    endDate.setMonth(endDate.getMonth() + 1)
    if (snapped) setSnapCounter(c => c + 1)
    setDateRange({ duration: durationStr, end: endDate })
  }, [dataBounds, dateRange, setDateRange])

  if (isLoading) {
    return <div className={css.container} data-og-page-ready="false"><main className={css.main}><h1 className={css.title}>Loading…</h1></main></div>
  }
  if (error) {
    return <div className={css.container} data-og-page-ready="false"><main className={css.main}><h1 className={css.title}>Error: {error.message}</h1></main></div>
  }

  const gridcolor = isDark ? '#505050' : '#ccc'
  const tickcolor = isDark ? '#e0e0e0' : '#333'

  const uiRevision = (() => {
    const suffix = `${snapCounter}-${stackPercents}-${yAxis}`
    if (dateRange === "All") return `All-${suffix}`
    if (isDurationBased(dateRange)) return `dur-${dateRange.duration}-${dateRange.end?.getTime() ?? "present"}-${suffix}`
    return `exp-${dateRange.start.getTime()}-${dateRange.end?.getTime() ?? "present"}-${suffix}`
  })()
  const yAxisRevision = [
    yAxis,  // Rides ↔ Minutes changes y-value OoM; mirror Home.tsx fix.
    [...regions].sort().join(','),
    stackBy,
    [...userTypes].sort().join(','),
    [...genders].sort().join(','),
    [...rideableTypes].sort().join(','),
    rollingAvgs.join(','),
  ].join('|')

  const layout = buildLayout({
    months, plotWidth: windowWidth, stackPercents, showLegend: showLegendValue,
    tickcolor, gridcolor, isDark, uiRevision, yAxisRevision,
  })

  const durationButtons = ["1y", "2y", "3y", "4y", "5y"] as const
  const currentDuration = dateRange === "All" ? null
    : isDurationBased(dateRange) ? dateRange.duration : null
  const isDurationActive = (dur: string) => currentDuration === dur

  return (
    <div id="plot" className={capture ? `${css.container} ${css.capture}` : css.container} data-og-page-ready="true">
      <main className={css.main}>
        <div className={css.titleContainer}>
          <h1 className={css.title}>{title}</h1>
          {subtitle && <p className={css.subtitle}>{subtitle}</p>}
          <div className={css.titleActions}>
            <PlotDownload plotRef={plotRef} title={title} subtitle={subtitle} />
          </div>
          {api === 'dev' && (
            <Tip content="Data is coming from the dev API worker (`?api=dev`). Click to switch back to prod.">
              <button type="button" className={css.apiChip} onClick={() => setApi('prod')}>dev API ×</button>
            </Tip>
          )}
        </div>
        <div className={css.plot} ref={plotRef}>
          <Plot
            data={traces}
            layout={layout}
            style={{ height: '100%' }}
            config={{ displayModeBar: false, scrollZoom: false }}
            onRelayout={handleRelayout}
          />
        </div>

        {!screenshotMode && (
        <div className={css.row}>
          <div className={css.legendRow}>
          <details
            className={css.controls}
            open={controlsOpen}
            onToggle={(e) => setControlsOpen((e.target as HTMLDetailsElement).open)}
          >
            <summary><span className={css.settingsGear}>⚙</span>️</summary>

            <div className={`${css.dateControls} ${controlCss.control}`}>
              <label className={controlCss.controlHeader}>Dates</label>
              {durationButtons.map(dur => (
                <input
                  type="button" key={dur} value={dur}
                  className={`${css.dateRangeButton} ${isDurationActive(dur) ? css.activeButton : css.inactiveButton}`}
                  onClick={() => {
                    const currentEnd = dateRange === "All" ? undefined
                      : isDurationBased(dateRange) ? dateRange.end : dateRange.end
                    setDateRange({ duration: dur, end: currentEnd })
                  }}
                />
              ))}
              <input
                type="button" value="All"
                className={`${css.dateRangeButton} ${dateRange === "All" ? css.activeButton : css.inactiveButton}`}
                onClick={() => setDateRange("All")}
              />
              <MonthRangePicker
                start={isExplicitRange(dateRange) ? dateRange.start : undefined}
                end={dateRange === "All" ? undefined
                  : isExplicitRange(dateRange) || isDurationBased(dateRange) ? dateRange.end : undefined}
                minDate={dataBounds?.start}
                maxDate={dataBounds?.end}
                onChange={(newStart, newEnd) => {
                  if (newStart) setDateRange({ start: newStart, end: newEnd })
                  else if (newEnd) setDateRange({ start: dataBounds?.start ?? new Date(2013, 5, 1), end: newEnd })
                  else setDateRange("All")
                }}
              />
            </div>

            <Checklist
              label="Region"
              data={Regions.map(region => ({
                name: region, label: region, data: region,
                checked: regions.includes(region),
              }))}
              cb={setRegions}
            />

            <Radios
              label="Stack by"
              options={[
                { label: "None", data: "None" },
                { label: "Region", data: "Region" },
                { label: "User Type", data: "User Type" },
                { label: "Gender", data: "Gender" },
                { label: "Bike Type", data: "Rideable Type" },
              ]}
              cb={setStackBy as (v: StackBy) => void}
              choice={stackBy}
            />

            <div className={controlCss.control}>
              <Checkbox label="12mo avg" checked={rollingAvgs.includes(12)} cb={v => setRollingAvgs(v ? [12] : [])} />
              <Checkbox label="Legend" checked={showLegendValue} cb={setShowLegend} />
              <Checkbox label="Stack %" checked={stackRelative} cb={setStackRelative} />
            </div>

            <Radios
              label="Y Axis"
              options={[
                { label: "Rides", data: "Rides" },
                { label: "Minutes", data: "Ride minutes" },
              ]}
              cb={setYAxis}
              choice={yAxis}
            />

            <Checklist
              label="User Type"
              tooltip={<>
                <b>Member</b>: annual-membership riders. <b>Customer</b>: single rides, day passes and other non-members.
                {' '}Citi Bike's data has called these "Subscriber"/"Customer" and, since Feb 2021, "member"/"casual".
              </>}
              data={UserTypes.map(userType => ({
                name: userType, label: UserTypeDisplayNames[userType],
                data: userType, checked: userTypes.includes(userType),
              }))}
              cb={setUserTypes}
            />

            <Checklist
              label="Gender"
              tooltip={<>
                Citi Bike stopped publishing rider gender with the February 2021 data, so every ride since is <b>Unknown</b>.
                {' '}Before that, Unknown was about 40% of Customer rides and 2–3% of Member rides.
                {' '}Lyft later re-published Jan 2020 – Jan 2021 without gender; ctbk.dev kept the original values
                {' '}(<Link to="/pipeline?section=legacy-data">details</Link>).
              </>}
              data={[
                { name: 'Men', label: 'Men', data: 'Men' as Gender, checked: genders.includes('Men') },
                { name: 'Women', label: 'Women', data: 'Women' as Gender, checked: genders.includes('Women') },
                { name: 'Unknown', label: 'Unknown', data: 'Unknown' as Gender, checked: genders.includes('Unknown') },
              ]}
              cb={setGenders}
            />

            <Checklist
              label="Bike Type"
              data={[
                { name: 'Classic', label: 'Classic', data: 'Classic' as RideableType, checked: rideableTypes.includes('Classic') },
                { name: 'Electric', label: 'Electric', data: 'Electric' as RideableType, checked: rideableTypes.includes('Electric') },
                { name: 'Unknown', label: 'Unknown', data: 'Unknown' as RideableType, checked: rideableTypes.includes('Unknown') },
              ]}
              cb={setRideableTypes}
            />
          </details>
          <div className={css.legendActions}>
          <Tip
            interactive
            placement="bottom"
            content={
              <div className={css.examplesTip}>
                <ul>
                  <li><Link to="/?r=jh">JC + Hoboken</Link> (<Link to="/?r=jh&s=r">stacked</Link>)</li>
                  <li><Link to="/?y=m&s=g&pct=&g=mf&d=1406-2102">Ride minute %'s, Men vs. Women</Link>, Jun '14 – Jan '21</li>
                  <li><Link to="/?s=u&pct=">Member vs. customer %'s</Link></li>
                  <li><Link to={RideableTypesExample}>Classic / E-bike ride minutes</Link> (<Link to={`${RideableTypesExample}&pct`}>stacked</Link>)</li>
                  <li><Link to="/s/8-ave-w-33-st">8 Ave &amp; W 33 St — live availability + trip history</Link> (per-station page)</li>
                  <li><Link to="/">Default view (system-wide rides over time)</Link></li>
                </ul>
              </div>
            }
          >
            <span className={css.examplesTrigger}>Examples ▾</span>
          </Tip>
          </div>
          </div>
        </div>
        )}

        <hr />

        <div className={css.row}>
          <h3 id="map">Map: Stations + Common Destinations</h3>
          <LazyStationMap />

          <hr />

          <h3 id="states">Station states</h3>
          <p>Every station-minute since April 2026, classified from the live GBFS feed: OK, no e-bikes, full, empty, offline, or unmeasured (drag to pan; click a legend entry to solo it). Rebuilt daily from the <Link to="/health/feed">feed archive</Link>.</p>
          <WhenInView section="states" margin="600px" placeholder={css.statesPlaceholder}>
            <BrushProvider>
              <SmgPanel
                sel={SMG_SYSTEM_SEL}
                fromS={smgFromS}
                toS={smgToS}
                onPan={onSmgPan}
                clampMinS={SMG_GENESIS_S}
                clampMaxS={smgNowS}
                height={300}
                toolbar={<RangeWidthControl value={smgRange} onChange={setSmgRange} presets={SMG_RANGE_PRESETS} />}
              />
            </BrushProvider>
          </WhenInView>

          <hr />

          <h3 id="pipeline">Data Pipeline</h3>
          <p>See the <Link to="/pipeline">pipeline documentation</Link> for details on data processing stages, sources, and <Link to="/pipeline#legacy-data">data-quality issues</Link> (e.g. gender data removed since 2021-02).</p>
          <p>Rides refresh when <a href="https://www.citibikenyc.com/system-data" target="_blank" rel="noopener noreferrer">new data is published by Citi Bike</a> (typically the 1st or 2nd week of each month, covering the previous month). <a href="https://github.com/hudcostreets/ctbk.dev" target="_blank" rel="noopener noreferrer">The GitHub repo</a> has more info and <a href="https://github.com/hudcostreets/ctbk.dev/issues" target="_blank" rel="noopener noreferrer">planned enhancements</a>; data updates run <a href="https://github.com/hudcostreets/ctbk.dev/actions" target="_blank" rel="noopener noreferrer">via GitHub Actions</a>.</p>

          <Footer />
        </div>
      </main>
    </div>
  )
}
