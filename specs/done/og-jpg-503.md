# `/og.jpg` page previews fail: 503 "Page preview temporarily unavailable"

## Context

An audit of project cards for Ryan's personal site (rbw.sh; cards are built from each project's `og:image`) found that ctbk.dev's dynamic page preview fails on every request:

```
$ curl -sD- -o body https://ctbk.dev/og.jpg                  # also with ?view=%2F&v=<sha>&at=<n>, as the homepage's og:image emits
HTTP/2 503
retry-after: 30
content-type: text/plain;charset=UTF-8
# body: "Page preview temporarily unavailable"
```

The 503 comes after ~30s, and was reproduced 4+ times over ~1h on 2026-12-17 (so it isn't the per-isolate "busy" path, and isn't a cold-cache one-off). It is the `catch` branch in `servePublicPage` (`www/server/page-previews.ts` on `h/main`), so `render()` is throwing, and the worker logs `Public page preview failed` with the error.

Consequences: every ctbk.dev link unfurl (Slack, Bluesky, iMessage, …) has a broken image, and so does the ctbk card on rbw.sh (which currently falls back to the static `https://ctbk.dev/screenshots/ctbk-og-mosaic.jpg`).

## Requirements

- Find the root cause of the `render()` failure (`wrangler tail` on the www worker while requesting `/og.jpg`, or Workers Logs). Likely suspects, in the order the code waits on them:
  - `page.waitForFunction(() => document.documentElement.dataset.ogReady === 'true', { timeout: 25000 })`: the homepage never reaching `ogReady` (e.g. a query that never settles, a data URL that 404s since the R2 migration, a new route that never sets the flag). The ~30s total matches this 25s timeout plus launch time.
  - Browser Rendering launch/session errors or limits.
  - `OG_RENDER_LIMIT` returning `success: false` (that should be a 429, so less likely).
- Fix it, and make a failed render degrade gracefully: serve a static fallback image (e.g. `/screenshots/ctbk-og-mosaic.jpg` or a committed `public/og-fallback.jpg`), not a 503, so unfurlers always get an image. Keep the 503 + `retry-after` only for "busy" / rate-limit cases if desired, but a cached fallback is better for unfurlers, which generally don't retry.
- Add a check that catches this regression: e.g. a scheduled or post-deploy smoke test that requests `/og.jpg` and asserts `200` + `image/jpeg` + 1200x630.

## Implementation Notes

- The handler is `servePublicPage` / `render` in `www/server/page-previews.ts`. Related pending specs: `specs/og-images.md` (per-station OG images), `specs/unified-page-architecture.md`. The `wt/page-previews` (`page-sections`) worktree has newer page-preview work: check whether it already fixes this before starting.
- `ogReady` is the readiness contract; if a route can legitimately fail to reach it, `render` should screenshot anyway after the timeout (logging a warning), not throw.

## Acceptance Criteria

- `curl -s -o og.jpg -w '%{http_code} %{content_type}' https://ctbk.dev/og.jpg` gives `200 image/jpeg`; `sips -g pixelWidth -g pixelHeight og.jpg` gives 1200x630; same for the homepage's emitted `og:image` URL (with `view`/`v`/`at` params).
- A forced render failure (e.g. a bogus `view`) returns a fallback image, not a 503.
- The smoke check runs in CI or on a schedule, and fails on a non-image response.

## Outcome (2026-12-19)

**Root cause**: Cloudflare Browser Rendering has no WebGL. The homepage's embedded GL station map (`StationMapEmbed`, deck.gl + MapLibre) gated its `data-og-page-ready` on the MapLibre instance existing, which never happens without WebGL, so `ogReady` never fired and `render()` threw after the 25s `waitForFunction`. The map sits just below the 1200x630 preview frame (y≈660), but mounts anyway via its 100px lazy-load margin. Reproduced locally with Chromium's `--disable-webgl --disable-3d-apis`; `/og.jpg?view=/stations` meanwhile returned 200, with an empty map.

**Fix**:
- `StationMapEmbed` is ready once stations load and either the map exists or `hasWebGL()` (`src/lib/webgl.ts`) is false. Regression test: `e2e/page-previews-no-webgl.spec.ts` (homepage capture reaches `ogReady` with WebGL disabled; failed before the fix).
- `render()` captures anyway when `ogReady` times out (logs `Preview never became ready`), marked `x-preview-partial: 1` and cached for 5 min instead of the view's TTL.
- Any other failure, the per-isolate "busy" limit and the rate limit all serve the site card (`/screenshots/ctbk-og-mosaic.jpg`, 1200x630) with `x-preview-fallback: error|busy|rate-limited`, `max-age=60`, never stored under the view's cache key. A missing card falls back to the old 503.
- `www/scripts/og-smoke.mjs <origin> [views…]` (default `/` and `/stations`) reads each page's emitted `og:image` and fails unless it's a real 1200x630 JPEG capture (no fallback/partial header). It runs as the last step of each www deploy (`www.yml`, which also warms the new deploy's preview cache), failing the job; its outcome posts to #ctbk-bot on its own `www-og` streak (warning, then "OK" closes it).

**Still open**: previews of map views (`/stations`, `/s/*` map sections, `?section=map`) render an empty map, since the GL map can't draw without WebGL. Options: capture with the Leaflet map (`?gl=0` path) when WebGL is missing, or render map previews somewhere with a GPU.
