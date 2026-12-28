# Movies on `tk-movie`

From tk's session, 2026-12-27. Ryan approved factoring ctbk's hosted movie export into tk and a shared HCCS service, IaC included. ctbk's design is the model: the plan in the page's URL, a movie-mode `seek(i)` by frame, and the Worker, gateway and Batch renderer.

## Context

- **tk** has a new package, `tk-movie` ([README], tk `955b9eb`, dist `9a03fd0`). It has one movie-mode contract, and three ways to export a page that offers it:
  - `tk-movie/record`: in the visitor's browser, with WebCodecs. This moved from `tk-replay/record`, which `specs/tk-replay.md` Part 2 described.
  - `tk-movie-render`: Playwright and ffmpeg, SwiftShader by default. It's a generic `render-timelapse.mjs`.
  - `tk-movie/worker`: ctbk's `movie-jobs.ts`, `movie-store.ts` and `batch-renderer.ts`, made generic.
- **ops** (`hudcostreets/ops`, `specs/movie-service.md`) will run one Batch renderer and gateway for every site: ctbk's `infra/movies.py`, `gateway.py`, `run.py` and Dockerfile, made per-site. ctbk's own movie stack retires once ctbk is on it.
- **njt** takes the same contract for its replay's download.

## The contract

```ts
window.__movie = { frames, fps, seek(i): Promise<void>, draw?(ctx): void }
```

`useMoviePage(page | null)` from `tk-movie/react` keeps one object on `window`, reading the latest page, so an inline object each render is fine. It is `__tl` without `seconds`, `start` and `end` (a page that needs them reads its URL), plus `draw`.

## Pin

The same commit as ctbk's other tk pins: dist `5e70c8930c6f209eea284ae9e38137e66ab39078` (tk-movie is unchanged since `9a03fd0`).

```json
"tk-movie": "github:hudcostreets/tk#5e70c8930c6f209eea284ae9e38137e66ab39078&path:/js/packages/tk-movie"
```

`tk-movie` depends on mediabunny (MPL-2.0), which loads only from `tk-movie/record`. `playwright-core` is an optional peer, needed only for `tk-movie-render`; add it as a dev dependency.

## Part 1: `__movie` in `/timelapse?mv`

