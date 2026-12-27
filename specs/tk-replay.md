# Adopt `tk-replay` for the ride animation, and export movies in the browser

From tk's session, 2026-12-27. tk-replay holds what njt's bus replay and ctbk's ride animation share:
- typed-array paths and their heads at a moment;
- the trail and head layers;
- a rAF clock;
- the staged movie seek, which came from ctbk's `captureStage`;
- recording a video in the visitor's browser.

njt runs on it as of njt `3a7f8e5`. Its frames matched the old code's, except for one pixel of GPU noise. Read tk-replay's README (`js/packages/tk-replay/README.md` in hudcostreets/tk) first, and tk's `specs/done/replay.md` for where each piece came from.

Survey done against `h/main` at `b1e6e842`; local `main` is 58 commits behind it.

## Pin

ctbk has no tk packages yet. Pin every tk package at dist `c34f433` (tk `7276563`), one commit for all:

```
"tk-replay": "github:hudcostreets/tk#c34f433b09540da9749d9f98f8d1e78366718b54&path:/js/packages/tk-replay"
```

This supersedes the pins in the four other tk specs waiting here: `tk-tooltip.md`, `tk-toggle.md`, `tk-multi-select.md` and `tk-rows-read.md` say `f61e2c3` or `7792415`. Whichever lands first sets the pin, and the rest follow it.

Peers: `@deck.gl/core`, `@deck.gl/geo-layers` and `@deck.gl/layers` at `^9.4.0`, and react 18 or 19. ctbk has them all. tk-replay depends on mediabunny (MPL-2.0), which loads only from `tk-replay/record`.

## Part 1: the ride animation on tk-replay

### Paths (`rideLayers.ts`)

- **What stays:** `ridePaths` keeps its selection: rides overlapping `[bucket - trail, bucket + 900 + trail]`, the OSRM alternative picked by `routeFraction`, `pathTimes`, and the 3-vertex round-trip loops.
- **What changes:** its output is a tk `Paths` instead of `MovingRide[]`, plus a `flags: Uint8Array` with one entry per path.
  - Either `toPaths(from, vertices)` with `Vertex = [t, lon, lat]`, or fill the typed arrays directly: `offsets`, `times` (Float32, relative to `from`) and `positions` (Float64, lon/lat interleaved).
  - Take `from = bucket - trail`, so Float32 times stay small.
  - The 15-minute buckets stay: they're what keeps a day's 100k+ rides off the GPU at once.
- **Removed:** `rideHead` goes; `headsAt(paths, seconds, heads)` does its job, writing into the same arrays each frame.
  - Pass the previous `Heads` back in to reuse them. The object's identity doesn't change, so key memos on `seconds`, not on the heads.
  - Leave `hold` at 0 and `vehicles` unset: rides don't pause.

### Layers

`replayLayers` returns `[trails, heads]` (a `TripsLayer` and a `ScatterplotLayer`) on binary data. Per-vertex trail colors are cached per `(paths, pathColors)` pair, so a color array made once per bucket and color mode costs nothing per frame.

What ctbk's layers set today, as `replayLayers` options:

```ts
replayLayers({
  paths, heads, t: seconds, trail, pathColors, headColors,
  width: 1, radius: 4,
  ids: { trails: 'moving-ride-trails', heads: 'moving-ride-heads' },
  trailsProps: { widthUnits: 'meters', widthMinPixels: 1.5, opacity: .8, capRounded: false, jointRounded: false },
  headsProps: { radiusUnits: 'meters', radiusMinPixels: 2, radiusMaxPixels: 5 },
})
```

`trailsProps` and `headsProps` (tk `7276563`, added for this) are applied last. The above undoes tk's defaults: pixel units, rounded caps and joints. That keeps ctbk's look. If frames differ at round-trip loops, add `_pathType: null` to `trailsProps`: tk sets `'open'`, while deck's default checks each path for a loop.

