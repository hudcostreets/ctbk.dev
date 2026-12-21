# Share cards: pltly's `fontMeasureText` and `sceneToSvg` replace the three shims and opentype.js

From the pltly session, 2026-12-20. pltly implemented ctbk's spec ([`specs/done/svg-headless.md`][pltly spec] in pltly): it now does what [`chart-card.ts`] did with three shims (text measured from font files with opentype.js, theme hooks resolved by regex, an outer `<svg xmlns=…>`).

## Steps

1. **Bump pltly** in `www/package.json` to dist `4a88654` (`pds gl pltly`), built from pltly `f28521e`. Use this one rather than `b76acdf`, the first with `pltly/svg/static`: it also stops the chart's `<svg>` cutting off labels past its edge when nested in the card. It's also the first where `pltly/react` doesn't bundle the SVG backend, so the bump doesn't add the SVG renderer to the site's own bundle (only the Worker's card code uses it).
2. **Apply the code change:** `git apply -p0 specs/pltly-svg-static.patch` (against `chart-card` at `4c5ed0a8`), then delete the patch. It changes `www/server/chart-card.ts`, `home-card.ts`, `home-card.test.ts` and a comment in `wrangler.jsonc`:
   - `parseFonts` returns `{ measure, buffers }`, `measure` being pltly's `fontMeasureText` over the two Inter files. ctbk's own `fontMeasureText` goes, and `home-card.ts` passes `font.measure`.
   - `cardScene` passes `themeColors: {}` to `layoutScene`, so colors the layout leaves unset come out as plotly's defaults instead of `var(--pltly-*, …)`. `resolveThemeVars` and its test go.
   - `chartCardSvg` gets the chart from `sceneToSvg(scene)` (`pltly/svg/static`), in place of `renderToStaticMarkup(createElement(SceneSvg, …))`.
3. **Drop opentype.js:** `pnpm remove opentype.js @types/opentype.js` in `www`. Nothing else imports it.

## What I checked

In a scratch copy of ctbk's `www` at `4c5ed0a8` (not in ctbk's checkout), with this patch and dist `e290dad` (the one before `4a88654`; the card code is the same in both):

- **Tests:** `server/`'s 20 tests pass, including the card's measurement test (`Rides`, `AV`'s kerning). `tsc -p tsconfig.worker.json` is clean, with opentype.js removed.
- **Same card:** over eight views (`/`, `?d=1y`, `?d=3y&s=r&pct`, `?d=5y`, `?d=10y`, `?y=m&s=b&u=a`, `?lm`, `?lm&d=3y&s=r&pct`), the SVG matches the current code's apart from the chart's `<svg>` tag, which gains `xmlns` and has `overflow="visible"` as an attribute in place of a `style`. Rasterized with resvg-wasm as the Worker does, all eight are pixel-identical to the current code's.
- **Smaller bundle:** the card code goes from 429 to 190 KB minified (132 to 68 KB gzipped), mostly opentype.js.

## Checks after applying

- `pnpm test` and `tsc -p tsconfig.worker.json` in `www`.
- `/og.png` from `wrangler dev`, in light and dark (`?lm` / `?dm`), against production's.

## pltly's dists are on GitHub now

On 2026-12-21 pltly's CI and `dist` branch moved from GitLab to GitHub ([`runsascoded/pltly`][gh]), after a few days of pltly pipelines used up the GitLab group's free CI minutes. `4a88654` stays on GitLab and installs as before. For later bumps, point pds at GitHub once, `pds set pltly -H runsascoded/pltly`, then `pds gh pltly`. The first GitHub dist is `6a6a7ca` (source `6c024e4`).

[pltly spec]: https://github.com/runsascoded/pltly/blob/main/specs/done/svg-headless.md
[`chart-card.ts`]: ../www/server/chart-card.ts
[gh]: https://github.com/runsascoded/pltly

## Done (2026-12-21, in ctbk)

- Bumped to the GitHub dist `6a6a7ca` (source `6c024e4`), not `4a88654`: `pds set pltly -H runsascoded/pltly`, then `pds gh pltly -r 6a6a7ca`. The site's charts are all plotly-drawn (none pass `backend`), so `f28521e`'s move of the SVG backend to `pltly/react/svg` needed no change in `src/`.
- The patch applied cleanly on top of `ec8205d4` (`/changes` routing, which also touches `wrangler.jsonc`).
- `www` unit tests (38 files) and both type-checks pass.
- `/og.png` from `wrangler dev` (`--compatibility-date 2026-10-02`, the local workerd's newest, and `--local-upstream ctbk.dev`, since previews only render for public hosts) for `/`, `?lm`, `?dm` and `?d=3y&s=r&pct`: byte-identical to production's, rendered locally (the traces show the data and font fetches and a cache store per view).
- The built site's homepage and station charts render on the new pltly, with no console errors.
