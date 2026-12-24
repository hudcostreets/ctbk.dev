# ctbk on pltly's SVG renderer, then without plotly.js

Move every ctbk chart from plotly to pltly's SVG backend (`<Plot backend={SvgBackend}>`), then remove plotly.js. crashes made the same move ([hudcostreets/nj-crashes] branch `svg`), and path has a spec for it.

## Status

Done (2026-12-23). Every chart renders on SVG (ctbk `3db93382`), and plotly.js is uninstalled. The sections below record each step.

As of pltly dist `05a70c4` (source `9e95485`), every ctbk chart should validate against pltly's SVG schema in strict mode. On 12-22 / 12-23 pltly read each chart's traces, layout and props; what would have thrown, and where it's fixed:

| Chart | Would have thrown on | Fixed in pltly |
|---|---|---|
| `SmgByHour` | `yaxis.ticksuffix: '%'`; `textfont.shadow` (labels over hatched bars) | `82c34c3` |
| `YmrgtbChart` (Home, station page) | inactive-span notes' per-annotation `hoverlabel` | `82c34c3` |
| `PlotDownload` | `Plotly.toImage` on the plot's graph div; the export title's `<span style="font-size; color">` | `296ca76`: `figureOf`, `toImage`, `<span style>` |

Behavior differences found on the way, also fixed:

- **Pans under per-axis `uirevision`** (`aae33c5`). `YmrgtbChart` sets `yaxis.uirevision` (`yAxisRevision`) apart from the layout's. plotly scopes it per axis, so a filter toggle leaves a panned x alone; SVG kept every axis's pan under one key and snapped x back. It's now per axis, as plotly does.
- **Annotation clicks and "unpin all" handlers** (`3701496`). `KEEP_PIN_SELECTOR` now includes annotations, for apps whose own document click handlers use it.

