# Movies on `tk-movie`

From tk's session, 2026-12-27. Ryan approved factoring ctbk's hosted movie export into tk, IaC included. ctbk's design is the model: the plan in the page's URL, a movie-mode `seek(i)` by frame, and the Worker, gateway and Batch renderer.

## Context

- **tk** has a new package, `tk-movie` ([README], tk `955b9eb`, dist `9a03fd0`). It has one movie-mode contract, and three ways to export a page that offers it:
  - `tk-movie/record`: in the visitor's browser, with WebCodecs. This moved from `tk-replay/record`, which `specs/tk-replay.md` Part 2 described.
  - `tk-movie-render`: Playwright and ffmpeg, SwiftShader by default. It's a generic `render-timelapse.mjs`.
  - `tk-movie/worker`: ctbk's `movie-jobs.ts`, `movie-store.ts` and `batch-renderer.ts`, made generic.
- **tk's `MovieService`** (a Pulumi component, tk's [`specs/movie-infra.md`]) is ctbk's `infra/movies.py`, `gateway.py`, `run.py` and Dockerfile, made reusable. Each project runs it in its own stack. A shared service in ops was planned first, then dropped (Part 4).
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

### Done (ctbk, 2026-12-27)

- **`__movie`** comes from `useMoviePage` beside `__tl`, with `grid`'s frames and fps.
- **It appears once the plan has settled.** `len` sets the speed only once the last published day loads, so `__movie` read 5,400 frames for a 1,800-frame movie right after it appeared, and `tk-movie-render` reads `frames` once. `useTimelapse`'s `planSettled` (the `len` effect has nothing left to change) now gates both `__movie` and the seek effect behind `__tl`. An e2e test reads `frames` the moment `__movie` appears; it fails with 5,400 without the gate.
- **`draw` is ctbk's `paintPage`** (`www/src/lib/paintPage.ts`), not `paintDom`: the movies use things `paintDom` gets wrong or skips.
  - **SVG:** `paintDom` walks into it and paints `<text>` in CSS `color` rather than `fill`, and skips the shapes. That covers the day clock, the sparkline and playhead, and the split preset's glyphs. `paintPage` paints SVG shapes and text through each element's `getScreenCTM()`, with fill, stroke, their opacities, dashes, the miter limit (SVG's default is 4, canvas's 10, which made the sparkline spiky) and `non-scaling-stroke`.
  - **`opacity`:** `paintPage` multiplies it down the tree; `paintDom` ignores it.
  - **Linear gradients:** the station-count legend bar uses one.
  - **The rest is `paintDom`'s:** backgrounds with their radius, canvases, and text word by word. Offered to tk to fold into `paintDom`.
- **Same frames from both exporters:**
  - Movie mode drops the header's `backdrop-filter` blur, which a canvas can't do.
  - The timeline strip's faded text uses color alpha instead of `opacity`.
- **Attribution:** `GLMap` has `attributionControl={false}`, so no GL map shows the tile credit. The movie's timeline strip now carries "© Stadia Maps © OpenMapTiles © OpenStreetMap". The interactive GL maps (`/stations`, `/timelapse`) still have none; that's a separate fix.
- **`px`** is a plain decimal (use-prms floats default to base64). Without it, the canvases keep the device's ratio, not 1, so `tk-movie-render -s 2` stays sharp; that's 1 for every render so far. Checked: `px=2` at 540×675 gives 1080×1350 MapLibre and deck canvases; `px=1` at device scale 2 gives 540×675.
- **Checked:**
  - **`tk-movie-render` against the `__tl` screenshot path:** 60-frame clip (`clip=250610T1700-250610T1800&sp=30`, 1080×1350, SwiftShader), and all 60 PNGs are byte-identical.
  - **MP4s against `render-timelapse.mjs`:** both are H.264, 1080×1350, 30 fps, 60 frames, 2.000 s. Against the source PNG, `tk-movie-render`'s scores PSNR 35.0 dB and `render-timelapse.mjs`'s (scrns) 33.1 dB. Its mean color is within 0.2 levels of the source; scrns's runs 1.6 levels dark. `tk-movie-render`'s is full-range `yuvj420p`, flagged, and decodes right.
  - **`draw` against a screenshot:** ride animation and station counts (flow, act, split). Every part of the header is there. The differing pixels are anti-aliasing on text and the sparkline: in the e2e test, 165 of the header's 52,500 and 993 of the strip's 150,720 (873 and 6,900 without the SVGs).
  - These checks ran in Playwright's headless Chromium, not in Ryan's Chrome.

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