**The long-ride fade.** Flag bit 2 (`& 4`) marks a ride capped at 3 h. Its trail and head fade over the ride: `alpha = 230 × max(0, 1 − (seconds − start) / duration)`. That changes each frame, ride by ride, which per-vertex colors made once can't do. Changing them once per day instead would change the look. So:
- **Steady rides** (no bit 2) go in one `Paths` per bucket, with `pathColors` and `headColors` at alpha 230. Build `pathColors` once per bucket and color mode, and `headColors` per frame from `heads.paths` (`4 × heads.count` bytes).
- **Fading rides** go in a second, small `Paths` per bucket: about 0.09% of rides, a handful per bucket. Its `pathColors` and `headColors` are rebuilt each frame. ids: `fading-ride-trails`, `fading-ride-heads`.
- **Order** them `[steadyTrails, fadingTrails, steadyHeads, fadingHeads]`, so heads stay above every trail, as now. Within the trails, the fading ones now draw after the steady ones, not in start order: a difference only where a long ride crosses another.
- **Colors** come from `rideRgb(flags[i], colorBy)`, unchanged.

The `active` and `routed` counts come from `heads.count`, and from `heads.paths` against a per-path `routed` array.

### The clock (`useTimelapse.ts:336–363`)

The rAF driver steps by unbounded `dt`. A tab in the background gets no frames, so on return `t` jumps by `sp × (seconds away)`, usually to the end or round a loop. tk's `advance(t, dtMs, rate, next)` caps a frame at 100 ms (`MAX_FRAME_MS`). At least, step with it:

```ts
let next = advance(tRef.current, now - last, sp)
```

The rest of the driver stays as it is.

`useReplayClock({ start, rate: sp, playing, ready: () => clockReady ? clockReady.current : readyRef.current, next: t => t < iEnd ? t : null, loop: loop ? iStart : undefined, onEnd })` would replace the whole effect. Its `onEnd` would `setPlaying(false)` and commit `iEnd` to the URL.
- It owns `t`: it returns `[t, seek]`, and `seek` replaces the `tRef.current = …; setT(…)` pairs in `commitT`, `step` and the movie seek.
- `ready` may be an inline function. Only `false` stops the loop (tk `909d793`).

Take it if `tRef`'s other readers make the swap clean; otherwise `advance` alone gets the tab fix.

### Movie seek (`Timelapse.tsx:150–217`)

`useMovieSeek({ on: mv, setT, ready, map })` is ctbk's staged seek: data, deck draw, map mount, map idle.
- It calls `setT` itself.
- It rejects with the stuck stage and a diagnostic.
- Seeks run one at a time, in order.
- The map stage listens for `idle` before checking.

What stays in ctbk:
- **`__tl.seek(i)` by frame index.** It maps `i` to `tt = captureStart + grid.offset(i)` and keeps `data-tl-frame`, which render-timelapse and MovieStudio read.
- **The pre-stages.** `totals data` and, outside `anim`, `station data` run before the seek. Use tk's exported `stage(label, run, diagnostic)`, which is `captureStage`, so the messages and timeouts match.
- **`ready(t)`:** `rendered.current.t === t && rendered.current.ready`, from the layout effect that sets it. The hook checks `ready` after each render and on each `onFrame`.
- **`onFrame(t)`** replaces the layer-identity check: deck's `onAfterRender` calls `movie.onFrame(drawnT.current)`. `drawnT` is the `shown` that the layers given to the overlay were made for. Set it where `GLMap` sets the overlay's `layers`; a `layersT` prop beside `layers` works. That's tighter than `layersRef`, which is assigned during render, before the overlay has the layers.
- **The outer chain** around the pre-stages plus `movie.seek`, so frame *i + 1*'s fetches don't start before frame *i* is drawn.

Error messages become `Seek to <tt>: <stage> timed out after …: {…}` for tk's stages. Wrap them with the frame index if anything reads `Frame <i>:`.

