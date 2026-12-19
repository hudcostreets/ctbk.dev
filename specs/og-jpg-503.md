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
