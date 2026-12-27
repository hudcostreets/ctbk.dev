# Use `tk-toggle` for `Radios`, `Seg` and `/merge-review`'s view switch

## Done (ctbk, 2026-12-27)

Pinned at dist `c34f433`, with the other tk packages. Steps 1–6 as written, with `--tk-tg-options-direction: column` and no margin reset. Beyond them:
- **`.radios`** also sets `--tk-tg-on-bg: auto`. Without it the dots took tk's `#4a6fa5`, muted beside the `Checklist`s' checkboxes in the browser's own blue. It also sets `line-height: 1.5` on the options: tk's 1.2 drew 19px lines, against Bootstrap's 24px.
- **`/merge-review`'s buttons** get `line-height: 1.5` too (`.page :global(.tk-tg-option)`), so they're as tall as `Seg`'s were: 25px, not 21.
- **The date and range presets** stay buttons, and the on/off buttons stay as they are (not `ToggleButton`): neither is in this spec's steps.

Checked: `pnpm tc`; 246 unit tests; the e2e suite (99 passed, including the new Stack by keyboard test in `home-chart.spec.ts` and `merge-review.spec.ts`'s `radio` / `toBeChecked`); the build specs (Home's initial JS 370.6 KB). Screenshots before and after in headless Chromium, light and dark at 1300×1000 and as a Pixel 7. Home's ⚙ panel is pixel-identical within a 2% fuzz. The station page's trips ⚙ panel matches, with its options about 1px lower. `/merge-review?c=4452.01`'s Chart and Anchor match `Seg`, and View now has their look. Keyboard: Tab lands on Stack by's checked radio, ArrowDown picks Region and sets `?s=r`, the next Tab leaves the group, and Shift+Tab comes back to the checked radio.

**Update from the tk session, 2026-12-27:** the pin below is now `f61e2c3`, the newest `dist`. Pin every tk package at that one commit. tk now resets `margin` on options and `width`/`margin` on the legend, so skip the `.tk-tg-option, .tk-tg-legend { margin: 0; }` rule; the Bootstrap question is answered. Disabled options are now `aria-disabled`: still focusable, so their tips open on keyboard focus. The other open questions are answered in `7792415` (below).

