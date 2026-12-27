# Use `tk-multi-select` for the station page's days picker

## Done (ctbk, 2026-12-27)

Pinned at dist `9a03fd0` (tk `955b9eb`); the same commit repinned `tk-cfw`, `tk-tooltip` and `tk-toggle` there, from `c34f433`. Steps 1–6 as written:
- `groupSections`, not `nestedGroups`;
- `empty` left at its default, `'all'`: `SmgByHour` reads an empty `?hd=` as all days, and "no days selected" is gone;
- `--tk-ms-filtered: var(--border-secondary)`, so the button's border stays plain;
- no label-margin rule (tk resets it). The list's rows are tighter than the old ones, which had Bootstrap's 0.5rem label margin.

Checked: `pnpm tc`; 246 unit tests; the e2e suite (99 of 100 on the first run, all of `station-page.spec.ts` and `page-previews.spec.ts` on reruns); the build specs (Home's initial JS 373.7 KB; `tk-multi-select` is in the station page's chunk). The one failure, and one more in two of three reruns of `page-previews.spec.ts`, was Home's live states chart, or a capture's queries, still loading at the test's timeout under parallel load. Home doesn't load the picker, and the states request took 1.6–2.4s when timed alone.
- **The new legend test** (a soloed legend survives a click in the list) fails without `panelProps={{ 'data-smg': '' }}`.
- **In headless Chromium,** light and dark at 1300×1000 and as a Pixel 7, `/s/herkimer+eastern`: the button reads "All days" (named "days: All days"). The list opens in a portal, flipping upward near the foot of the viewport, with a tri-state "All days" row, Weekdays / Weekend and the seven days. "only" shows on hover, and on every row on a phone.
- **Behavior:** "Only Weekdays" sets `?hd=d`. Escape closes the list and returns focus to the button. An outside click closes it, and focus stays where the click put it. Unchecking the last day goes back to "All days" (no `?hd=`), with the chart drawn.

**Update from the tk session, 2026-12-27:** the pin below is now `f61e2c3`, the newest `dist`. Pin every tk package at that one commit. tk now resets `margin` on the list's labels, so Bootstrap's `margin-bottom` no longer reaches them; skip the `.tk-ms-panel label { margin: 0 }` rule. The open question about it is answered.

From the tk session (`~/c/hccs/tk`), 2026-12-27. Do [`tk-tooltip.md`] first: this passes its `Tip`.

## Context

`www/src/components/MultiSelect.tsx` (107 lines, plus 91 of CSS) is a port of path's dropdown, "local until `pltly/controls` ships `MultiSelect`". That shipped as `tk-multi-select` ([README][readme]), built from path's, with ctbk's Escape and item order. path has pinned it since 2026-12-20 (`~/c/hccs/path/specs/done/tk-multi-select{,-feedback}.md`). What ctbk gains:

- **A button and a portal** instead of `<details>`: no ancestor's `overflow` can clip the list, it opens upward near the foot of the page, and it fits the viewport, labels wrapping.
- **Keyboard and screen readers:** focus moves into the list and back to the button, Tab reaches every checkbox and "only" (now buttons; ctbk's are `<span>`s the keyboard can't reach), and the button's name includes the label.
- **`empty`** says what unchecking the last day does (step 4), and the top row is a tri-state "All days" checkbox in every mode.

## What uses it today

One picker: the days of the week over `SmgByHour.tsx:109`, the station page's states-by-hour chart (`?hd=`). Its props map one to one, below.

Considered and left as they are:
- `Checklist` (Home ×4: Region, User Type, Gender, Bike Type; `StationDetail.tsx` ×3): inline columns of checkboxes, every option visible. Not a dropdown.
- `/merge-review`'s flag and verdict filters: chips with a count beside each.
- `MultiSelectBar.tsx`: the GL maps' multi-select mode bar, not a picker.

## Steps

1. **Pin**, in `www/`, at the commit `tk-tooltip.md` pins:
   ```bash
   pnpm add "https://github.com/hudcostreets/tk#f61e2c36805da86604c382e7e1805ce69ff23e44&path:/js/packages/tk-multi-select"
   ```
