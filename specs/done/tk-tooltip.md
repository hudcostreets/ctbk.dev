# Use `tk-tooltip` for `Tip`, `SpeedDialTip` and `/health`'s MUI tooltips

## Done (ctbk, 2026-12-27)

Pinned at dist `c34f433` (tk `7276563`), the commit every tk package in ctbk uses. Steps 1–7 as written, without `--tk-tip-z` (tk's 10000 default). Beyond them:
- **Examples' tip:** `maxWidth="36em"`, and its `<li>`s lost `white-space: nowrap`. At the old 26em cap, the "8 Ave & W 33 St …" line overflowed the box; it did under the old `.tip` too. It now fits on desktop and wraps on a phone.
- **`/health`'s three tips** keep `arrow`. The shard segments drop `enterDelay={150}` for the `TooltipGroup`'s delay. `HTip` is unchanged.

Checked: `pnpm tc`; 246 unit tests; `pnpm build`; the e2e suite (97 of 98 on the first run; the one failure was `home-chart`'s first test timing out against a cold dev server, and it passed on rerun); the build specs, with Home's initial JS at 370 KB against the 800 KB budget. In headless Chromium, light and dark at 1300×1000, every target in the acceptance list was hovered, its tip cropped, and checked to be topmost at its center: Examples (link navigates), User Type, Gender, the `SpeedDial`'s buttons, the shortcuts modal's footer tip (over the modal), the station states legend, `/health/feed`'s headers, `/health`'s drift stat, sparkline and a shard segment, `/merge-review`'s flag chip, and `/timelapse`'s bin control (over the bar). At Pixel 7 width, tapping opens Examples, User Type and Gender and holds them open (Chrome's compatibility mouse events after a tap), and the links in Examples' and Gender's tips work. No `pinnable` was needed. A first run said otherwise, but only because the check script sent a synthetic `page.mouse.move()` / `click()` in the touch context before tapping, which no phone sends. Not checked: `/files`' parquet cells (`TipRows`) and `/health/feed`'s lost-minutes cells. `cell` isn't used yet.

**Update from the tk session, 2026-12-27:** the pin below is now `f61e2c3`, the newest `dist`. Pin every tk package at that one commit. tk's `--tk-tip-z` now defaults to 10000, above use-kbd's modals, so drop `--tk-tip-z: 3000`: it would now put tips *under* the shortcuts modal. The default is already above timelapse's bar and `StationSearch`'s overlay.

From the tk session (`~/c/hccs/tk`), 2026-12-27. First of three: [`tk-multi-select.md`] and [`tk-toggle.md`] pass this spec's `Tip` in, so do this one first.

## Context

`tk-tooltip` ([README][readme]) is built from six sites' copies of the same Floating UI tooltip, ctbk's `www/src/components/Tip.tsx` among them: its `interactive` option is ctbk's. path has pinned it since 2026-12-22 (`~/c/hccs/path/specs/done/tk-tooltip.md`). What ctbk gains:

- **Options from the other copies**, for where they fit: `pinnable` (a click pins the tip open, which also works on phones), `cell` (the enclosing `<td>` is the target, so a column of tips has no gaps), `TooltipGroup` (once one tip is open, a neighbor opens at once), `arrow`, `mouseOnly`.
- **Long tips wrap at the room left in the viewport**, not only at 26em, so they stay on a phone's screen.
- **A click's focus no longer opens a tip.** ctbk's `useFocus` opened on any focus, so a clicked button kept its tip until it lost focus. Keyboard focus still opens it.
- **One tooltip on `/health` too**, in place of its three MUI `Tooltip`s, and `TitleTooltip` for use-kbd's `ShortcutsModal`, which shows native `title`s now.

## What uses it today

| | Uses | Where |
|---|---|---|
| `Tip` | 30 | `pages/FeedHealth.tsx` (9), `components/parquetCells.tsx` (5), `pages/MergeReview.tsx` (5), `pages/Home.tsx` (2), `S2CellTip.tsx` (2), `SmgLegend.tsx` (2), and one each in `timelapse/controls.tsx`, `SmgPanel.tsx`, `FlowLensLegend.tsx`, `Checklist.tsx`, `Radios.tsx` |
| `HTip`: `Tip` on hover-capable devices only | 13 | `timelapse/controls.tsx` (defined at `:37`) |
| `SpeedDialTip` | 2 | `AppSpeedDial.tsx:44`, `:69` |
| MUI `Tooltip` | 3 | `pages/Health.tsx:270`, `:300`, `:709` |

Of `Tip`'s props, the call sites pass `content`, `placement` (`bottom` ×3, `right` ×2, `left`, `top` ×2) and `interactive` (5: both in `S2CellTip.tsx`, the `Checklist` and `Radios` headers, Home's Examples). None passes `delay`, so all wait ctbk's 120 ms. Every child is a single DOM element, which tk needs too (it passes its ref on).

`TipRows` (a key/value table body for `content`) is ctbk's own and stays.

Not in scope: react-leaflet's `Tooltip`s on map layers (`StationMap.tsx`, `MergeReview.tsx`, `CellsDebug.tsx`), the charts' cursor-following hover boxes (`SmgChart.tsx`, `StationAvailabilityChart.tsx`, timelapse's `.scrubTip` and `.hoverCard`), Plotly's hover labels, and the few native `title`s left.

## Steps

1. **Pin**, in `www/`:
   ```bash
   pnpm add "https://github.com/hudcostreets/tk#f61e2c36805da86604c382e7e1805ce69ff23e44&path:/js/packages/tk-tooltip"
   ```
   `567bcac` includes the fix declaring `Tooltip`'s return type as `ReactElement`, which React 18's types need. Pin `tk-multi-select` and `tk-toggle` at the same commit. Later `dist` commits (e.g. `e66c310`, which [`tk-rows-read.md`] pins for `gbfs/api/`) change only `tk-cfw`; their `tk-tooltip`, `tk-multi-select` and `tk-toggle` trees are identical to `567bcac`'s, so either commit works. `@floating-ui/react` dedupes to ctbk's 0.27.20.
2. **Keep `www/src/components/Tip.tsx` as ctbk's settings over tk's**, so the 12 files importing from it don't change. Keep its doc comment (why not native `title`) and `TipRows`; replace the rest:
   ```tsx
   import { AnchorTooltip, Tooltip, type AnchorTooltipProps, type TooltipProps } from 'tk-tooltip'

   export { TitleTooltip, TooltipGroup } from 'tk-tooltip'
   export type TipProps = TooltipProps

   export function Tip(props: TooltipProps) {
     return <Tooltip {...props} />
   }

   /** use-kbd's `SpeedDial` `TooltipRenderer`. */
   export function SpeedDialTip(props: AnchorTooltipProps) {
     return <AnchorTooltip {...props} />
   }
   ```
   `Tip` adds nothing yet, but it's the one place to add a setting for every tip later (a `delay`, an `arrow`, a `tipProps` attribute for an outside-click handler).
3. **`HTip`** (`timelapse/controls.tsx:37`) can stay as it is: it type-checks against tk's `TooltipProps`. `<Tip mouseOnly {...props} />` is the package's version of it (no tip on a finger's touch), but it isn't identical: keyboard focus would still open a tip on a touch device, and a text field (custom bin, window, fps, length) matches `:focus-visible` when tapped, so on a phone a tapped field would show its tip while focused. Keep `HTip` unless that's wanted.
4. **Styles.** In `main.tsx`, `import 'tk-tooltip/style.css'` after `use-kbd/styles.css` and before `../styles/globals.css`, so ctbk's rules win ties. Tips are in a portal under `<body>`, so set the variables on `:root` and `[data-theme="dark"]`, in `styles/globals.css`. To keep today's look (`Tip.module.css`'s `.tip`):
   ```css
   :root {
     --tk-tip-bg: rgba(255, 255, 255, 0.97);
     --tk-tip-fg: #222;
     --tk-tip-border: rgba(0, 0, 0, 0.12);
     --tk-tip-shadow: 0 2px 10px rgba(0, 0, 0, 0.18);
     --tk-tip-font-size: 0.82rem;
     --tk-tip-padding: 0.35em 0.55em;
     --tk-tip-max-width: 26em;
     --tk-tip-z: 3000;
   }
   [data-theme="dark"] {
     --tk-tip-bg: rgba(28, 28, 28, 0.97);
     --tk-tip-fg: #eee;
     --tk-tip-border: rgba(255, 255, 255, 0.15);
     --tk-tip-shadow: 0 2px 10px rgba(0, 0, 0, 0.5);
   }
   /* No variables for these */
   .tk-tip {
     font-family: system-ui, -apple-system, sans-serif;
     line-height: 1.35;
     backdrop-filter: blur(6px);
   }
   ```
   `--tk-tip-z: 3000` keeps tips above timelapse's bar and sheet (z 1000–1100) and `StationSearch`'s overlay (2000), as now; tk's default, 1100, is below both. Then delete `.tip` and its dark-theme rule from `Tip.module.css` (lines 1–22); `.rows` stays, for `TipRows`.
5. **The hover delay:** tk's is 80 ms, ctbk's 120. Take tk's, and wrap `AppContent`'s fragment (`main.tsx:79`) in `<TooltipGroup>`, so scanning `/health/feed`'s column headers, the states legend, `/merge-review`'s flag chips or timelapse's controls doesn't wait at each. Or pass `delay={120}` in step 2's `Tip` to keep ctbk's.
6. **`/health`'s MUI tooltips** (`Health.tsx`): `import { Tooltip } from '@mui/material'` → `import { Tip } from '../components/Tip'`; `<Tooltip title={…} arrow>` → `<Tip content={…}>` at `:270` and `:300`; `:709`'s `placement="top" arrow enterDelay={150}` → `delay={150}` (or drop it, under step 5's group). Their children are an `<svg>`, a `<span>` and a `<div>`, which take the ref. The tips change from MUI's dark gray to ctbk's themed look; keep `arrow` if the arrows are wanted. That's `Health.tsx`'s only MUI import.
7. **`ShortcutsModal`** (`main.tsx:112`): `TooltipComponent={TitleTooltip}` (from `./components/Tip`), so its tips are ctbk's instead of native `title`s.
8. **Options worth trying where they fit** (not needed for the swap):
   - `pinnable` on tips that hold links: Home's Examples (`Home.tsx:482`) and the Gender header's "details" link (`Checklist`'s header tip). A click or tap then holds them open. The tip then says "click to pin" (`--tk-tip-pin-hint`, `none` hides it).
   - `cell` where the target is a table cell's content: the parquet viewer's value tips (`parquetCells.tsx:247`, `:308`, `:318`) and `/health/feed`'s lost-minutes cells (`FeedHealth.tsx:331`). The whole cell becomes the target. Its default placement is `right`; pass `placement="top"` to keep today's.
   - `@rdub/file-tree`'s `tooltipRenderer` slot takes `Tip` as it is, but ctbk's file-tree pin (`288625c`) predates that slot.
9. **e2e:** no test finds a tip by its class. `home-chart.spec.ts`'s `clickExample` hovers "Examples" and waits for the link, which an `interactive` tip still allows.

## Acceptance criteria

- `pnpm tc`, `pnpm test:unit`, `pnpm build`, and the e2e suite pass, `home-chart.spec.ts` and `bundle.spec.ts` especially.
- In Chrome, light and dark, tips look as before: Home's Examples (links clickable) and its User Type / Gender headers; `/health/feed`'s column headers and lost-minutes cells; `/files`' parquet cells (`TipRows`); `/merge-review`'s flag chips; the station page's states legend; `/timelapse`'s controls; the `SpeedDial`, moving between buttons; `/health`'s drift sparkline, drift stat and shard segments.
- A tip opened over timelapse's bar, or with the station search open, is on top.
- At phone width (Playwright's `devices['Pixel 7']`): tapping Examples, User Type and Gender opens their tips, and the links in them work; timelapse's controls show no tips.

## Checked so far

Checked in a scratch worktree of ctbk `904a567`, with the `567bcac` pin, step 2's `Tip.tsx`, steps 6 and 7, and `HTip` both unchanged and as `<Tip mouseOnly>`: `tsc` and `vite build` pass (React 18.3, `@types/react` 18.3.27, TypeScript 5.9). With the other two specs' swaps in the same build, Home's main chunk grew from 290.6 to 295.3 KB gzipped (`tk-tooltip` and `tk-toggle` are in it; `tk-multi-select` lands in the station page's chunk), against `bundle.spec.ts`'s 800 KB budget. Not run: unit tests, e2e, or anything in a browser.

[readme]: https://github.com/hudcostreets/tk/tree/main/js/packages/tk-tooltip
[`tk-multi-select.md`]: tk-multi-select.md
[`tk-toggle.md`]: tk-toggle.md
[`tk-rows-read.md`]: tk-rows-read.md