**Update from the tk session, 2026-12-27, later:** pin every tk package at `7792415`, the newest `dist`. Both open questions are answered:
- **Options in a column (Q2):** `--tk-tg-options-direction: column` stacks the options in any look. It replaces step 5's `.radios :global(.tk-tg-options)` rule; tk's dots options also align left in a column. (Step 5's `--tk-tg-direction` is not a tk variable: use `--tk-tg-options-direction`.)
- **None on (Q3):** `value={null}`, or a value no option has, leaves no radio checked. Tab then stops on the first option, and a click or an arrow key picks one. So Home's date presets and timelapse's range presets can become `Toggle`s, with `null` once a range is picked by hand.
Also new: `look="pills"`, `--tk-tg-white-space: normal` for wrapping labels, a `className` and `data-value` per option, and `ToggleButton` (one on/off button, `aria-pressed`).

From the tk session (`~/c/hccs/tk`), 2026-12-27. Do [`tk-tooltip.md`] first: the wrapper below passes its `Tip`.

## Context

`tk-toggle` ([README][readme]) is a `<fieldset>` of native radios, built from six sites' toggles, ctbk's `Seg` and `Radios` among them: `look="dots"` is `Radios`' look. path has pinned it since 2026-12-23 (`~/c/hccs/path/specs/done/tk-toggle.md`). What ctbk gains:

- **Arrow keys, one tab stop per group, and "2 of 3, selected" in screen readers**, from the browser. `Radios` has given each option its own `name` (`` `${label}-${value}` ``) since its first commit (2025-12-21), so each radio is a group of one: arrow keys don't move between them, each is a tab stop, and a screen reader says "1 of 1". `Seg` is buttons with `role="radio"`, which announces a radio group but leaves out the arrow keys.
- **`/merge-review`'s Clusters / Decisions switch gets a look again.** It uses `css.seg` and `css.segOn` from `MergeReview.module.css`, which moved to `Seg.module.css` in `984dc0d6` (2026-09-27); since then it has rendered as two unstyled buttons.
- Disabled options that keep their place and say why in a tip, and icons or text by a site-wide setting, when ctbk wants them.

## What uses them today

| | Uses | Where | Look |
|---|---|---|---|
| `Radios` | 6 | `Home.tsx:413` (Stack by), `:432` (Y Axis); `StationDetail.tsx:767` (Include, rollup view), `:874` (Stack by), `:886` (Y Axis), `:907` (Include) | Dots: a bold heading, then one option per line, in a floated column beside the `Checklist`s |
| `Seg` | 2 | `MergeReview.tsx:328` (Chart: Bars / Lines), `:329` (Anchor: Starts / Ends) | Joined buttons |
| A `role="tablist"` of buttons | 1 | `MergeReview.tsx:637` (View: Clusters / Decisions) | None, as above |

No call passes `Radios`' `tooltip` or `children`, or a disabled option.

Left as they are:
- **Rows where none may be on:** Home's date presets (1y–5y, All, `Home.tsx:372-389`) and timelapse's range presets (`timelapse/controls.tsx:202-212`). Once a range is picked by hand (the month picker, the date inputs), no preset is on. Open question below.
- **On/off buttons** (`aria-pressed`): the states panel's forward-fill (`SmgPanel.tsx:83`), `/stations`' time mode (`Stations.tsx:598`), `RangeWidthControl`'s latest, and `/merge-review`'s flag and verdict chips (any number on). Not one of several; path's spec notes tk could add a one-button switch.
- **`PlotDownload.tsx`'s Size and Format:** already native radios sharing a `name`, in a popover. A `Toggle` would only change their look.
- **`<select>`s** (`BinSelect`, `RangeWidthControl`, timelapse's, `/stations`' MUI `Select`s): dropdowns, which no tk package covers. `/stations`' "starts + ends / starts / ends" (`Stations.tsx:552`) is the same choice as the station page's Include radios, so a `Toggle` there would match them, if wanted.

## Steps

1. **Pin**, in `www/`, at the commit `tk-tooltip.md` pins:
   ```bash
   pnpm add "https://github.com/hudcostreets/tk#f61e2c36805da86604c382e7e1805ce69ff23e44&path:/js/packages/tk-toggle"
   ```
2. **`www/src/components/Toggle.tsx`**, ctbk's wrapper:
   ```tsx
   import { Toggle as TkToggle, type ToggleProps } from 'tk-toggle'
   import { Tip } from './Tip'

   export function Toggle<V extends string>(props: ToggleProps<V>) {
     return <TkToggle Tip={Tip} {...props} />
   }
   ```
   No option has an icon, so there's no `show` setting to keep: options without an icon always show their label. If icons come, add `export const show = showSetting('ctbk:control-style')` here and pass `show={show.useShow()}`, as hbt and path do (the README has the Shift+I action and `SpeedDial` button).
3. **The six `Radios`** become `<Toggle look="dots" className={controlCss.radios} …>` (step 5 has `.radios`): `label` → `legend`, options' `data` → `value`, `choice` → `value`, `cb` → `onChange`. Home's Stack by:
   ```tsx
   <Toggle<StackBy>
     look="dots"
     className={controlCss.radios}
     legend="Stack by"
     options={[
       { label: "None", value: "None" },
       { label: "Region", value: "Region" },
       { label: "User Type", value: "User Type" },
       { label: "Gender", value: "Gender" },
       { label: "Bike Type", value: "Rideable Type" },
     ]}
     value={stackBy}
     onChange={setStackBy as (v: StackBy) => void}
   />
   ```
   Then delete `Radios.tsx`.
   - An arrow key selects as it moves, so arrowing through Stack by redraws the chart at each step. Check it keeps up; if not, the README suggests debouncing the change.
   - A heading with a tip, if one is wanted later: `legend={<Tip content={…} interactive><span className={controlCss.hasTip} tabIndex={0}>Stack by</span></Tip>}`, as `Radios`' `tooltip` did.
4. **`Seg` and the view switch** (`MergeReview.tsx`) become `Toggle`s in the default joined-buttons look:
   ```tsx
   <Toggle aria-label="Chart" options={[{ value: 'bars', label: 'Bars' }, { value: 'lines', label: 'Lines' }]} value={mode} onChange={setMode} />
   <Toggle aria-label="Anchor" options={[{ value: 'start', label: 'Starts' }, { value: 'end', label: 'Ends' }]} value={anchor} onChange={setAnchor} />
   <Toggle aria-label="View" options={VIEWS.map((v) => ({ value: v, label: v === 'clusters' ? 'Clusters' : 'Decisions' }))} value={view} onChange={setView} />
   ```
   The view switch was a `tablist` with no tab panels and no arrow keys; as radios it gets both arrow keys and one tab stop. If tabs are preferred, keep its markup and give it back its CSS instead. Then delete `Seg.tsx` and `Seg.module.css`.
5. **Styles.** In `main.tsx`, `import 'tk-toggle/style.css'` beside the other tk styles, before `../styles/globals.css`.
   - **Bootstrap's reboot** gives every `<label>` `margin-bottom: 0.5rem`, and `<legend>` `width: 100%` and the same margin. tk's option and legend classes don't reset them, so in the joined-buttons look an 8px empty band shows under the buttons, inside their border: measured on a static page with Bootstrap 4.6.2's and tk's CSS, a 35px row around 25px buttons. Until tk resets them (open question below), in `styles/globals.css`:
     ```css
     .tk-tg-option, .tk-tg-legend { margin: 0; }
     ```
     tk's `--tk-tg-legend-font-size` already outranks Bootstrap's `font-size: 1.5rem` on `legend`.
   - **`Radios`' look**, in `controls.module.css`. The toggles aren't in portals, so a class works:
     ```css
     /* `Toggle look="dots"` as a column beside the `Checklist`s: a bold heading, one option per line */
     .radios {
       --tk-tg-direction: column;
       --tk-tg-align: flex-start;
       --tk-tg-gap: 0;
       --tk-tg-font-size: 16px;
       --tk-tg-legend-font-size: 1em;
       float: left;
       min-width: 4em;
       margin: 0 0.6em 0.6em 0;
     }
     .radios :global(.tk-tg-options) {
       flex-direction: column;
       align-items: flex-start;
       gap: 0;
     }
     .radios :global(.tk-tg-option) {
       gap: 0.3em;
     }
     .radios :global(.tk-tg-legend) {
       font-weight: bold;
       white-space: nowrap;
     }
     ```
     On the same static page, with the reset above, this drew a bold heading with the options stacked under it, 16px, one per 19px line. Use `.radios` rather than reusing `.control`: `.control label { display: block }` outranks `.tk-tg-option`, and tk's dots rule zeroes the radio's margin, so the dot would touch its text. The options' direction has no variable; open question below.
   - **`Seg`'s look**, on `/merge-review`: in `MergeReview.module.css`'s `.page`, in place of `--seg-on` and `--seg-accent` (lines 9–10):
     ```css
     --tk-tg-on-bg: var(--mr-sel);
     --tk-tg-on-fg: var(--text-primary);
     --tk-tg-fg: var(--text-secondary);
     --tk-tg-border: var(--border-secondary);
     --tk-tg-focus: var(--mr-accent);
     --tk-tg-radius: 6px;
     --tk-tg-font-size: 0.78rem;
     --tk-tg-padding: 2px 10px;
     ```
     `.page`'s dark-theme rule already redefines `--mr-sel` and `--mr-accent`, so these follow it. New: a hovered option is tinted (`--tk-tg-hover-bg`, `currentColor` at 10%); `Seg` had no hover.
6. **e2e:**
   - `merge-review.spec.ts:73`, `getByRole('radio', { name: 'Ends' })`, keeps working: the native radio is named by its label.
   - `merge-review.spec.ts:81`: `getByRole('tab', { name: 'Decisions' })` with `aria-selected` → `getByRole('radio', { name: 'Decisions' })` with `toBeChecked()`.
   - No test reaches Home's or the station page's radios by role; `home-chart.spec.ts` changes them through Examples links.
   - Add one: on Home, Tab reaches Stack by once, and ArrowDown moves from None to Region and updates `?s=`.

## Acceptance criteria

- `pnpm tc`, `pnpm test:unit`, `pnpm build`, and the e2e suite (`merge-review.spec.ts` especially) pass.
- In Chrome, light and dark: in Home's ⚙ panel and the station page's trips ⚙ panel, Stack by, Y Axis and Include look as before beside the `Checklist`s; Tab reaches each group once; arrow keys move and pick; the URL params (`s`, `y`, `ts`, `ty`, `td`) update as before. On `/merge-review?c=4452.01`, Chart and Anchor look like the old `Seg`s, and View has the same look.
- At phone width, the rows wrap without overflowing.

## Open questions for tk

1. **Bootstrap's reboot.** ctbk is the first adopter with Bootstrap, whose `label` and `legend` rules reach `.tk-tg-option` and `.tk-tg-legend` (and `.tk-ms-panel label`). Should the packages reset `margin` on them (and `width` on the legend), as `tk-toggle` already resets its fieldset? Step 5's reset would then go.
2. **Options in a column.** `look="dots"` lays the options in a wrapping row; ctbk's `Radios` stack them under the heading. A variable for the options' direction (say `--tk-tg-options-direction`) would replace step 5's `.radios :global(.tk-tg-options)` rule.
3. **None on.** Home's date presets and timelapse's range presets have no option on once a range is picked by hand. Is a `value` that matches no option supported (no radio checked; Tab then stops on the first)? If so, the README could say so, and both rows could become `Toggle`s.

## Checked so far

Checked in a scratch worktree of ctbk `904a567`, with the `567bcac` pin, step 2's wrapper, `MergeReview.tsx`'s two `Seg`s and Home's two `Radios` swapped as in steps 3–4 (and the other two specs' swaps in the same build): `tsc` and `vite build` pass. The station page's four `Radios` and the view switch weren't swapped there; they use the same props. Bootstrap's margins and step 5's `.radios` rules were measured on a static page with headless Chromium, not in the app. Not run: unit tests, e2e, or the pages in a browser.

[readme]: https://github.com/hudcostreets/tk/tree/main/js/packages/tk-toggle
[`tk-tooltip.md`]: tk-tooltip.md
