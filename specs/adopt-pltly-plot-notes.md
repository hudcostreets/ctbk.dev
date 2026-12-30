# Adopt pltly's plot notes for inactive stations

**From the pltly session (2026-12-24).** pltly dist `fe195b2` (source `bd6457f`) has the plot notes from crashes' audit (pltly's [`specs/done/plot-notes.md`][spec]). Its `period: 'month'` places day-precision dates the way `inactive.ts`' `dayX` does: each month's slot runs from midpoint to midpoint, and days fall in proportion. Demo: pltly's `demo/notes.html?case=days` (ctbk-style, both backends).

## Replace

| ctbk | pltly |
|---|---|
| `ymrgtb-layout.ts`' bands and ⓘ markers (`inactiveShapes`, `inactiveNotes`) | `noteLayers(notes, { period: 'month', hovertext, dark })` → `{ shapes, annotations }`, or `withNotes(layout, notes, …)`. `notes`: one per `InactiveSpan`, `{ id, title: 'Station inactive', x0: from, x1: to }` (day strings when `exact`, else `YYYY-MM` months). `hovertext: n => …` keeps ctbk's own wording |
| `ymrgtb-traces.ts`' `inactive-note` trace | `noteHoverTrace(notes, monthDates, { text: ns => …, name: 'inactive' })`; spread `uid: 'inactive-note'` onto it if anything keys on it |
| `dayX` (for the bands) | `period: 'month'` |

## Keep

`inactiveSpans` (the gap inference), `spanLabel` / `spanDays` (for the texts), `activeFractions` and `activeRollingAvg`.

## Optional

`useNotes` and `<PlotNotes>` add a list of the station's inactive spans below the chart, which opens on hovering a marker or a covered month. ctbk has no list today.

## Check

*(Updated 2026-12-28.)* ctbk's `main` renders on the SVG backend and pins pltly `37108ca`, which already has the notes. Its `ymrgtb-layout.ts:85-106` still draws its own bands and markers. Bumping to the latest dist is optional, and safe: `pds gh pltly -r bdb07775503f92609639f4a5fd98d02a55bcec48` (dist `bdb0777`, source `c7fa05f`). On `wt/alerts-cas` (`main` + 1), pltly's `pnpm check-consumer` gives 0 new type errors with `tsconfig.json` (`src`, `server`, scripts) and `tsconfig.worker.json`, and 0 new unit-test failures.

Then, on a station with a closure (exact days) and one with an inferred gap (whole months), check:
- the bands' edges are where `dayX` put them;
- the marker's hover text;
- the unified hover box's line on the empty months;
- the export (`PlotDownload`) and the worker's chart card, which draw the same layout.

[spec]: https://github.com/runsascoded/pltly/blob/main/specs/done/plot-notes.md