If strict mode throws on anything anyway, see [When something throws](#when-something-throws).

## What changes with the bump

ctbk is pinned to pltly's GitHub dist `6a6a7ca` (source `6c024e4`, `package.json:35`, since ctbk `0b13eb81`). The bump picks up 17 source commits (`6c024e4..9e95485`). `.pds.json` has both `gitlab: runsascoded/js/pltly` and `github: runsascoded/pltly`.

- **Fitted x ticks.** `<Plot>` now picks date-axis ticks to fit the plot's width, unrotated, where the app sets none (`fitTicks`, default on; both backends). An axis that sets any of `tickmode`, `tickvals`, `ticktext`, `dtick` or `nticks` keeps its own. `fitTicks={false}` on a `<Plot>` keeps plotly's own ticks. Where the app sets no `uirevision`, fitted ticks add `xaxis.uirevision`, so a pan re-fits them without resetting.
- Nothing else visible on the plotly backend. Do the bump on its own first and compare.

### Done: the bump (step 1)

ctbk is on dist `05a70c4`. The x tick labels of each chart, compared with prod at desktop (1200 px) and phone (Pixel 7) widths:

| x axis | Fitted? | Ticks before → after |
|---|---|---|
| Home's, and the station page's monthly chart (`ymrgtb-layout.ts:119`) | No: sets `dtick` (`M1` … `M12`) and `tickformat` | Unchanged, at both widths |
| `SmgByHour` | No: a category axis | Unchanged |
| `MergeReview` clusters (`:221`) | Yes | `2014 2016 2018 2020` → `'14 '15 … '20`, gridlines on each |
| `MergeReview` decisions (`:487`) | Yes | `Jul 2016 Jan 2017 …` → `Jul '16 Jan '17 Jul Jan '18 …` |
| `RollupTripsChart` (`:135`, keeps its `tickangle: -45`) | Yes | Not checked: `/s/<slug>?rollup` shows "Rollup error: HTTP 400" on prod too, so the chart never renders |
| `StationTripsChart` (`:118`) | — | Nothing imports it |

`tickangle: -45` stays where it is: Home's isn't fitted, and the rollup chart's can't be checked until its page works. e2e passes on the dev server (`flow-routes` only alone: its first test takes 22 s of its 30 s under 3 workers; it doesn't touch charts).

## Done: the SVG switch, export and e2e (steps 2–4)

- **Wrapper:** `src/chart/Plot.tsx` renders `pltly/react`'s `<Plot backend={SvgBackend}>`, `strict` on. The `plotBackend` flag (`?flag.plotBackend=plotly`, or the flags panel; `FlagsContext`) switches back to plotly.js, in place of the `?plotly` param suggested above. The five charts import it. `StationTripsChart` was deleted: nothing imported it.
- **`PlotDownload`:** `figureOf` + `pltly/svg/static`'s `toImage`. The plotly path stays for the flag. `exportLayout` takes and returns `pltly/svg`'s `Layout`.
- **Selectors:** the e2e specs and `scrns` (`package.json`, `Dockerfile.screenshots`: `-s '.pltly-svg-plot .pltly-bars rect'`) use the table below.
- **Bundle:** Home's initial JS went from 658.5 KB to 363.3 KB gzipped. The 352 KB plotly basic chunk no longer loads; the main chunk grew 57 KB, to 353 KB. CSS went from 41.0 KB to 31.6 KB. `bundle.spec.ts`'s budgets are now 450 KB JS and 40 KB CSS.

Checked against prod (plotly.js), at desktop (1200 px) and Pixel 7 widths:

| | Result |
|---|---|
| Tick and legend labels, every chart (Home ×3 views, station ×2, MergeReview) | Identical. Screenshots match closely, hatching and bar labels included |
| Strict mode | Nothing throws on 14 pages × 2 widths, including MergeReview's decisions chart and `?lm&screenshot` / `?dm&cc` |
| Pan, month snap | A 300 px drag on `?d=2201-2301`: same mid-drag range, same snapped `d=2208-1y` |
| Double-click | Leaves `d` alone on both |
| Unified hover | Same lines: `Nov '17`, `Men: 948,367 (75%)`, … |
| Legend pin (station chart) | Click "end": the other trace fades to 0.3; a click outside restores it |
| `SmgByHour` → `SmgGrid` hour band | Same band positions for 3a and 3p; cleared on leave |
| Image export | All 3 sizes × PNG/SVG. PNGs at 2× (2400×1260, 3200×1800, 2400×2400), titled, with the `<span style>` credit line |

Found on the way, on prod too (not from this change):

- **Home's legend is under the settings row.** The `<summary>` of the ⚙ `<details>` (`css.row`) spans the legend's line at desktop width, so a click on a legend label toggles the settings panel instead of pinning the series.
- **`map-embed` is flaky on both renderers.** It clicks stations at positions computed from a fixed center and zoom, and sometimes clicks before the map settles on them. It failed 3/12 runs on SVG, and 2/5 then 0/12 on plotly. The map's position doesn't move as the chart renders.
- A dev server that's already running when `pltly/react/svg` is first imported re-optimizes deps and throws "Invalid hook call" once. A fresh start (as in CI) doesn't.

## Done: removing plotly.js (steps 5 and 6)

- **Wrapper:** `chart/Plot.tsx` renders `pltly/react/svg`'s `SvgBackend` directly, typed by `SvgBackendProps`. The `plotBackend` flag, `PlotlyProvider`, and `PlotDownload`'s plotly branch are gone. ctbk imports nothing from `pltly/react` (whose types import plotly's), only `pltly/react/svg`, `pltly/svg` and `pltly/svg/static`.
- **Types:** `Layout` / `Trace` / `RelayoutUpdate` from `pltly/svg`, in place of plotly's `Layout` / `Data` / `PlotRelayoutEvent`. `server/home-card.ts` drops the casts that bridged them. The compiler then found what strict mode had let through:
  - `uid` on `ymrgtb-traces`' traces and `autosize` on five layouts. The SVG schema accepts both as `IGNORED` at runtime, but its types leave them out. Both were for plotly.js (`Plotly.react`'s trace matching; resizing), so they're removed.
  - Ranges typed `Date[]` / `number[]`, where the schema wants a two-element tuple.
- **Uninstalled:** `plotly.js` (the fork) and `@types/plotly.js`; the lockfile shrank by 1,731 lines. The type check passes without them. The build's only "plotly" is a CSS selector string in pltly's shared legend code.
- **Leftovers:** `smgStyle`'s `plotlyMarker` is now `barMarker`; plotly.js mentions in comments are gone; so is `index.module.css`'s unused `.plotly` class.
- **Budgets (step 6, in `3db93382`):** `bundle.spec.ts` allows 450 KB JS and 40 KB CSS, gzipped. Home now loads 357 KB of JS (the main chunk, 347 KB) and 32 KB of CSS. Before the switch it was 658.5 KB and 41.0 KB.

Found on the way:

- **Home's page collapsed while loading.** The rides query waits, disabled, on the region covers (`stations-regional.json`). Home rendered the page without data, then "Loading…" once the query started, which reset a reader's scroll to the top. On prod, Playwright saw the map's heading detach in 5 of 5 loads. Fixed in the commit after this one (`isPending`), with `e2e/home-loading.spec.ts`.
- **The section spy jumps to a section the reader has left.** `use-prms`' `writeParams` re-syncs the router with a synthetic `popstate`. If React commits it after the spy has written a newer section, the spy scrolls back to the old one (`use-prms`' `specs/section-spy-synthetic-pop.md`). Home's heavier re-render on SVG widened the window. `map-embed` now scrolls straight to the map's section, which avoids it, and its assertions allow 10 s: a click's selection takes about 1.5 s to reach the drawer on the production build.
- **pltly types vs runtime:** `TraceBase` leaves out `uid` and `meta`, and `Layout` leaves out `autosize`, though the runtime spec accepts them as `IGNORED`.
- **Export titles sat high.** A two-line title's first `<tspan dy="0em">` overrides the `<text dy="0.7em">` (on purpose: `MainTitle` mirrors plotly). So `exportLayout`'s `y: 0.97, yanchor: 'top'` put the first baseline at 3% of the height: on the 1200×630 card the title touched the top edge. It's now `y: 1` with `pad: { t: 36 }`, the same at every size.

## The SVG backend for ctbk's charts

- **Pan.** Home, the station page, rollups and MergeReview pan x (`dragmode: 'pan'`, y `fixedrange`). SVG pans the same way: same `onRelayout` keys (`'xaxis.range[0]'`, as date strings), sent once at the drag's end; double-click resets as plotly's `'reset+autosize'`. Home's month snapping (`Home.tsx:260`) works unchanged: its `onRelayout` changes the date range, so `uirevision` and the x range change, and the snapped range replaces the pan. `snapCounter` still forces the snap back when the range doesn't change (`dateRange === "All"`, or a clamp to the same month).
- **`config`**: `displayModeBar: false` and `scrollZoom: false` are accepted (SVG has neither a mode bar nor wheel zoom).
- **Hover**: `SmgByHour`'s `onHover` reads `e.points[0].pointIndex`, which SVG's hover event has. `externalActiveTrace` and the legend behave as on plotly.
- **Box zoom** (`dragmode: 'zoom'`, plotly's default when unset) works on SVG as of `ffa0e79`, but no ctbk chart uses it: the others pan, and `SmgByHour` fixes both axes, so a drag there does nothing on either backend.

## Image export (`PlotDownload`)

`PlotDownload.tsx:44-50` reads `gd.data` / `gd.layout` from `.js-plotly-plot` and calls `Plotly.toImage`. SVG has no graph div. `figureOf` gives the same figure (the traces and layout the plot last drew, at its on-screen size, plus its CSS theme colors), and `toImage` renders it:

```ts
import { figureOf } from 'pltly/svg'

async function download() {
  const figure = figureOf(plotRef.current)
  if (!figure) throw new Error('Plot not rendered yet')
  const { toImage } = await import('pltly/svg/static')  // keeps react-dom/server out of the main chunk
  const { width, height } = SIZES.find(s => s.id === size)!
  const layout = exportLayout(figure.layout, { title, subtitle, isDark: actualTheme === 'dark' })
  const url = await toImage({ ...figure, layout }, { format, width, height, scale: format === 'png' ? 2 : 1 })
  // …the <a download> as now
}
```

- `exportLayout` (`chart/exportImage.ts`) takes and returns `pltly/svg`'s `Layout`. Its title, with the `<span style="font-size: 15px; color: …">` credit line, renders as plotly's does.
- `usePlotlyLoader` goes away.
- As with plotly's `toImage`, PNGs draw text in the browser's installed fonts, not web fonts the page loaded.

## Steps

1. **Bump** to dist `05a70c4`: `pds gh pltly -r 05a70c4`. Check the fitted ticks (above), and keep or drop `tickangle: -45`.
2. **Flip the charts.** Seven `<Plot>`s in six files: `YmrgtbChart.tsx:75`, `StationTripsChart.tsx:141`, `SmgByHour.tsx:117`, `RollupTripsChart.tsx:158`, `MergeReview.tsx:260, 527`, `Home.tsx:323`. A small local wrapper (`<Plot backend={SvgBackend} …>`, `import { SvgBackend } from 'pltly/react/svg'`) makes this one change, and the removal later. A `?plotly` URL flag that switches it back makes side-by-side review easy while migrating; drop it with plotly. Leave `strict` on (the default).
3. **`PlotDownload`** via `figureOf` / `toImage` (above).
4. **Port the e2e tests and screenshots** to SVG's DOM (below).
5. **Remove plotly.js:**
   - `src/main.tsx:9, 160`: `PlotlyProvider` and the `plotly.js/basic` loader.
   - `package.json`: `plotly.js` (the fork, `:34`) and `@types/plotly.js` (`:56`).
   - Type imports from `plotly.js`: `Layout` in `chart/exportImage.ts:2` and `chart/ymrgtb-layout.ts:4`, `Data` in `chart/ymrgtb-traces.ts:8`, `PlotRelayoutEvent` in `chart/YmrgtbChart.tsx:8` and `pages/Home.tsx:17`, `PlotlyHTMLElement` in `PlotDownload.tsx:17`. Use `pltly/svg`'s `Layout`, `Trace` and `RelayoutUpdate`. These are what the SVG backend checks, so the compiler catches what strict mode would.
   - pltly imports: `Plot` and `usePlotlyLoader` come from `pltly/react`, which imports plotly's types. The wrapper can render `SvgBackend` directly (its props are `<Plot>`'s, typed by the SVG schema: `SvgBackendProps`), as crashes' `PlotWrapper` does.
   - Check: `pnpm build` has no plotly in its chunks, and the type check passes with plotly.js uninstalled.
6. **Budgets.** `e2e/bundle.spec.ts`'s 800 KB budget assumes plotly's basic chunk (about 360 KB gz). Without it, tighten the budget to match.

## e2e and screenshot selectors

`home-chart`, `bundle`, `month-range`, `map-embed`, `shortcuts`, `station-page` and `page-previews` find the chart through plotly's DOM, and so does the `scrns` script (`package.json:83`, `-s '.plotly svg rect'`).

| plotly | SVG |
|---|---|
| `.js-plotly-plot` (the plot's div) | `.pltly-svg-plot`, the plot's div |
| `.plotly` (waiting for a render) | `svg.pltly-svg` |
| `.legendtext` | `.pltly-legend-item text` |
| `.ytick text` | `g.pltly-yaxis .pltly-axis-labels text` |
| `.xtick text` | `g.pltly-xaxis .pltly-axis-labels text` |
| `_fullLayout.xaxis.range` | `g.pltly-xaxis`'s `data-range` (`"lo,hi"`) |
| `.legend .bg` | `.pltly-legend-bg` |
| `.nsewdrag` (hover / drag target) | `rect.pltly-plot-bg`, the plot area |

`home-chart`'s capture tests measure `.js-plotly-plot`'s box; `.pltly-svg-plot` is the same box. `bundle.spec.ts`'s comments about the deferred plotly chunk go with it.

## When something throws

Strict mode throws `UnsupportedFeatureError`, naming the attribute path (e.g. `layout.xaxis.type (value "log")`). Send the pltly session the chart, the error, and the file:line where the value is set. It comes back as a pltly fix and a dist SHA, as the gaps above did. Don't work around it in ctbk with `strict={false}`: that silently drops what SVG can't draw.

## Acceptance

- Every chart renders on SVG with `strict` on, and nothing throws.
- Legends, hover, pan (with month snapping), `SmgByHour`'s brush link, and image export (PNG and SVG, each size) work as on plotly. Compare each chart against prod at desktop width and on a phone.
- e2e passes on SVG's DOM, and `scrns` captures charts.
- plotly.js is uninstalled: the build has no plotly chunk, and the type check passes.

[hudcostreets/nj-crashes]: https://github.com/hudcostreets/nj-crashes