2. **`SmgByHour.tsx`**: `import { MultiSelect } from 'tk-multi-select'` and `import { Tip } from './Tip'`, in place of `./MultiSelect`, then:
   ```tsx
   <MultiSelect
     label="days"
     items={DAYS.map((d) => ({ value: d, label: DAY_LABEL[d] }))}
     groupSections={[{ groups: [{ label: 'Weekdays', values: WEEKDAYS }, { label: 'Weekend', values: WEEKEND }] }]}
     selected={days}
     onChange={setDays}
     summary={(s) => (same(s, WEEKDAYS) ? 'Weekdays' : same(s, WEEKEND) ? 'Weekend' : undefined)}
     panelProps={{ 'data-smg': '' }}
     Tip={Tip}
   />
   ```
   - `groups` becomes one `groupSections` entry with no heading, listed above the days as now. `nestedGroups` is the alternative: Weekdays over Mon–Fri and Weekend over Sat and Sun, indented (the README's own example). Same number of rows; your call.
   - `noun.many` becomes `label`. Lower-case `"days"` keeps today's "All days", "No days", "3 days".
   - `Tip`: no day has a `tip`, so this changes nothing yet; passing ctbk's `Tip` keeps a later item tip looking like the rest.
   - Delete `MultiSelect.tsx` and `MultiSelect.module.css`; nothing else imports them.
3. **`panelProps={{ 'data-smg': '' }}`: the portal and the legend's outside-click reset.** `SmgLegend.tsx:64-73` resets a soloed or toggled states legend on any `mousedown` outside `[data-smg]`. Today's list is inside `SmgByHour`'s `data-smg` panel; the package's is in a portal under `<body>`, so without the attribute a click in it would reset the legend. path hit the same with pltly's `data-pltly-keep-pin`, which is why `panelProps` exists.
4. **`empty`.** Today unchecking the last day leaves none, and the chart says "no days selected" (`SmgByHour.tsx:130`).
   - `'all'` (the default; recommended): unchecking the last day checks them all again, so the picker can't reach an empty chart. An old `?hd=` link still decodes to `[]` (use-prms' `codesParam`), which the picker shows as "All days" while the chart says "no days selected". To make them agree, treat `[]` as all in `SmgByHour` (`days.length ? days : DAYS`, where `dows` is built) and drop the message.
   - `'allow'`: today's behavior, kept.
   - `'lock'`: the last day can't be unchecked.

   No `defaults` needed: all days is the default, as `?hd=` omitted means.
5. **Styles.** In `main.tsx`, `import 'tk-multi-select/style.css'` beside `tk-tooltip`'s, before `../styles/globals.css`. The list is in a portal, so set the variables on `:root` in `styles/globals.css`. They refer to ctbk's theme variables, so one block covers both themes (`data-theme` is on `<html>`, where `:root`'s values resolve):
   ```css
   :root {
     --tk-ms-fg: var(--text-primary);
     --tk-ms-bg: var(--bg-primary);
     --tk-ms-border: var(--border-secondary);
     --tk-ms-divider: var(--border-secondary);
     --tk-ms-hover: rgba(128, 128, 128, 0.12);
     --tk-ms-active: rgba(128, 128, 128, 0.08);
     --tk-ms-only-bg: rgba(128, 128, 128, 0.18);
     --tk-ms-radius: 6px;
     --tk-ms-font-size: 0.85rem;
     --tk-ms-shadow: 0 4px 14px rgba(0, 0, 0, 0.25);
   }
   ```
   - **New:** the button's border turns `currentColor` while not every day is selected (`--tk-ms-filtered`). Set it to `var(--border-secondary)` to keep today's plain border.
   - **Bootstrap's reboot** gives every `<label>` `margin-bottom: 0.5rem`. Today's rows have it too (`MultiSelect.module.css` doesn't reset it), and so will the package's: measured on a static page with Bootstrap 4.6.2's and tk's CSS, a row is 35px tall around a 21px label. So the list keeps today's spacing. `.tk-ms-panel label { margin: 0 }` tightens it, unless tk resets it first (open question below).
   - ctbk has no themed global `button` rules, so path's "only"-pill specificity problem doesn't arise here.
   - The button's padding is tk's `0.3em 0.6em` (today `2px 10px`); there's no variable for it.
6. **e2e:** `station-page.spec.ts:88-92` finds the picker by its `<summary>` and "only" by text inside the panel. Now:
   - the button: `const days = byHour.getByRole('button', { name: /^days: / })`, checked with `toHaveAccessibleName('days: All days')`, then `'days: Weekdays'` (the caret is `aria-hidden`);
   - the open list is in a portal, so not inside `byHour`: `page.getByRole('dialog', { name: 'days' })`;
   - "only": `getByRole('button', { name: 'Only Weekdays' })`;
   - add a test for step 3: solo a state in the legend, check a day in the list, and the legend is still soloed.

## Acceptance criteria

- `pnpm tc`, `pnpm test:unit`, `pnpm build`, and the e2e suite (`station-page.spec.ts` especially) pass.
- In Chrome, light and dark, desktop and phone width, on a station page: the list opens with "All days", the Weekdays / Weekend rows (tri-state when partly selected) and the seven days; "only" shows on a hovered row (always, on phones); Escape and a click outside close it and focus returns to the button; `?hd=` updates as before; `empty` behaves as chosen in step 4.
- A soloed states legend survives clicks in the list.

## Open questions for tk

- **Bootstrap's reboot** (`label { margin-bottom: 0.5rem }`, `legend { width: 100%; margin-bottom: 0.5rem; … }`) reaches the package's labels, since `.tk-ms-panel label` sets no margin. ctbk is the first Bootstrap site to adopt it. Should tk reset `margin` on its labels, as it already resets the fieldset in `tk-toggle`? The same question is in `tk-toggle.md`, where it shows more.
- Otherwise ctbk's picker does nothing the package lacks.

## Checked so far

Checked in a scratch worktree of ctbk `904a567`, with the `567bcac` pin and step 2's swap (and the other two specs' swaps in the same build): `tsc` and `vite build` pass; `tk-multi-select` lands in the station page's chunk, not Home's. Bootstrap's label margins were measured on a static page with headless Chromium. Not run: unit tests, e2e, or the station page in a browser.

[readme]: https://github.com/hudcostreets/tk/tree/main/js/packages/tk-multi-select
[`tk-tooltip.md`]: tk-tooltip.md