### Done (ctbk, 2026-12-27)

- **MovieStudio reads its plan from `__movie`** (length = `frames / fps`). `__tl` is now read only by `render-timelapse.mjs` (the Batch image) and e2e tests.
- **The iframe loads with `px=1`**, since it's laid out at the export size.
- **Export in this browser** shows where `canRecord(width, height)` says yes. The check loads `tk-movie/record` (and mediabunny) on `/movie` only.
  - **Outside a secure context** (WebCodecs needs HTTPS or localhost, so not `http://m3:3466`), it says so instead.
  - **While it records:** preview seeks stop (`seek` returns early, and queued ones are dropped), as do playback, the hotkeys, the iframe's own keys, and Apply. The iframe gets `pointer-events: none`, so the camera can't move. The iframe stays visible, scaled.
  - **Progress and Cancel** (an `AbortController`), then a `<video>` preview, the size, frames and container, and a Save link (`<a download>` on an object URL, named `ctbk-<start>-<end>`). Cancel keeps the last finished recording. The preview frame is restored after either.
- **Checked** (Playwright's headless Chromium on macOS, SwiftShader):
  - **A 60-frame 480×600 clip** recorded in 42–50 s, as H.264 MP4, 30 fps, 2.000 s. Its frames show the header, clock, ride count, bike key, sparkline and playhead, and the credit, where `tk-movie-render`'s show them.
  - **PSNR against `tk-movie-render`'s frames is 27 dB.** That's `draw`'s anti-aliasing (29.9 dB against the screenshot before encoding) plus Chromium's encoder. An x264 CRF 20 encode of the same PNGs gets 29.4 dB.
  - **Cancel after 10 frames** leaves no video and no error, and the transport comes back.
  - **An e2e test** records 10 frames and saves the file, whose magic bytes match the extension shown. Linux's Chromium has no H.264 encoder, so CI likely gets WebM. The test also checks the frame and camera are frozen while it records, and Cancel.
  - **Not yet tried in Ryan's Chrome** (GPU, H.264 everywhere).

### Follow-ups (ctbk, 2026-12-27, after Ryan tried it)

- **tk dist `957a742`:** tk folded `paintPage` into `paintDom`, and added per-character painting for `tabular-nums`, centered in each cell. ctbk's `draw` now calls `paintDom`, and `www/src/lib/paintPage.ts` is gone. `ride-animation.spec.ts`'s thresholds still hold.
- **File name:** Ryan's first recording saved as `<uuid>.mp4`. That came from the `<video>`'s own ⋮ → Download, which names the file after the object URL. That menu is now off (`controlsList="nodownload"`).
  - **The Export section has a File name field** (placeholder `ctbk-<clip>`). Both Save (in the browser) and Download MP4 (local and hosted) use it. The servers take it as `?name=`, cleaned by `movieFileName`, and send `filename` plus `filename*`.
  - **Without `?name=`, downloads are named after the clip,** not the job id.
  - `tk-movie`'s `saveMovie(movie, name)` already took a name, so nothing changed in tk.
- **Show (`hide`):** checkboxes for the header (clock, count, key), the timeline, and the map. Movie mode's `hide=` takes the letters `h`, `t`, `m`. It's export-safe (`allowedParams`).
  - **No map** means no tile requests and black behind the rides, for compositing elsewhere.
  - **The credit shows wherever the map does.** It's in the timeline's head, or in the bottom-right corner when the timeline is hidden. Hiding the credit while showing the tiles isn't offered.
  - With all three hidden, `draw` matches the screenshot exactly.

## Part 3: local export on `tk-movie-render`

```sh
pnpm exec tk-movie-render -w 1080 -h 1350 -s 1 -f FRAMES 'http://localhost:PORT/timelapse?mv=1&…' out.mp4
```

- **Flags:** `-c chrome` uses an installed Chrome rather than Playwright's Chromium. `-g` uses the machine's GL rather than SwiftShader.
- **Frames directory:** give it a directory instead of an `.mp4`, and it writes PNG frames, byte-identical run to run, for comparing before and after a change.
- **Replace** `render-timelapse.mjs`'s local uses (scripts, README) with it. The Batch image keeps `render-timelapse.mjs` until Part 4.

### Done (ctbk, 2026-12-27)

- **`pnpm render:tl` is `tk-movie-render`**: `pnpm render:tl -w 1080 -h 1350 'http://localhost:3466/timelapse?mv=1&cfps=30&…' out.mp4`. The URL carries `mv=1` and `cfps` itself, where `render-timelapse.mjs` added them. `specs/ride-animation.md`'s usage line says so. No README mentioned it.
- **The dev server's local export** (`scripts/movie-export-server.ts`, MovieStudio's Export MP4 on localhost) launches `node_modules/tk-movie/dist/bin.js -w W -h H '<origin>/timelapse?<query>&mv=1' <id>.mp4`.
  - **Progress** still comes from its `frame i/n`, and finished jobs are found on disk from its `<id>.mp4.json`. Its fields are a superset of what the server reads.
  - **No `-f`:** the job's estimate (`ceil(seconds × fps)`) and the page's grid round separately, and a mismatch would fail the export for nothing.
  - **Checked:** a 60-frame 480×600 export through the real dev server streamed progress, finished in 45 s, and downloaded as H.264, 60 frames, 2.000 s.