## Part 2: export in the browser (MovieStudio)

`tk-replay/record`'s `recordMovie` seeks each frame and has the site draw it onto a canvas of the video's size. It encodes with WebCodecs into an MP4 (H.264), or a WebM where H.264 isn't encodable. It needs no server, sign-in, queue or AWS. MovieStudio already previews an iframe of `/timelapse?mv…` at the export size, scaled to fit, which is the setup it needs.

- **`__tl.draw(ctx)`** in movie mode paints the frame shown onto a 2D context the size of the video:
  - the background;
  - `drawCanvases(ctx, [map.getCanvas(), overlay.getCanvas()])`. The map already has `preserveDrawingBuffer` in `mv` (`GLMap`'s `canvasContextAttributes`). Deck's overlay canvas (`interleaved: false`) preserves by default.
  - the header ctbk shows as HTML: the title and dates, `DayClock`, the sparkline and its cursor, the bike legend, and the map's attribution, which the tile licenses require.

  Draw text and the sparkline's polyline with canvas 2D, from the data the header renders from. Parts that don't change between frames (title, legend) can be rasterized once and blitted each frame. Rasterizing the whole header per frame (SVG `foreignObject`) would look exact but costs tens of milliseconds a frame, and the fonts must be embedded.
- **Pixel ratio 1 in `mv`.** Set MapLibre's `pixelRatio: 1` and the overlay's `useDevicePixels: 1`, so the canvases are the export size on any screen. That's what render-timelapse's default `deviceScaleFactor` of 1 gives now. On a 2× screen it's a quarter of the drawing.
- **Export in this browser**, beside **Export MP4**, where `canRecord(width, height)` is true:

  ```ts
  const { recordMovie, saveMovie } = await import('tk-replay/record')
  const tl = iframe.current!.contentWindow!.__tl!
  const video = await recordMovie({
    times: Array.from({ length: tl.frames }, (_, i) => i),   // __tl.seek takes frame indices
    seek: i => tl.seek(i),
    draw: ctx => tl.draw(ctx),
    width, height, fps: tl.fps,
    onProgress: (done, total) => …, signal,
  })
  ```
  - While it records, stop MovieStudio's own preview seeks and freeze the iframe's pan and zoom (`pv`): seeks chain, and a camera move mid-recording would show in the video.
  - Show progress and Cancel (an `AbortController`), then a `<video>` preview and Save (`saveMovie`, or `<a download>` on an object URL).
- **The hosted pipeline stays** (Ryan, 2026-12-27). That's the Worker with sign-in and quotas, the Lambda gateway and Batch Spot renderer, on `ctbk-movies-preview` only, waiting on a Google OAuth client. Export in the browser sits beside it, for what a visitor's machine can encode. The server covers long or 4K movies, slow machines, and links to share. tk is looking at factoring the hosted pipeline, its IaC included, so njt can use it too; until then, change it in ctbk as needed.

## Acceptance

- **Part 1:** render-timelapse frames of `/timelapse?anim=1&mv=1&b=1m&d=250610-250610&t=250610T1800&len=60`, with and without `flow=routes`, before and after. They match, apart from:
  - the tab-clamp fix, which doesn't show in movie mode;
  - noted overlaps of long rides.

  List any other difference with a crop. njt's `scripts/movie.mjs` takes a directory and writes PNG frames, for comparing byte for byte. render-timelapse can do the same.
- **In Chrome:**
  - play, pause, loop, step and seek on `/timelapse?anim=1…`;
  - switch tabs for 30 s while it plays: on return it carries on from about where it was;
  - color by bike and by user;
  - a long ride fades.
- **Part 2:** record a 10 s preview range in MovieStudio at 1080×1080.
  - The video is 10 s at 1080×1080.
  - Its frames match the local renderer's for the same query, away from the header.
  - Cancel works.
  - Report what Safari and Firefox give.