- **Expose it** with `useMoviePage(mv ? { frames: grid.frames, fps: grid.fps, seek, draw } : null)` beside `__tl`. Keep `__tl` while ctbk's own Batch image (`render-timelapse.mjs`) and MovieStudio read it. Drop it, and `render-timelapse.mjs`, in Part 4.
- **`draw(ctx)`** paints the frame shown onto a 2D context the video's size: `paintDom(ctx, root)` from `tk-movie`, with `root` the element movie mode lays out (the header and the map). `paintDom` is njt's: it paints backgrounds with their corner radius, canvases (MapLibre's and deck's overlay), and text, word by word, where the browser laid them out.
  - **It skips** borders, shadows, images, transforms and z-index. Check what the header uses: the `DayClock`, the sparkline (an SVG?), the bike legend, and the map's attribution, which the tile licenses require. Paint anything it skips yourself after `paintDom`, from the data the header renders from.
  - **Canvases:** MapLibre already has `preserveDrawingBuffer` in `mv` (`GLMap`'s `canvasContextAttributes`), and deck's overlay canvas preserves by default.
  - **Timing:** draw after a seek. Deck's canvas is 300×150 until its first draw.
- **`px`:** in `mv`, set MapLibre's `pixelRatio` and the overlay's `useDevicePixels` from a `px` URL param (default 1, as now), so an iframe recording gets canvases at exactly the export size on any screen.

## Part 2: export in this browser (MovieStudio)

MovieStudio already previews an iframe of `/timelapse?mv…`, at the export size, scaled to fit. That's the setup `recordPage` needs. Add **Export in this browser** beside **Export MP4**, where `canRecord(width, height)` is true:

```ts
const { recordPage, saveMovie } = await import('tk-movie/record')
const video = await recordPage(iframe.current!.contentWindow!.__movie!, { width, height, onProgress: (done, total) => …, signal })
```

- **Load the iframe with `px`** equal to the export width over the iframe's CSS width.
- **While it records,** stop MovieStudio's own preview seeks and freeze the iframe's pan and zoom (`pv`): seeks chain, and a camera move mid-recording would show in the video.
- **Keep the iframe visible.** Scale it with a transform, but don't hide it: a hidden iframe's animation frames may be throttled.
- **The UI:** progress and Cancel (an `AbortController`), then a `<video>` preview and Save (`saveMovie`, or `<a download>` on an object URL).

## Part 3: local export on `tk-movie-render`

```sh
pnpm exec tk-movie-render -w 1080 -h 1350 -s 1 -f FRAMES 'http://localhost:PORT/timelapse?mv=1&…' out.mp4
```

- **Flags:** `-c chrome` uses an installed Chrome rather than Playwright's Chromium. `-g` uses the machine's GL rather than SwiftShader.
- **Frames directory:** give it a directory instead of an `.mp4`, and it writes PNG frames, byte-identical run to run, for comparing before and after a change.
- **Replace** `render-timelapse.mjs`'s local uses (scripts, README) with it. The Batch image keeps `render-timelapse.mjs` until Part 4.

## Part 4: hosted export on `tk-movie/worker` and the shared service

This waits for ops's phase 2 (the shared stack applied and smoke-tested). tk will tell ctbk when it's up.

- **The Worker:**
  - `movieJobs` from `tk-movie/worker` replaces `movie-jobs.ts`;
  - `d1MovieStore(env.DB)` replaces `movie-store.ts` (`MOVIE_SCHEMA` is `movie-schema.sql`, unchanged, so existing rows stay);
  - `gatewayRenderer({ endpoint, site: 'ctbk', secret })` replaces `batch-renderer.ts`.
  - Keep ctbk's sign-in (`identify`), audit sink (`audit`), and `filename: job => 'ctbk-' + job.id + '.mp4'`.
- **`validate`** is `movieRequest` (`www/src/query/movieExport.ts`). It returns `{ path: '/timelapse', query, width, height, fps, seconds, scale? }`, and `frames` defaults to `round(seconds × fps)`.
- **`MOVIE_GATEWAY_URL` and `MOVIE_GATEWAY_SECRET`** come from ops's stack (the ctbk site's key, piped to `wrangler secret put`).
- **Switch over** when no jobs are active. Jobs from the old gateway can't be polled or downloaded through the new one: its keys are `ctbk/jobs/<id>` in a new bucket.
- **MovieStudio's client** can become `movieClient()` and `useMovieJob` from tk-movie, or stay as is: the routes and JSON are the same.
- **Delete** `www/server/movie-jobs.ts`, `movie-store.ts`, `batch-renderer.ts` and their tests, `batch/movies/` and `.github/workflows/movie-image.yml` (ops builds the image now), `render-timelapse.mjs`, and `__tl` (Part 1).
- **Retire `infra/movies.py`'s stack** with Ryan's OK, following ops's spec. The D1 `ctbk-movies` holds the auth and job records, so take it out of that stack's state first, so it isn't destroyed.
- **Back up `infra/movie-state` now.** It's untracked and not ignored, so the stack's only state is on this laptop.

## Acceptance

- **Part 1:** `tk-movie-render` frames of `/timelapse?mv=1&…` match `render-timelapse.mjs`'s for the same URL and size. Check a few PNGs side by side, and say how any differ.
- **Part 2:** in Chrome, Export in this browser makes a playable MP4 at the export size. Its frames show the header (title, clock, sparkline cursor, legend, attribution) where the page shows them. Cancel stops it.
- **Part 3:** README and scripts point at `tk-movie-render`.
- **Part 4:** on `ctbk-movies-preview`, a signed-in export renders on the shared service, downloads, and plays. Cancel works, and another user's job is a 404.

[README]: https://github.com/hudcostreets/tk/tree/main/js/packages/tk-movie