- **`scrns.timelapse.json`** seeks with `window.__movie.seek(i)`, so it outlives `__tl`.
- **The Batch image** keeps `render-timelapse.mjs` (and `__tl`) until Part 4.

## Part 4: hosted export on `tk-movie/worker`, from tk's `MovieService` in ctbk's own stack

Rewritten 2026-12-27. Ryan dropped the shared service in ops: each project runs its own movie stack, from a Pulumi component in tk (tk's [`specs/movie-infra.md`]). This waits for tk's phase 1: the component, its gateway, the runner image on GHCR, and `tk-movie/worker` passing a download's file name through. tk will tell ctbk when it's ready.

- **`infra/movie-state` is committed (ctbk, 2026-12-28),** the way `infra/state` is: the canonical `.pulumi/stacks/ctbk-movies/hccs.json` (and its `.attrs`) and `meta.yaml`, with backups, history, locks and `*.bak` ignored in `infra/.gitignore`.
  - Its only secret values (the gateway key and the session secret) are encrypted under `PULUMI_CONFIG_PASSPHRASE`, and the Lambda gets the secret's ARN, not its value. tk checked that field by field; ctbk's audit found the same (11 secrets, all ciphertext).
  - `pulumi.sh` now uses the checkout's own `infra/movie-state`, as `infra/state` works, not the main checkout's copy: the main checkout sits on a stale local `main`, so committing there would fork it. Apply from the worktree on `chart-card`, and commit the state after every apply.
- **The stack:** add `MovieService('ctbk-mv', site='ctbk', origin='https://ctbk.dev', paths=['/timelapse'], image=…, secret=…, subnets=BATCH_SUBNETS, security_groups=[BATCH_SG])` to `infra/movies.py`, beside the live resources.
  - Use a new key, as encrypted stack config. It goes into SSM Parameter Store, not Secrets Manager.
  - Pin the image by digest, from tk's `movie-runner.yml`.
  - `pulumi preview` should show only the new resources. Apply with Ryan's OK.
- **The Worker:**
  - `movieJobs` from `tk-movie/worker` replaces `movie-jobs.ts`;
  - `d1MovieStore(env.DB)` replaces `movie-store.ts` (`MOVIE_SCHEMA` is `movie-schema.sql`, unchanged, so existing rows stay);
  - `gatewayRenderer({ endpoint, site: 'ctbk', secret })` replaces `batch-renderer.ts`, with `MOVIE_GATEWAY_URL` from the new stack's `gateway_url` and `MOVIE_GATEWAY_SECRET` the new key, piped to `wrangler secret put`.
  - Keep ctbk's sign-in (`identify`) and audit sink (`audit`).
  - Keep the File name field: `filename(job, request)` reads `?name=` and falls back to `defaultMovieName(job.query)`. tk-movie cleans it and passes it to the gateway, which names the presigned download.
- **`validate`** is `movieRequest` (`www/src/query/movieExport.ts`). It returns `{ path: '/timelapse', query, width, height, fps, seconds, scale? }`, and `frames` defaults to `round(seconds × fps)`.
- **Switch over** when no jobs are active. The new gateway can't poll or download jobs from the old one, since they're in the old bucket. Verify on `ctbk-movies-preview`.
- **MovieStudio's client** can become `movieClient()` and `useMovieJob` from tk-movie, or stay as is: the routes and JSON are the same.
- **Then retire the old resources,** with Ryan's OK:
  - Remove from `infra/movies.py` all the old resources but the D1 `ctbk-movies`, which holds the auth and job records. It stays where it is.
  - Empty the old bucket first, or wait for its 30-day expiry.
  - Delete `www/server/movie-jobs.ts`, `movie-store.ts`, `batch-renderer.ts` and their tests, `batch/movies/`, `.github/workflows/movie-image.yml` (tk builds the image now), `render-timelapse.mjs`, and `__tl` (Part 1).
- **Later:** the GitHub OIDC provider in `infra/aws_hccs.py` is the account's only one for GitHub, so other projects' CI roles would depend on ctbk's stack. ops should own it. That's a separate item, and it doesn't block this.

### Progress (ctbk, 2026-12-28)

tk's phase 1 landed at tk 22c2a63 (JS dist `58185180`, runner `ghcr.io/hudcostreets/tk-movie-runner@sha256:2dfdcd65…`).

- **Worker (559095ba):** `server/worker.ts` uses `movieJobs`, `d1MovieStore` and `gatewayRenderer({ endpoint, site: 'ctbk', secret })`; `movie-jobs.ts`, `movie-store.ts`, `batch-renderer.ts`, their tests and `movie-schema.sql` (= `MOVIE_SCHEMA`) are gone. Two things the plan above missed:
  - **`mv=1`:** the gateway renders `origin + path + '?' + query` as given, and the studio's query leaves `mv` out, so `validate` (`timelapseMovie`) adds it. Without it the page never exposes `__movie`.
  - **Frames:** `validate` passes the page's own count. `studioPlan` returns `movieGrid`'s frames, the same computation `/timelapse?mv` makes from that query. tk's default, `round(seconds × fps)`, can differ: 60 one-minute bins at `mlen=7.01` make 211 frames, while round(7.01 × 30) is 210. `seconds` is `frames / fps`, the query's normalized `mlen`.
  - `filename` is `job => defaultMovieName(job.query)`; tk reads `?name=` itself. MovieStudio's client is unchanged: the routes, JSON and `?download=1&name=` are the same.
  - Checked: tsc clean, unit tests 38 files / 245 pass (`server/worker.test.ts` pins `timelapseMovie` exactly), the 9 movie e2e pass, and `wrangler deploy --dry-run -c wrangler.movies.jsonc` bundles (130 KiB).
- **Stack:** `MovieService('ctbk-mv', …)` in `infra/movies.py`, with `BATCH_SUBNETS` / `BATCH_SG`, the runner pinned by digest as `MOVIE_RUNNER`, and a new key `movie_gateway_key` (generated into encrypted stack config, never printed). `tk-movie-infra` is pinned in `infra/requirements.txt`. `pulumi preview`: 20 to create (all `ctbk-mv-*`), 25 unchanged. Exports `mv_gateway_url`, `mv_bucket`, `mv_parameter_name`.
- **Applied:** `pulumi up` created the 20 (`infra/movie-state` committed): gateway `mv_gateway_url`, bucket `ctbk-mv-bucket-9a56cb3`, key parameter `ctbk-mv-key-3e68a3f`. The state holds the key only as ciphertext.
- **Preview Worker:** `MOVIE_GATEWAY_URL` and `MOVIE_GATEWAY_SECRET` now point at the new gateway and key (piped from Pulumi into `wrangler secret put`), and `ctbk-movies-preview` is deployed from this code (version `b67c870e`). Unsigned, `/__movies/jobs` answers 401 "Sign in to export movies.", so the gateway is configured. A signed `GET /jobs/<unknown>` through `gatewayRenderer` gets 404 (no submission record) with the key and 403 with a wrong one.
- **End to end (2026-12-29, after tk made `tk-movie-runner` public):** `scripts/movie-smoke.mjs` against `ctbk-movies-preview`, with a synthetic signed user as before (the preview has no sign-in provider):
  - Job `1d4d5a94`: queued, rendering, complete; another user's read is 404; the download is named (`?name=ctbk smoke` gives exactly `attachment; filename="ctbk smoke.mp4"; filename*=UTF-8''ctbk%20smoke.mp4`, which the script now checks); ffprobe: 480×600, 30 fps, 30 frames, 1.0 s. A mid-clip frame shows the full page: clock, title, ride count, legend, Stadia basemap with trails, sparkline cursor, attribution.
  - Job `f3d87d7e`, cancelled once rendering: the API says `cancelled` and stays so; `job.json` is `cancelled` with its Batch id, Batch's reason is "Cancelled by movie owner", and no `movie.mp4` was written. The runner stopped itself at its first frame check (exit 0, so Batch records SUCCEEDED, 31 s after starting).
- **Runner `bad7674e` (applied 2026-12-29):** tk's runner now stops on Batch's SIGTERM and exits 143 on any stop. `pulumi up`: 3 updated (job definition `ctbk-mv-job-93df6ad:2`, the gateway's `MOVIE_JOB_DEFINITION`, its role policy), 42 unchanged.
  - Job `3b9a0b33` (1 s clip): complete, same output as `1d4d5a94`.
  - Job `7067ce67` (20 s clip, cancelled at frame 46/600): Batch records FAILED, "Cancelled by movie owner", exit 143. The runner logged `stopped: SIGTERM` 1.1 s after ECS began stopping the task. The container registered as stopped 11.1 s after that line; on a normal exit (`3b9a0b33`) that gap is 0.2 s. Reported to tk; it costs about 11 s of Spot time per cancel.
- **Start time, GHCR vs ECR:** same job size (4 vCPU, 8 GB, x86_64, Fargate Spot, platform 1.4.0), ECS task timings:

  | Image | Size (compressed) | Pull | Created → started |
  |---|---|---|---|
  | GHCR `tk-movie-runner` (3 jobs) | 1.04 GB | 19.6–25.5 s | 44.7–58.4 s |
  | ECR `ctbk-movies:1a7fdd1d` (1 job) | 1.48 GB | 42.9 s | 78.6 s |

  The ECR sample is a bare job on the old queue (no payload, so the old runner exits at `KeyError: 'MOVIE_JOB'` after the pull). GHCR is no slower here; the smaller image wins, so the stack needs no ECR mirror.
- **Retired (2026-12-29, Ryan's OK):** `infra/movies.py` keeps only `MovieService('ctbk-mv', …)` and the D1 `ctbk-movies`.
  - The old queue was idle and its bucket empty (no objects or versions). Its 2 ECR images (2.96 GB) were deleted first, then `pulumi up` deleted the 23 old resources, 22 unchanged. The Secrets Manager secret `ctbk/movie-gateway` is in AWS's 30-day recovery window. Stack config drops `movie_gateway_secret` and `movie_image`.
  - Deleted `batch/movies/`, `.github/workflows/movie-image.yml`, `www/scripts/render-timelapse.mjs` and `window.__tl`. The e2e tests seek through `window.__movie` and check its `frames` and `fps`. `data-tl-frame` stays: MovieStudio, `scrns.timelapse.json` and the tests wait on it.
  - After the retirement, a 1 s render on the new stack still completes (job `a415d03a`: 30/30 frames, 480×600).

## Acceptance

- **Part 1:** `tk-movie-render` frames of `/timelapse?mv=1&…` match `render-timelapse.mjs`'s for the same URL and size. Check a few PNGs side by side, and say how any differ.
- **Part 2:** in Chrome, Export in this browser makes a playable MP4 at the export size. Its frames show the header (title, clock, sparkline cursor, legend, attribution) where the page shows them. Cancel stops it.
- **Part 3:** README and scripts point at `tk-movie-render`.
- **Part 4:** `infra/movie-state` is committed. On `ctbk-movies-preview`, a signed-in export renders on the new stack, downloads under its chosen name, and plays. Cancel works, and another user's job is a 404.

[README]: https://github.com/hudcostreets/tk/tree/main/js/packages/tk-movie
[`specs/movie-infra.md`]: https://github.com/hudcostreets/tk/blob/main/specs/movie-infra.md
